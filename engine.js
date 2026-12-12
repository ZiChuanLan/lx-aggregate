/*
 * 聚合引擎。构建时由 build.js 注入子源清单与平台表，拼进 dist。
 *   0. 连失败两次的源进 5 分钟冷却，排到队尾 —— 上游死掉时不必每次都等满超时。
 *   1. 每个子源在「假 globalThis」里独立执行，互不污染，也绕开 contextBridge 只读的 window.lx。
 *   2. sources 声明用静态并集（不依赖线上 init 结果），handler 池动态填充（谁活下来用谁）。
 *   3. 请求按「声明音质匹配」排前面，队列 + 并发窗口竞速，首个成功即返回。
 *   4. 「成功」指量得出真实时长且不短于阈值：先看 musicInfo 的平台试听标记，再按 Range 取
 *      前 256KB 解析容器时长。时长一律来自「采样表/帧数/分片时间线」，mvhd、ID3 TLEN 这类
 *      头部印章只作交叉校验（伪造的会打架，按实测走）；m4a 的 moov 在文件尾部时再取一段尾部，
 *      fMP4 读末尾分片的 tfdt。算不出时长一律不采纳，宁可让用户看到换源失败。
 */
;(function () {
  'use strict'

  var LX = globalThis.lx
  var EVENT_NAMES = LX.EVENT_NAMES
  var lxRequest = LX.request

  var CONFIG = {
    // 同一平台同时试几个源
    concurrency: 12,
    // 单个子源超时（ms）
    timeout: 5000,
    // 拿到地址后先探一次活。关掉能省 0.2~1s，但可能拿到已失效的直链
    verify: true,
    // 单个候选探活/量时长的超时（ms）：现在要 Range 取前 256KB，留得比纯 HEAD 宽一点
    verifyTimeout: 6000,
    // 同一源在同一平台连续失败 2 次后的冷却时长（ms）
    failCooldown: 5 * 60 * 1000,
    // 等待子源 init 的上限（ms），到点就带着已就绪的源上报
    initWait: 3000,
    // 强制禁用的源名，如 ['fish', 'sixyin']
    disable: [],
    // 优先级，靠前的先试；未列出的按字母序排在后面
    order: [],
    // 远端配置地址，自建配置服务构建产物时注入；留空表示只用脚本内置配置
    remoteConfig: '',
    // 拉远端配置的上限（ms）；拉不到就沿用内置值，配置服务挂了不能把音源一起拖死
    configTimeout: 1200,
    // 直链小于这个字节数就当「提示音 / 试听片段」丢弃；0 表示不检查
    minBytes: 0,
    // 实测时长小于这个秒数就当「试听片段」丢弃并换下一个源；0 表示不检查
    // 1.5 分钟 = 90 秒，试听片段通常 30~60 秒，正片基本 ≥120 秒
    minSeconds: 90
  }

  var CHILDREN = __CHILDREN__
  var PLATFORMS = __PLATFORMS__
  var QUALITYS = ['128k', '320k', 'flac', 'flac24bit']

  var bootErrors = []
  // 诊断出口：在洛雪的音源页面控制台里直接读 __lx_agg__
  if (typeof globalThis === 'object' && globalThis) globalThis.__lx_agg__ = { boot: bootErrors, last: null }
  var pool = {}
  PLATFORMS.forEach(function (p) { pool[p] = [] })

  var isDisabled = function (name) { return CONFIG.disable.indexOf(name) > -1 }

  var rank = function (name) {
    var i = CONFIG.order.indexOf(name)
    return i < 0 ? CONFIG.order.length + name.charCodeAt(0) : i
  }

  // 远端配置只调整顺序与过滤，不改变调度逻辑。自建服务下发，改排序不必重新导入脚本。
  var loadRemoteConfig = function () {
    if (!CONFIG.remoteConfig) return Promise.resolve()
    return new Promise(function (resolve) {
      var done = false
      var finish = function () { if (!done) { done = true; resolve() } }
      var timer = setTimeout(finish, CONFIG.configTimeout)
      try {
        lxRequest(CONFIG.remoteConfig, { method: 'get', timeout: CONFIG.configTimeout }, function (err, resp) {
          clearTimeout(timer)
          if (!err && resp && resp.statusCode === 200) {
            var cfg = resp.body
            if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch (e) { cfg = null } }
            if (cfg && typeof cfg === 'object') {
              ;['order', 'disable'].forEach(function (k) {
                if (Array.isArray(cfg[k])) CONFIG[k] = cfg[k].filter(function (x) { return typeof x === 'string' })
              })
              ;['minBytes', 'minSeconds', 'verifyTimeout', 'concurrency', 'timeout'].forEach(function (k) {
                if (typeof cfg[k] === 'number' && cfg[k] > 0) CONFIG[k] = cfg[k]
              })
              if (typeof cfg.verify === 'boolean') CONFIG.verify = cfg.verify
            }
          }
          finish()
        })
      } catch (e) {
        clearTimeout(timer)
        finish()
      }
    })
  }

  // 子源以静态函数形式内联，构建期已把源码里的 globalThis.lx 改写成形参。
  // 这里不能用 eval / new Function：洛雪音源页面的 CSP 是 default-src 'none'，
  // 动态求值会被直接拦掉，脚本静默失败，表现就是「换源一直失败」。
  var boot = function (child) {
    return new Promise(function (resolve) {
      var handlers = { request: null, inited: null }
      var childLx = {
        EVENT_NAMES: EVENT_NAMES,
        version: LX.version,
        env: LX.env,
        currentScriptInfo: LX.currentScriptInfo,
        utils: LX.utils,
        request: lxRequest,
        on: function (name, handler) {
          if (name === EVENT_NAMES.request && typeof handler === 'function') {
            handlers.request = handler
            register(child, handlers)
          }
          return Promise.resolve()
        },
        send: function (name, data) {
          if (name === EVENT_NAMES.inited) {
            handlers.inited = data && typeof data === 'object' ? data : {}
            register(child, handlers)
            resolve()
          }
          return Promise.resolve()
        }
      }

      try {
        child.c(childLx)
      } catch (e) {
        bootErrors.push(child.n + ': ' + ((e && e.message) || e))
      }
    })
  }

  var register = function (child, handlers) {
    if (isDisabled(child.n)) return
    if (!handlers.request) return
    var sources = (handlers.inited && handlers.inited.sources) || {}
    PLATFORMS.forEach(function (p) {
      var decl = sources[p]
      if (!decl || decl.type !== 'music') return
      var list = pool[p]
      if (list.some(function (x) { return x.name === child.n })) return
      list.push({
        name: child.n,
        handler: handlers.request,
        qualitys: Array.isArray(decl.qualitys) ? decl.qualitys : QUALITYS
      })
      list.sort(function (a, b) { return rank(a.name) - rank(b.name) })
    })
  }

  // 熔断：记「平台|源名」的连续失败次数，够 2 次就冷却一段时间
  var failing = {}
  var markFail = function (platform, name) {
    var k = platform + '|' + name
    var rec = failing[k] || { n: 0, until: 0 }
    rec.n++
    if (rec.n >= 2) rec.until = Date.now() + CONFIG.failCooldown
    failing[k] = rec
  }
  var markOk = function (platform, name) { delete failing[platform + '|' + name] }

  // 排队：音质匹配且健康 → 健康 → 冷却中
  var candidates = function (platform, quality) {
    var list = pool[platform] || []
    var now = Date.now()
    var buckets = [[], [], []]
    list.forEach(function (x) {
      var rec = failing[platform + '|' + x.name]
      var cold = !!(rec && rec.until > now)
      buckets[cold ? 2 : (x.qualitys.indexOf(quality) > -1 ? 0 : 1)].push(x)
    })
    return buckets[0].concat(buckets[1], buckets[2])
  }

  // 子源常把没解析出来的 id 直接拼进地址（id=undefined），这类「假成功」不能当结果采纳
  var SUSPECT = /undefined|null|NaN|\[object/i

  var callChild = function (entry, ctx) {
    return new Promise(function (resolve, reject) {
      var settled = false
      var timer = setTimeout(function () {
        if (settled) return
        settled = true
        reject(new Error('timeout'))
      }, CONFIG.timeout)

      var finish = function (fn, value) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }

      var result
      try {
        result = entry.handler.call(null, ctx)
      } catch (e) {
        finish(reject, e)
        return
      }
      Promise.resolve(result).then(function (url) {
        if (typeof url !== 'string' || url.length > 2048 || !/^https?:\/\//.test(url)) {
          finish(reject, new Error('invalid url'))
          return
        }
        finish(resolve, { url: url, ok: !SUSPECT.test(url) })
      }, function (e) {
        finish(reject, e instanceof Error ? e : new Error(String(e)))
      })
    })
  }

  // 队列 + 并发窗口：始终最多 concurrency 个在飞，任一成功立刻结束
  // 探活：只发 HEAD，避免把整首曲子下载下来。宁放过不误杀 —— 403/405 这类
  // （防盗链、不支持 HEAD）当作可用，只有明确的 4xx/5xx/超时才算死链。
  // ---- 试听判定 ---------------------------------------------------------------
  // 判定分两层，全部收敛到 decide()，每条结论带可读理由写进 __lx_agg__：
  //   1) API 层：lx 传进来的 musicInfo 就是平台原始字段（freeTrialInfo / fee&payed /
  //      pay_play / pay_type），能直接看出这首在平台侧是否只有试听权限；interval 给出官方时长，
  //      拿它和实测时长比对，比任何码率猜测都准。
  //   2) 音频层兜底：只 Range 取前 256KB 解析真实时长（mp3 帧头 / ID3 TLEN / FLAC STREAMINFO /
  //      mp4 mvhd / ogg granule），不做整段下载。算不出时长一律 reject —— 不认识的接下来会变成
  //      「60 秒试听被当正片播」，宁可让用户看到换源失败。
  // 实测依据：Content-Type 会骗人（audio/mpeg 里装 FLAC、audio/x-ogg 里装 FLAC），实际码率也和
  // 请求音质无关（要 128k 拿到 320k、要 320k 拿到 FLAC），所以「字节数 ÷ 假设码率」这个旧判据
  // 两头都会错：既能放过比假设码率更高的短片段，也会把低音质的正片误杀。

  var numOr = function (v, d) { var n = Number(v); return isFinite(n) ? n : d }

  // '04:29' / 269 / '269' 统一成秒
  var parseInterval = function (v) {
    if (v == null || v === '') return 0
    var s = String(v).trim()
    var m = /^(\d+):(\d{1,2})$/.exec(s)
    if (m) return numOr(m[1], 0) * 60 + numOr(m[2], 0)
    var n = numOr(s, 0)
    return n > 0 ? n : 0
  }

  // 平台侧试听/VIP 标记。带标记不等于这首一定只有试听：免登录状态下第三方源经常还能拿到完整版
  //（实测 wy 65800 fee=1 拿到 233.6s 完整 FLAC），所以标记只用来「提高严格度 + 比对官方时长」，
  // 不直接否决整首，否则半个曲库都放不了。
  var songMeta = function (info) {
    var mi = (info && info.musicInfo) || {}
    var meta = { expect: parseInterval(mi.interval), trialEnd: 0, vip: false, flags: [] }
    var ft = mi.freeTrialInfo
    if (ft && typeof ft === 'object') {
      var s = numOr(ft.start, 0)
      var e = numOr(ft.end, 0)
      meta.trialEnd = e > 0 ? (s > 0 ? e - s : e) : 0
      meta.flags.push('freeTrialInfo(' + s + '~' + e + ')')
    }
    var fee = mi.fee
    if (fee != null && numOr(fee, 0) > 0 && !numOr(mi.payed, 0)) meta.flags.push('fee=' + fee + '&payed=' + numOr(mi.payed, 0))
    var priv = mi.privilege
    if (priv && priv.fee != null && numOr(priv.fee, 0) > 0 && !numOr(priv.payed, 0)) meta.flags.push('privilege.fee=' + priv.fee + '&payed=' + numOr(priv.payed, 0))
    var pp = mi.pay_play != null ? mi.pay_play : (mi.pay && mi.pay.payplay)
    if (pp != null && numOr(pp, 0) > 0) meta.flags.push('pay_play=' + pp)
    var pt = mi.pay_type != null ? mi.pay_type : mi.payType
    if (pt != null && numOr(pt, 0) === 1) meta.flags.push('pay_type=' + pt)
    meta.vip = meta.flags.length > 0
    return meta
  }

  // 只取前 256KB：够解析各种容器头，不到一首歌的零头
  var HEAD_BYTES = 256 * 1024

  // lx 各版本把响应体给出三种形态：Buffer/Uint8Array、latin1 字节串、按 UTF-8 解码过的字符串。
  // 只有前两种能还原原始字节；第三种丢了字节，直接放弃解析（后续按 reject 处理）。
  var asBytes = function (body) {
    if (!body) return null
    if (typeof body === 'string') {
      for (var i = 0; i < body.length; i++) if (body.charCodeAt(i) > 0xff) return null
      return body
    }
    if (typeof body === 'object' && typeof body.length === 'number') return body
    return null
  }
  var byteAt = function (b, i) {
    if (!b || i < 0 || i >= b.length) return -1
    return typeof b === 'string' ? (b.charCodeAt(i) & 0xff) : (b[i] & 0xff)
  }
  var u32be = function (b, i) { return byteAt(b, i) * 16777216 + byteAt(b, i + 1) * 65536 + byteAt(b, i + 2) * 256 + byteAt(b, i + 3) }
  var u32le = function (b, i) { return byteAt(b, i + 3) * 16777216 + byteAt(b, i + 2) * 65536 + byteAt(b, i + 1) * 256 + byteAt(b, i) }

  var MP3_BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
  var MP3_BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
  var MP3_SR = { 3: [44100, 48000, 32000, 0], 2: [22050, 24000, 16000, 0], 0: [11025, 12000, 8000, 0] }

  // ID3v2 只读头部和 TLEN：这两部分全是 ASCII 范围内的字节，即使响应体被 UTF-8 洗过也还在
  var readId3 = function (b) {
    if (b.length < 10 || byteAt(b, 0) !== 0x49 || byteAt(b, 1) !== 0x44 || byteAt(b, 2) !== 0x33) return { size: 0, tlen: 0 }
    var ver = byteAt(b, 4)
    var flags = byteAt(b, 5)
    var size = (byteAt(b, 6) & 0x7f) * 0x200000 + (byteAt(b, 7) & 0x7f) * 0x4000 + (byteAt(b, 8) & 0x7f) * 0x80 + (byteAt(b, 9) & 0x7f)
    var tlen = 0
    if (!(flags & 0x80)) {
      var p = 10
      var end = Math.min(10 + size, b.length)
      while (p + 10 <= end) {
        var id = String.fromCharCode(byteAt(b, p), byteAt(b, p + 1), byteAt(b, p + 2), byteAt(b, p + 3))
        if (!/^[A-Z0-9]{4}$/.test(id)) break
        var fs = ver === 4
          ? (byteAt(b, p + 4) & 0x7f) * 0x200000 + (byteAt(b, p + 5) & 0x7f) * 0x4000 + (byteAt(b, p + 6) & 0x7f) * 0x80 + (byteAt(b, p + 7) & 0x7f)
          : u32be(b, p + 4)
        if (id === 'TLEN') {
          var digits = ''
          for (var q = p + 10; q < Math.min(p + 10 + fs, b.length); q++) {
            var c = byteAt(b, q)
            if (c >= 0x30 && c <= 0x39) digits += String.fromCharCode(c)
            else if (c !== 0) break
          }
          if (digits) tlen = Math.round(Number(digits) / 1000)
        }
        if (!(fs > 0)) break
        p += 10 + fs
      }
    }
    return { size: 10 + size, tlen: tlen }
  }
  // mp3：按窗口里的帧算平均码率，再乘整首字节数（CBR/VBR 都成立）。
  // ID3 TLEN 只是元数据：主播版、转码工具、甚至源站都会写错。它只能当参考，
  // 必须和实测帧数对一遍；对不上就以实测为准，绝不单独拿 TLEN 下结论。
  var readMp3 = function (b, total, whole) {
    var id3 = readId3(b)
    var measured = mp3ByFrames(b, id3.size, total, whole)
    if (!(id3.tlen > 0)) return measured
    if (!measured) return null
    var diff = Math.abs(id3.tlen - measured.seconds)
    var tol = Math.max(5, Math.round(measured.seconds * 0.1))
    if (diff > tol) {
      return { seconds: measured.seconds, how: measured.how + ' (id3-tlen ' + id3.tlen + 's 与实测差 ' + diff + 's，按实测)' }
    }
    return { seconds: measured.seconds, how: 'id3-tlen+frames(' + measured.seconds + 's)' }
  }

  // whole：手上这份字节就是整个文件（服务端忽略 Range 回 200，或者文件本来就比窗口小）。
  // 这时直接把窗口里的帧数算到底就是真实时长，不存在「读不满窗口」的问题。
  var mp3ByFrames = function (b, skip, total, whole) {
    var p = skip
    var frames = 0
    var dur = 0
    var bytes = 0
    while (p + 4 <= b.length) {
      if (byteAt(b, p) !== 0xff || (byteAt(b, p + 1) & 0xe0) !== 0xe0) { p++; continue }
      var b1 = byteAt(b, p + 1)
      var b2 = byteAt(b, p + 2)
      var ver = (b1 >> 3) & 0x03
      var layer = (b1 >> 1) & 0x03
      var br = (ver === 3 ? MP3_BR1 : MP3_BR2)[(b2 >> 4) & 0x0f]
      var rate = (MP3_SR[ver] || MP3_SR[0])[(b2 >> 2) & 0x03]
      var pad = (b2 >> 1) & 0x01
      if (!br || !rate || layer !== 1) { p++; continue }
      var len = Math.floor((ver === 1 ? 72000 : 144000) * br / rate) + pad
      if (len <= 4) { p++; continue }
      if (p + len > b.length) break
      frames++
      dur += (ver === 3 ? 1152 : 576) / rate
      bytes += len
      p += len
    }
    if (!frames || !dur || !bytes) return null
    var kbps = Math.round(bytes * 8 / dur / 1000)
    if (whole) return { seconds: Math.round(dur), how: 'mp3-frames(' + frames + 'f/' + kbps + 'kbps)' }
    var audioBytes = total > 0 ? total - skip : 0
    if (!(audioBytes > 0)) return null
    return { seconds: Math.round(audioBytes * dur / bytes), how: 'mp3-frames(' + frames + 'f/' + kbps + 'kbps)' }
  }

  var readFlac = function (b) {
    var p = 4
    while (p + 4 <= b.length) {
      var last = (byteAt(b, p) & 0x80) !== 0
      var type = byteAt(b, p) & 0x7f
      var len = byteAt(b, p + 1) * 65536 + byteAt(b, p + 2) * 256 + byteAt(b, p + 3)
      if (type === 0 && p + 38 <= b.length) {
        var d = p + 4
        var rate = (byteAt(b, d + 10) << 12) | (byteAt(b, d + 11) << 4) | (byteAt(b, d + 12) >> 4)
        var samples = (byteAt(b, d + 13) & 0x0f) * 4294967296 + u32be(b, d + 14)
        if (rate > 0 && samples > 0) return { seconds: Math.round(samples / rate), how: 'flac-streaminfo' }
        return null
      }
      if (last) break
      p += 4 + len
    }
    return null
  }

  // mp4 的盒子都是 [size(4)][type(4)][payload]：size==1 表示 64 位 largesize，size==0 表示到文件尾
  var BOX_AT = function (b, p) {
    if (p + 8 > b.length) return null
    var size = u32be(b, p)
    var head = 8
    if (size === 1) {
      if (p + 16 > b.length) return null
      size = u32be(b, p + 8) * 4294967296 + u32be(b, p + 12)
      head = 16
    } else if (size === 0) {
      size = b.length - p
    }
    if (!(size >= head)) return null
    return {
      type: String.fromCharCode(byteAt(b, p + 4), byteAt(b, p + 5), byteAt(b, p + 6), byteAt(b, p + 7)),
      head: head,
      end: p + size,
      trunc: p + size > b.length,
    }
  }
  var walkBox = function (b, from, to, fn) {
    var p = from
    var limit = Math.min(to, b.length)
    while (p + 8 <= limit) {
      var x = BOX_AT(b, p)
      if (!x) return
      if (fn(x.type, p + x.head, Math.min(x.end, b.length), x)) return
      if (x.trunc) return
      p = x.end
    }
  }
  var fourcc = function (b, p) { return String.fromCharCode(byteAt(b, p), byteAt(b, p + 1), byteAt(b, p + 2), byteAt(b, p + 3)) }

  // mvhd/mdhd 的 timescale+duration：v0 是 32 位，v1 是 64 位
  var readTime = function (b, from, v, tsAt, durAt) {
    var ts = u32be(b, from + tsAt)
    var du = v === 1 ? u32be(b, from + durAt) * 4294967296 + u32be(b, from + durAt + 4) : u32be(b, from + durAt)
    if (!(ts > 0)) return null
    return { timescale: ts, seconds: du > 0 ? du / ts : 0 }
  }

  // 音轨：mdhd 给媒体时间基，stts 给「样本数 × 每样本时长」（真正决定播放长度），stsz 给音频字节数
  var readTrak = function (b, from, to) {
    var info = { handler: '', mediaTs: 0, mediaSec: 0, sttsSec: 0, samples: 0, audioBytes: 0, sttsCut: false, sttsEmpty: false }
    walkBox(b, from, to, function (type, cfrom, cto) {
      if (type !== 'mdia') return
      walkBox(b, cfrom, cto, function (t2, f2, to2) {
        if (t2 === 'mdhd') {
          // v1 的 creation/modification 是 8 字节，偏移必须按版本分开算，
          // v0 的偏移套到 v1 上会读到时间戳，得出的「时长」是垃圾
          var r = byteAt(b, f2) === 1 ? readTime(b, f2, 1, 20, 24) : readTime(b, f2, 0, 12, 16)
          if (r) { info.mediaTs = r.timescale; info.mediaSec = r.seconds }
          return
        }
        if (t2 === 'hdlr') { info.handler = fourcc(b, f2 + 8); return }
        if (t2 !== 'minf') return
        walkBox(b, f2, to2, function (t3, f3, to3) {
          if (t3 !== 'stbl') return
          walkBox(b, f3, to3, function (t4, f4, to4) {
            if (t4 === 'stts') {
              // 全量累计：条目数是容器自己给的，不能截断成前 4096 条 ——
              // 5000 条的 270 秒样本只算前 4096 条会变成 221 秒，前段被抓成试听。
              var n = u32be(b, f4 + 4)
              // entry_count 为 0 是空表：分片文件合法，普通 m4a 就是坏文件 —— 先记下来，由 readMp4 决定
              if (n === 0) { info.sttsEmpty = true; return }
              if (f4 + 8 + n * 8 > Math.min(to4, b.length)) { info.sttsCut = true; return }
              var sum = 0
              var cnt = 0
              for (var i = 0; i < n; i++) {
                var q = f4 + 8 + i * 8
                cnt += u32be(b, q)
                sum += u32be(b, q) * u32be(b, q + 4)
              }
              if (cnt > 0 && info.mediaTs > 0) { info.samples = cnt; info.sttsSec = sum / info.mediaTs }
              return
            }
            if (t4 === 'stsz') {
              var uni = u32be(b, f4 + 4)
              var sc = u32be(b, f4 + 8)
              if (uni > 0) { info.audioBytes = uni * sc; return }
              if (!(sc > 0) || f4 + 12 + sc * 4 > Math.min(to4, b.length)) { info.audioBytes = 0; return }
              var total = 0
              for (var j = 0; j < sc; j++) total += u32be(b, f4 + 12 + j * 4)
              info.audioBytes = total
            }
          })
        })
      })
    })
    return info
  }

  // moov：mvhd 头部时长 + 各音轨采样表 + 分片模板（mvex/trex/mehd）
  var readMoov = function (b, from, to) {
    var out = { movieSec: 0, movieTs: 0, tracks: [], fragmented: false, mehdSec: 0, mehdTs: 0, trexDur: 0, sttsCut: false, emptyStts: false }
    walkBox(b, from, to, function (type, cfrom, cto) {
      if (type === 'mvhd') {
        // 版本决定偏移：v1 的 creation/modification 各 8 字节
        var vr = byteAt(b, cfrom) === 1 ? readTime(b, cfrom, 1, 20, 24) : readTime(b, cfrom, 0, 12, 16)
        if (vr) { out.movieSec = vr.seconds; out.movieTs = vr.timescale }
        return
      }
      if (type === 'trak') {
        var track = readTrak(b, cfrom, cto)
        if (track.sttsCut) out.sttsCut = true
        if (track.sttsEmpty) out.emptyStts = true
        out.tracks.push(track)
        return
      }
      if (type !== 'mvex') return
      out.fragmented = true
      walkBox(b, cfrom, cto, function (t2, f2) {
        if (t2 === 'trex') {
          var d = u32be(b, f2 + 12)
          if (d > 0 && !out.trexDur) out.trexDur = d
          return
        }
        if (t2 === 'mehd') {
          var v = byteAt(b, f2)
          var dur = v === 1 ? u32be(b, f2 + 4) * 4294967296 + u32be(b, f2 + 8) : u32be(b, f2 + 4)
          if (dur > 0) { out.mehdSec = dur; out.mehdTs = out.movieTs }
        }
      })
    })
    return out
  }

  // sidx：分片索引，reference 里的 subsegment_duration 累加起来就是总时长
  var readSidx = function (b, from, to) {
    var v = byteAt(b, from)
    var ts = u32be(b, from + 8)
    if (!(ts > 0)) return 0
    var q = from + (v === 1 ? 32 : 24)
    var count = u32be(b, q - 4) & 0xffff
    if (!(count > 0) || count > 8192) return 0
    var sum = 0
    for (var i = 0; i < count; i++) {
      var at = q + i * 12
      if (at + 12 > Math.min(to, b.length)) return 0
      sum += u32be(b, at + 4)
    }
    return sum > 0 ? sum / ts : 0
  }

  // moof：tfdt 给这一片的起始时间，trun/tfhd 给这一片的样本时长
  var readMoof = function (b, from, to, trexDur) {
    var out = { tfdt: -1, dur: 0, samples: 0 }
    walkBox(b, from, to, function (type, cfrom, cto) {
      if (type !== 'traf') return
      var defDur = trexDur || 0
      var tfdt = -1
      var truns = []
      walkBox(b, cfrom, cto, function (t2, f2, to2) {
        if (t2 === 'tfhd') {
          var flags = u32be(b, f2) & 0xffffff
          var q = f2 + 8
          if (flags & 0x000001) q += 8
          if (flags & 0x000002) q += 4
          if ((flags & 0x000008) && q + 4 <= b.length) {
            var d = u32be(b, q)
            if (d > 0) defDur = d
          }
          return
        }
        if (t2 === 'tfdt') {
          tfdt = byteAt(b, f2) === 1
            ? u32be(b, f2 + 4) * 4294967296 + u32be(b, f2 + 8)
            : u32be(b, f2 + 4)
          return
        }
        if (t2 === 'trun') truns.push(f2)
      })
      if (tfdt >= 0) out.tfdt = out.tfdt < 0 ? tfdt : Math.min(out.tfdt, tfdt)
      for (var i = 0; i < truns.length; i++) {
        var f = truns[i]
        var fl = u32be(b, f) & 0xffffff
        var count = u32be(b, f + 4)
        var q2 = f + 8
        if (fl & 0x000001) q2 += 4
        if (fl & 0x000004) q2 += 4
        var stride = 4 * ((fl & 0x100 ? 1 : 0) + (fl & 0x200 ? 1 : 0) + (fl & 0x400 ? 1 : 0) + (fl & 0x800 ? 1 : 0))
        out.samples += count
        if ((fl & 0x000100) && stride > 0) {
          var sum = 0
          var ok = true
          for (var j = 0; j < count; j++) {
            var at = q2 + j * stride
            if (at + 4 > b.length) { ok = false; break }
            sum += u32be(b, at)
          }
          out.dur += ok ? sum : count * defDur
        } else {
          out.dur += count * defDur
        }
      }
    })
    return out
  }

  // 时长判定：采样表（stts）才是播放长度，mvhd 只是头部印章。
  // 只改 mvhd 的伪造文件（60 秒改成 270 秒，或反过来）在这里必然和采样表打架，以采样表为准。
  var moovDuration = function (moov) {
    var track = null
    var i
    for (i = 0; i < moov.tracks.length; i++) {
      if (moov.tracks[i].handler === 'soun' && (moov.tracks[i].sttsSec > 0 || moov.tracks[i].mediaSec > 0)) { track = moov.tracks[i]; break }
    }
    if (!track) {
      for (i = 0; i < moov.tracks.length; i++) {
        if (moov.tracks[i].sttsSec > 0 || moov.tracks[i].mediaSec > 0) { track = moov.tracks[i]; break }
      }
    }
    if (!track) return null
    var table = track.sttsSec > 0 ? track.sttsSec : track.mediaSec
    if (!(table > 0)) return null
    var sec = Math.round(table)
    if (moov.movieSec > 0) {
      var tol = Math.max(5, table * 0.1)
      if (Math.abs(moov.movieSec - table) > tol) {
        return { seconds: sec, how: 'mp4-stts(' + sec + 's; mvhd 写的是 ' + Math.round(moov.movieSec) + 's，对不上，按采样表)' }
      }
    }
    return { seconds: sec, how: 'mp4-stts(' + sec + 's)' }
  }

  // 采样表给出的时长要能对上实际音频字节：推出的码率跑出人耳档位就说明数字不可信
  var bytesPlausible = function (bytes, seconds) {
    if (!(bytes > 0) || !(seconds > 0)) return true
    var kbps = bytes * 8 / seconds / 1000
    return kbps >= 8 && kbps <= 12000
  }

  // 内容盒之后允许出现的只读尾盒：索引（mfra/mfro）与填充（free/skip/wide）
  var TRAILING_OK = { mfra: 1, mfro: 1, free: 1, skip: 1, wide: 1 }

  // m4a/mp4：faststart 把 moov 放在前面，256KB 窗口就够；非 faststart 的 moov 在文件末尾，
  // 窗口里只有 ftyp+mdat，这时返回 needTail 并带上 moov 的偏移，由 probeUrl 再 Range 取尾部。
  // fMP4（moof 在前）没有采样表，时长走 sidx / mehd / tfdt 时间线。
  // 认得出是 mp4 就绝不再回退到 mp3 帧扫描 —— mdat 里的随机字节会被当成帧头，60 秒能量成两倍。
  var readMp4 = function (b, total, whole) {
    var head0 = BOX_AT(b, 0)
    if (!head0) return null
    if (head0.type !== 'moov' && !(byteAt(b, 4) === 0x66 && byteAt(b, 5) === 0x74 && byteAt(b, 6) === 0x79 && byteAt(b, 7) === 0x70)) return null
    var moovAt = -1
    var moov = null
    var sidxSec = 0
    var mdatBytes = 0
    var fragDur = 0
    var fragCount = 0
    var lastTfdt = -1
    var lastFragDur = 0
    var nextAt = 0
    var endsFile = false
    var trailAt = 0
    var p = 0
    while (p + 8 <= b.length) {
      var x = BOX_AT(b, p)
      if (!x) break
      if (x.type === 'moov') {
        moovAt = p
        if (x.trunc) break
        moov = readMoov(b, p + x.head, x.end)
      } else if (x.type === 'sidx') {
        var s = readSidx(b, p + x.head, x.end)
        if (s > sidxSec) sidxSec = s
      } else if (x.type === 'mdat') {
        mdatBytes += x.end - p - x.head
      } else if (x.type === 'moof') {
        var m = readMoof(b, p + x.head, Math.min(x.end, b.length), moov ? moov.trexDur : 0)
        if (m.dur > 0) { fragDur += m.dur; fragCount++; lastFragDur = m.dur; if (m.tfdt >= 0) lastTfdt = m.tfdt }
      }
      if (x.trunc) {
        nextAt = x.end
        if (total > 0 && x.end === total) endsFile = true
        // 内容盒后面可能还挂着只读尾盒（mfra 67B、mfro 16B，或者几 KB 的 free）。
        // 到底是不是文件末尾，要按盒子类型走一遍才算，不能拿字节数拍脑袋。
        // 尾巴装得下就取回来走一遍（readTrail），装不下说明后面还有分片，走原来的末片逻辑。
        else if (total > 0 && x.end < total && (x.type === 'mdat' || x.type === 'moof') && total - x.end <= TAIL_BYTES) trailAt = x.end
        break
      }
      p = x.end
    }
    if (!moov) {
      // moov 在窗口后面：给出它的偏移（截断那个盒子的 end 就是下一个盒子的起点），
      // 让 probeUrl 取尾部（非 faststart 的常见形态）
      return { needTail: 'moov', moovAt: moovAt >= 0 ? moovAt : nextAt }
    }
    // 整个文件多大：有 Content-Range/Content-Length 就用它，否则用窗口里看到的 mdat
    var fileBytes = total > 0 ? total : mdatBytes
    // 1) sidx / mehd：分片索引或头部声明的总时长
    if (sidxSec > 0 && bytesPlausible(fileBytes, sidxSec)) return { seconds: Math.round(sidxSec), how: 'mp4-sidx(' + Math.round(sidxSec) + 's)' }
    if (moov.mehdSec > 0) {
      // mehd 的 fragment_duration 用的是 mvhd 的 movie timescale
      var mehdSec = moov.mehdTs > 0 ? moov.mehdSec / moov.mehdTs : moov.mehdSec
      if (mehdSec > 0 && bytesPlausible(fileBytes, mehdSec)) return { seconds: Math.round(mehdSec), how: 'mp4-mehd(' + Math.round(mehdSec) + 's)' }
    }
    // 2) 普通 m4a：采样表时长 + 字节交叉校验
    // 采样表没读全（声明的条目还没落进盒子）时不能拿半截和当总时长
    if (moov.sttsCut) return null
    // 空 stts 只有「真分片文件」才合法：必须有 mvex，而且文件里真的找到了 moof。
    // 否则普通 m4a 把 stts 清零、mdhd 写成 270 就能骗过时长判定（复验里的假放行变体）。
    if (moov.emptyStts && !(moov.fragmented && fragCount > 0)) return null
    var d = moovDuration(moov)
    var trackBytes = 0
    for (var i = 0; i < moov.tracks.length; i++) trackBytes += moov.tracks[i].audioBytes || 0
    if (d) {
      if (bytesPlausible(trackBytes || fileBytes, d.seconds)) return d
      return null
    }
    // 3) fMP4：moov 里没有采样表，时长只能从分片时间线来
    if (!moov.fragmented && !fragCount) return null
    var ts = 0
    for (var j = 0; j < moov.tracks.length; j++) {
      if (moov.tracks[j].mediaTs > 0 && (!moov.tracks[j].handler || moov.tracks[j].handler === 'soun')) { ts = moov.tracks[j].mediaTs; break }
    }
    if (!whole) {
      if (!(ts > 0) || !fragCount) return null
      // 文件正好到这段内容盒结束：窗口里最后一个 moof 就是末片
      if (endsFile && lastTfdt >= 0) {
        var tailSec = (lastTfdt + lastFragDur) / ts
        if (tailSec > 0 && bytesPlausible(fileBytes, tailSec)) return { seconds: Math.round(tailSec), how: 'mp4-tfdt(' + Math.round(tailSec) + 's)' }
        return null
      }
      // 尾巴不大：取回来按盒子类型走一遍，确认后面只剩索引/填充盒
      if (trailAt > 0) {
        return { needTail: 'trail', from: trailAt, mediaTs: ts, trexDur: moov.trexDur, fragCount: fragCount, lastTfdt: lastTfdt, lastFragDur: lastFragDur }
      }
      if (!(total > b.length)) return null
      return { needTail: 'frag', mediaTs: ts, trexDur: moov.trexDur }
    }
    var sec = lastTfdt >= 0 ? (lastTfdt + lastFragDur) / ts : fragDur / ts
    if (sec > 0 && bytesPlausible(fileBytes, sec)) return { seconds: Math.round(sec), how: 'mp4-tfdt(' + Math.round(sec) + 's)' }
    return null
  }

  // 从内容盒结束处开始，按盒子类型走到文件末尾：
  //   全是 mfra/mfro/free/skip/wide 且正好走到 total → 说明内容就在前面结束，末片时长可用；
  //   尾巴里还有 moof（多分片文件的正常形态）→ 用尾巴里最后一个 moof 的 tfdt + 时长；
  //   碰到认不出的盒子、或者没走到 total → 不下结论（宁可误杀）。
  var readTrail = function (b, total, from, info) {
    var ts = info.mediaTs
    if (!(ts > 0)) return 0
    var p = 0
    var lastMoof = null
    var clean = true
    while (p + 8 <= b.length) {
      var x = BOX_AT(b, p)
      if (!x || x.trunc) { clean = false; break }
      if (x.type === 'moof') {
        var m = readMoof(b, p + x.head, Math.min(x.end, b.length), info.trexDur)
        if (m.dur > 0 && m.tfdt >= 0 && (!lastMoof || m.tfdt >= lastMoof.tfdt)) lastMoof = m
      } else if (!TRAILING_OK[x.type]) {
        clean = false
        break
      }
      p = x.end
    }
    var sec = 0
    if (lastMoof) sec = (lastMoof.tfdt + lastMoof.dur) / ts
    else if (clean && from + p === total && info.fragCount > 0 && info.lastTfdt >= 0) sec = (info.lastTfdt + info.lastFragDur) / ts
    return sec > 0 ? Math.round(sec) : 0
  }

  // 尾部片段里的最后一个 moof：tfdt + 这一片的时长 = 总时长（分片是连续的）
  var fragTailSeconds = function (b, ts, trexDur) {
    if (!(ts > 0)) return 0
    var last = null
    for (var i = 4; i + 8 <= b.length; i++) {
      if (byteAt(b, i) !== 0x6d || byteAt(b, i + 1) !== 0x6f || byteAt(b, i + 2) !== 0x6f || byteAt(b, i + 3) !== 0x66) continue
      var x = BOX_AT(b, i - 4)
      if (!x || x.type !== 'moof') continue
      var m = readMoof(b, i - 4 + x.head, Math.min(x.end, b.length), trexDur)
      if (m.tfdt >= 0 && m.dur > 0 && (!last || m.tfdt >= last.tfdt)) last = m
    }
    if (!last) return 0
    return Math.round((last.tfdt + last.dur) / ts)
  }

  var readOgg = function (b, total, whole) {
    // 采样率只在前两个 header packet 里，从字节特征找，别指望 Content-Type 说清是 vorbis 还是 flac-in-ogg
    var rate = 0
    for (var i = 0; i + 32 < b.length && i < 8192; i++) {
      if (byteAt(b, i) === 0x76 && byteAt(b, i + 1) === 0x6f && byteAt(b, i + 2) === 0x72 && byteAt(b, i + 3) === 0x62 && byteAt(b, i + 4) === 0x69 && byteAt(b, i + 5) === 0x73) {
        // vorbis id packet: 01 'vorbis' version(4) channels(1) sampleRate(4) → 'vorbis' 之后 +11
        if (byteAt(b, i - 1) === 0x01) { rate = u32le(b, i + 11); break }
      }
      if (byteAt(b, i) === 0x46 && byteAt(b, i + 1) === 0x4c && byteAt(b, i + 2) === 0x41 && byteAt(b, i + 3) === 0x43) {
        // ogg-flac: 7f 'FLAC' ver(2) nheaders(2) 'fLaC' blockHeader(4) STREAMINFO(34)
        // 'FLAC' 之后 +8 是 'fLaC'，再 +8 是 STREAMINFO 数据，采样率在数据 +10
        rate = (byteAt(b, i + 26) << 12) | (byteAt(b, i + 27) << 4) | (byteAt(b, i + 28) >> 4)
        break
      }
    }
    if (!(rate > 0)) return null
    var granule = 0
    var lastEnd = 0
    for (var j = 0; j + 14 < b.length; j++) {
      if (byteAt(b, j) === 0x4f && byteAt(b, j + 1) === 0x67 && byteAt(b, j + 2) === 0x67 && byteAt(b, j + 3) === 0x53) {
        granule = u32le(b, j + 6) + u32le(b, j + 10) * 4294967296
        lastEnd = j
      }
    }
    if (!(granule > 0)) return null
    var winSec = granule / rate
    // whole = 整首都在手上，最后一个 granule 就是总样本数，不用再按偏移折算
    if (whole) return { seconds: Math.round(winSec), how: 'ogg-granule' }
    if (total > 0 && lastEnd > 0) return { seconds: Math.round(winSec * total / lastEnd), how: 'ogg-granule' }
    return null
  }

  // 按字节特征认格式，不看 Content-Type（实测两者经常对不上）
  var readAudio = function (b, total, whole) {
    if (!b || b.length < 16) return null
    if (byteAt(b, 0) === 0x66 && byteAt(b, 1) === 0x4c && byteAt(b, 2) === 0x61 && byteAt(b, 3) === 0x43) return readFlac(b)
    if (byteAt(b, 0) === 0x4f && byteAt(b, 1) === 0x67 && byteAt(b, 2) === 0x67 && byteAt(b, 3) === 0x53) return readOgg(b, total, whole)
    // ftyp 开头就是 mp4 家族（m4a）：只走 mp4 解析，找得到 moov 就量，找不到再由 probeUrl 取尾部
    if (byteAt(b, 4) === 0x66 && byteAt(b, 5) === 0x74 && byteAt(b, 6) === 0x79 && byteAt(b, 7) === 0x70) return readMp4(b, total, whole)
    return readMp3(b, total, whole)
  }

  // 唯一决策入口：accept / reject，理由必须可读。算不出时长（unknown）按 reject 处理。
  var decide = function (audio, total, meta) {
    var min = numOr(CONFIG.minSeconds, 0)
    if (!audio || !(audio.seconds > 0)) return { ok: false, reason: 'duration-unverifiable' }
    var sec = audio.seconds
    if (meta && meta.trialEnd > 0 && sec <= meta.trialEnd + 5) return { ok: false, reason: 'api-freeTrialInfo(' + sec + 's <= ' + meta.trialEnd + 's)' }
    if (meta && meta.expect > 0) {
      var tol = Math.max(8, Math.round(meta.expect * 0.15))
      if (sec + tol < meta.expect) {
        return { ok: false, reason: 'shorter-than-api-interval(' + sec + 's vs ' + meta.expect + 's' + (meta.vip ? ' ' + meta.flags.join(' ') : '') + ')' }
      }
    }
    // 判死的理由里带上量法：伪造 mvhd 这类冲突只有看到「按采样表」才知道判据生效了
    if (min > 0 && sec < min) return { ok: false, reason: 'shorter-than-minSeconds(' + sec + 's < ' + min + 's)' + (audio.how ? ' [' + audio.how + ']' : '') }
    return { ok: true, reason: audio.how + ' ' + sec + 's' }
  }

  // 一次 Range GET 同时拿状态、整首字节数和前 256KB 字节
  // depth 0 = 原始地址，1 = 跟过一次重定向。跳转目标拿不到就判死：
  // 实测 175.27.166.236 这类 *.php 代理报错时会 302 到 /&redirect=1 这种空路径，
  // 播放器跟过去只会拿到 403，然后播自己的错误提示音（整 24 秒，跟歌无关）。
  var probeUrl = function (url, meta, depth) {
    depth = depth || 0
    return new Promise(function (resolve) {
      var settled = false
      var finish = function (v) { if (!settled) { settled = true; resolve(v) } }
      var timer = setTimeout(function () { finish({ ok: false, reason: 'probe-timeout' }) }, CONFIG.verifyTimeout)
      try {
        lxRequest(url, {
          method: 'get',
          headers: { Range: 'bytes=0-' + (HEAD_BYTES - 1) },
          timeout: CONFIG.verifyTimeout,
        }, function (err, resp) {
          if (settled) return
          clearTimeout(timer)
          if (err || !resp || !resp.statusCode) return finish({ ok: false, reason: 'unreachable: ' + ((err && err.message) || 'no response') })
          var code = resp.statusCode
          var headers = resp.headers || {}
          if (code >= 300 && code < 400) {
            var loc = String(headers.location || '')
            if (!loc || depth > 0) return finish({ ok: false, reason: 'redirect ' + code + ' 指向非音频' })
            var next = loc
            try { next = new URL(loc, url).href } catch (e) {}
            probeUrl(next, meta, 1).then(finish, function () { finish({ ok: false, reason: 'redirect-failed' }) })
            return
          }
          if (code < 200 || code >= 300) return finish({ ok: false, reason: 'http ' + code })
          var total = 0
          var m = /\/(\d+)\s*$/.exec(String(headers['content-range'] || ''))
          if (m) total = numOr(m[1], 0)
          if (!total) total = numOr(headers['content-length'], 0)
          var ctype = String(headers['content-type'] || '')
          if (/json|html|text\/plain/i.test(ctype)) return finish({ ok: false, reason: 'content-type ' + ctype })
          if (CONFIG.minBytes > 0 && total > 0 && total < CONFIG.minBytes) return finish({ ok: false, reason: 'smaller-than-minBytes(' + total + 'B)' })
          var body = asBytes(resp.raw) || asBytes(resp.body)
          if (!body) return finish({ ok: false, reason: 'binary-unsupported' })
          // 200 = 服务端忽略了 Range，拿到的就是整个文件（chunked 代理没有 Content-Length 正是这种）；
          // 206 = 只有请求的那段窗口。两者「手上这份是不是整首」完全不同，混在一起要么误杀要么误放。
          var whole = code === 200 || body.length < HEAD_BYTES
          var audio = readAudio(body, total, whole)
          // 窗口里量不出来时分两条尾巴：
          //   moov —— 非 faststart 的 m4a，moov 在文件末尾，按 atom 头算出的偏移去取；
          //   frag —— fMP4，moov 里没有采样表，要读最后一片的 tfdt 才知道总时长。
          if (audio && audio.needTail) {
            if (whole || !(total > body.length)) return finish({ ok: false, reason: 'duration-unverifiable(' + audio.needTail + '-beyond-window)' })
            var tailAt = audio.needTail === 'trail' ? audio.from
              : audio.needTail === 'moov' && audio.moovAt > body.length && audio.moovAt < total
              ? audio.moovAt
              : Math.max(0, total - TAIL_BYTES)
            probeTail(url, tailAt).then(function (tail) {
              var got = null
              if (audio.needTail === 'moov') {
                got = tail ? readMp4(tail, total, false) : null
                if (got && got.needTail) got = null
              } else if (audio.needTail === 'trail') {
                var trailSec = tail ? readTrail(tail, total, audio.from, audio) : 0
                if (trailSec > 0 && bytesPlausible(total, trailSec)) got = { seconds: trailSec, how: 'mp4-tail(' + trailSec + 's)' }
              } else {
                var sec = tail ? fragTailSeconds(tail, audio.mediaTs, audio.trexDur) : 0
                if (sec > 0) got = { seconds: sec, how: 'mp4-tfdt(' + sec + 's)' }
              }
              var v = decide(got, total, meta)
              v.seconds = got ? got.seconds : 0
              v.bytes = total
              finish(v)
            })
            return
          }
          var verdict = decide(audio, total, meta)
          verdict.seconds = audio ? audio.seconds : 0
          verdict.bytes = total || body.length
          finish(verdict)
        })
      } catch (e) {
        clearTimeout(timer)
        finish({ ok: false, reason: 'probe-error: ' + ((e && e.message) || e) })
      }
    })
  }

  // 非 faststart 的 m4a 把 moov 放在文件末尾。按顶层 atom 算出的 moov 偏移再取一段就够，
  // 不必从头重拉。只认 206：服务端忽略 Range 回 200 说明它不按段给，这段字节不可信，判死更安全。
  var TAIL_BYTES = 512 * 1024
  var probeTail = function (url, start) {
    return new Promise(function (resolve) {
      var settled = false
      var finish = function (v) { if (!settled) { settled = true; resolve(v) } }
      var timer = setTimeout(function () { finish(null) }, CONFIG.verifyTimeout)
      try {
        lxRequest(url, {
          method: 'get',
          headers: { Range: 'bytes=' + start + '-' },
          timeout: CONFIG.verifyTimeout,
        }, function (err, resp) {
          if (settled) return
          clearTimeout(timer)
          if (err || !resp || resp.statusCode !== 206) return finish(null)
          finish(asBytes(resp.raw) || asBytes(resp.body))
        })
      } catch (e) {
        clearTimeout(timer)
        finish(null)
      }
    })
  }

  var race = function (list, ctx) {
    return new Promise(function (resolve, reject) {
      if (!list.length) {
        reject(new Error('no available source'))
        return
      }
      var i = 0
      var inflight = 0
      var done = false
      var errors = []
      // 可疑地址（id=undefined 这类）留作兜底：真地址全废了交回一个总比直接失败强。
      // 但兜底只收这类「本来就不像真地址」的，绝不拿判不了时长或者判成试听的地址顶替。
      var fallback = null
      var meta = ctx.meta || { expect: 0, trialEnd: 0, vip: false, flags: [] }
      var diag = { candidates: list.map(function (x) { return x.name }), trialFlags: meta.flags, decisions: [], errors: [] }

      var settle = function () {
        if (done) return false
        done = true
        diag.errors = errors
        if (globalThis.__lx_agg__) globalThis.__lx_agg__.last = diag
        if (fallback) resolve(fallback)
        else reject(new Error(errors.length ? errors.join(' | ') : 'no available source'))
        return true
      }

      // 成功路径也要落一次诊断，不然用户只看到「播 60 秒」的时候查不到是哪条判据放过去的
      var win = function (url) {
        diag.errors = errors
        if (globalThis.__lx_agg__) globalThis.__lx_agg__.last = diag
        done = true
        resolve(url)
      }

      var pump = function () {
        while (!done && inflight < CONFIG.concurrency && i < list.length) launch(list[i++])
        if (!done && i >= list.length && inflight === 0) settle()
      }

      var launch = function (entry) {
        inflight++
        callChild(entry, ctx).then(function (r) {
          inflight--
          if (done) return
          if (!r.ok) {
            if (!fallback) fallback = r.url
            pump()
            return
          }
          // verify=false 是显式逃生阀：明知可能拿到死链/试听，责任在配置，日志照样写清
          if (!CONFIG.verify) {
            diag.decisions.push({ source: entry.name, verdict: 'accept', reason: 'verify-disabled' })
            markOk(ctx.source, entry.name)
            win(r.url)
            return
          }
          // 探活也算「在飞」，否则 pump 会把「窗口空但还没验证完」误判成队列耗尽
          inflight++
          pump()
          probeUrl(r.url, meta).then(function (verdict) {
            inflight--
            // 判定日志先落，再判 done：已经输掉的候选后来才判完的结论同样有价值
            //（「这个源给的是 60 秒试听」这类信息不能因为别人先成功就丢掉）
            diag.decisions.push({
              source: entry.name,
              verdict: verdict.ok ? 'accept' : 'reject',
              reason: verdict.reason,
              seconds: verdict.seconds || 0,
              bytes: verdict.bytes || 0,
              url: r.url.slice(0, 160),
            })
            if (done) return
            if (verdict.ok) {
              markOk(ctx.source, entry.name)
              win(r.url)
              return
            }
            // 时长短/算不出时长不等于源坏了，不进冷却；只有连不上、超时、跳转无效才算坏源
            if (/unreachable|probe-timeout|probe-error|redirect/.test(verdict.reason)) markFail(ctx.source, entry.name)
            errors.push(entry.name + ': ' + verdict.reason)
            pump()
          })
        }, function (e) {
          inflight--
          if (done) return
          markFail(ctx.source, entry.name)
          errors.push(entry.name + ': ' + ((e && e.message) || e))
          pump()
        })
      }

      pump()
    })
  }

  // 先取远端配置再启动子源：建池时就能按最终顺序排好，省掉启动后重排
  var ready = loadRemoteConfig().then(function () {
    return Promise.race([
      Promise.all(CHILDREN.map(boot)),
      new Promise(function (resolve) { setTimeout(resolve, CONFIG.initWait) })
    ])
  })

  var sourceInfo = {}
  PLATFORMS.forEach(function (p) {
    sourceInfo[p] = { type: 'music', actions: ['musicUrl'], qualitys: QUALITYS.slice() }
  })

  ready.then(function () {
    // 子源全军覆没时把原因抛到控制台，不然只有「换源一直失败」这种没有下文的提示
    var live = PLATFORMS.filter(function (p) { return pool[p].length }).length
    if (!live) {
      console.error('[lx-aggregate] 没有子源成功初始化，boot 错误:')
      if (bootErrors.length) bootErrors.forEach(function (m) { console.error('  ' + m) })
      else console.error('  全部子源都没有调用 send(inited)')
    } else if (bootErrors.length) {
      console.warn('[lx-aggregate] 部分子源初始化失败: ' + bootErrors.join(' | '))
    }
    LX.send(EVENT_NAMES.inited, { status: true, openDevTools: false, sources: sourceInfo })
  })

  LX.on(EVENT_NAMES.request, function (ctx) {
    var action = ctx && ctx.action
    var source = ctx && ctx.source
    var info = (ctx && ctx.info) || {}
    if (action !== 'musicUrl') return Promise.reject(new Error('unsupported action: ' + action))
    if (PLATFORMS.indexOf(source) < 0) return Promise.reject(new Error('unsupported source: ' + source))
    var list = candidates(source, info.type)
    if (!list.length) return Promise.reject(new Error('no available source for ' + source))
    // meta 来自 lx 传进来的平台原始字段（fee/payed/freeTrialInfo/pay_play/pay_type/interval），
    // 试听判定的第一层判据就在它上面，见 songMeta / decide
    return race(list, { action: action, source: source, info: info, meta: songMeta(info) })
  })
})()
