/*
 * 聚合引擎。构建时由 build.js 注入子源清单与平台表，拼进 dist。
 *   0. 连失败两次的源进 5 分钟冷却，排到队尾 —— 上游死掉时不必每次都等满超时。
 *   1. 每个子源在「假 globalThis」里独立执行，互不污染，也绕开 contextBridge 只读的 window.lx。
 *   2. sources 声明用静态并集（不依赖线上 init 结果），handler 池动态填充（谁活下来用谁）。
 *   3. 请求按「声明音质匹配」排前面，队列 + 并发窗口竞速，首个成功即返回。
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
    // 探活超时（ms）
    verifyTimeout: 2500,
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
    // 直链估算时长小于这个秒数就当「试听片段」丢弃并换下一个源；0 表示不检查
    // 1.5 分钟 = 90 秒，试听片段通常 30~60 秒，正片基本 ≥120 秒
    minSeconds: 90,
    // 估算时长用的平均码率（bit/s），按请求音质取；只影响阈值宽松度
    bitrateByQuality: { '128k': 128000, '320k': 320000, flac: 900000, flac24bit: 1200000 }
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
              ;['minBytes', 'concurrency', 'timeout'].forEach(function (k) {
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
  // 由 minSeconds 换算出的最小字节数；估不准只影响阈值宽松度，宁可放过不误杀
  var minBytesForQuality = function (quality) {
    if (!CONFIG.minSeconds || CONFIG.minSeconds <= 0) return 0
    var br = (CONFIG.bitrateByQuality && CONFIG.bitrateByQuality[quality]) || 320000
    return Math.floor(CONFIG.minSeconds * br / 8)
  }

  // depth 0 = 原始地址，1 = 跟过一次重定向。跳转目标拿不到就判死：
  // 实测 175.27.166.236 这类 *.php 代理报错时会 302 到 /&redirect=1 这种空路径，
  // 播放器跟过去只会拿到 403，然后播自己的错误提示音（整 24 秒，跟歌无关）。
  var verifyUrl = function (url, quality, depth) {
    depth = depth || 0
    return new Promise(function (resolve) {
      var settled = false
      var timer = setTimeout(function () { if (!settled) { settled = true; resolve(false) } }, CONFIG.verifyTimeout)
      try {
        lxRequest(url, { method: 'head', timeout: CONFIG.verifyTimeout }, function (err, resp) {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (err || !resp || !resp.statusCode) return resolve(false)
          var code = resp.statusCode
          // 跟一次重定向再判。代理接口报错时也回 302，但指向的是错误页而不是音频
          if (code >= 300 && code < 400) {
            var loc = String((resp.headers && resp.headers.location) || '')
            if (!loc || depth > 0) return resolve(false)
            var next = loc
            try { next = new URL(loc, url).href } catch (e) {}
            verifyUrl(next, quality, 1).then(resolve, function () { resolve(false) })
            return
          }
          if (code >= 200 && code < 300) {
            // 国内那批 *.php?type=mp3&id= 代理对 HEAD 常常回 200 + application/json，
            // 那是接口在报错，不是音频；只认非文本型 content-type。
            // 有些源不返回歌，而是返回一段「请支持正版」的提示音，靠长度就能认出来。
            var len = parseInt((resp.headers && resp.headers['content-length']) || '0', 10)
            if (CONFIG.minBytes > 0 && len > 0 && len < CONFIG.minBytes) return resolve(false)
            // 按时长拦试听片段：content-length 除以该音质的平均码率得到估算秒数
            var needBytes = minBytesForQuality(quality)
            if (needBytes > 0 && len > 0 && len < needBytes) {
              if (globalThis.__lx_agg__) {
                globalThis.__lx_agg__.short = { url: url, quality: quality, bytes: len, need: needBytes }
              }
              return resolve('short')
            }
            var ctype = String((resp.headers && resp.headers['content-type']) || '')
            resolve(!ctype || !/json|html|text\/plain/i.test(ctype))
            return
          }
          // 跳转后的 403 不是防盗链，是目标页在拒绝，必须判死
          resolve(depth === 0 && (code === 403 || code === 405 || code === 501))
        })
      } catch (e) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(false)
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
      // 可疑地址留作兜底：真地址全试不出来时，交回一个总比直接失败强
      var fallback = null
      var diag = { candidates: list.map(function (x) { return x.name }), errors: [] }

      var settle = function () {
        if (done) return false
        done = true
        diag.errors = errors
        if (globalThis.__lx_agg__) globalThis.__lx_agg__.last = diag
        if (fallback) resolve(fallback)
        else reject(new Error(errors.length ? errors.join(' | ') : 'no available source'))
        return true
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
          if (!CONFIG.verify) {
            markOk(ctx.source, entry.name)
            done = true
            resolve(r.url)
            return
          }
          // 探活也算「在飞」，否则 pump 会把「窗口空但还没验证完」误判成队列耗尽
          inflight++
          pump()
          verifyUrl(r.url, (ctx.info && ctx.info.type)).then(function (good) {
            inflight--
            if (done) return
            if (good === true) {
              markOk(ctx.source, entry.name)
              done = true
              resolve(r.url)
              return
            }
            markFail(ctx.source, entry.name)
            errors.push(entry.name + ': ' + (good === 'short' ? 'too short (trial clip)' : 'unreachable'))
            // 试听片段不做兜底：拿它兜底等于把 30 秒版本当正片播
            if (good !== 'short' && !fallback) fallback = r.url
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
    return race(list, { action: action, source: source, info: info })
  })
})()
