'use strict'
// 纯离线单元测试：全部走桩子源 + 本地 127.0.0.1 探活端点，CI 直接跑
const assert = require('assert')
const fs = require('fs')
const { loadEngine, stub, music, startServer, sleep, makeMp3, boxSeq } = require('./harness')
const fixturePaths = require('./fixtures').ensure()

const P = ['kw']
const SEQ = { 'concurrency: 12': 'concurrency: 1' }
const cases = []

const run = async () => {
  // 真实 ffmpeg 样本：命令行见 test/fixtures.js；拿不到 ffmpeg 就整体 skip，不拿手写样本顶替
  const have = (k) => (fixturePaths && fixturePaths[k] ? fs.readFileSync(fixturePaths[k]) : null)
  const real = {}
  const add = (path, key, extra) => {
    const buf = have(key)
    if (!buf) return null
    real[path] = Object.assign({ buf: buf, type: 'audio/mp4', length: true }, extra || {})
    return buf
  }
  const real180 = add('/real/fmp4-180', 'fmp4single180')
  add('/real/fmp4-300', 'fmp4single300')
  add('/real/fmp4-dash-180', 'fmp4dash180')
  add('/real/m4a-270', 'm4a270')
  add('/real/m4a-60', 'm4a60')
  const real60 = add('/real/fmp4-60', 'fmp4single60')
  for (const k of ['mfrag36', 'mfrag60', 'mfrag100']) add('/real/' + k, k)
  // 回归项：total 报大 / 206 没有 Content-Range，都必须判死（只误杀，不假放行）
  add('/real/fmp4-180-lie', 'fmp4single180', { lieTotal: 5000 })
  add('/real/fmp4-180-nototal', 'fmp4single180', { noRangeTotal: true })

  // 在真实 ffmpeg 文件上改容器字段 / 追加尾部盒：媒体数据仍是真样本，只动盒子层
  const findIdx = (b, type) => b.indexOf(type)
  const mkBox = (type, size) => {
    const b = Buffer.alloc(size, 0)
    b.writeUInt32BE(size, 0)
    b.write(type, 4, 'latin1')
    return b
  }
  const setDur = (b, type, sec) => {
    const at = findIdx(b, type) + 4 // 跳过 type，指向 payload
    if (at < 4) return
    const ts = b.readUInt32BE(at + 12)
    if (ts > 0) b.writeUInt32BE(sec * ts, at + 16) // v0: timescale@12 duration@16
  }
  const variants = {}
  // A 变体 1：非分片 m4a 把 stts 清空、mdhd/mvhd 都写成 270 秒 —— 必须判死
  const m4aBase = have('m4a60') || have('m4a270')
  if (m4aBase) {
    const b = Buffer.from(m4aBase)
    b.writeUInt32BE(0, findIdx(b, 'stts') + 8) // entry_count = 0
    setDur(b, 'mdhd', 270)
    setDur(b, 'mvhd', 270)
    variants['/real/empty-stts-m4a'] = b
  }
  // A 变体 2：分片文件把 moof 改成不认识的盒子（整段 mdat、没有 moof）+ mdhd 写 270 —— 必须判死
  if (real180) {
    const b = Buffer.from(real180)
    b.write('froe', findIdx(b, 'moof'), 'latin1')
    setDur(b, 'mdhd', 270)
    variants['/real/fmp4-nomoof'] = b
    // B：单 moof + 不同尾部盒，都要放行（180 秒）
    const mfraAt = findIdx(b, 'mfra') - 4
    const orig = real180
    const mfraAtOrig = findIdx(orig, 'mfra') - 4
    variants['/real/trail-free2k'] = Buffer.concat([orig.slice(0, mfraAtOrig), mkBox('free', 2048), orig.slice(mfraAtOrig)])
    variants['/real/trail-mfra8k'] = Buffer.concat([orig.slice(0, mfraAtOrig), mkBox('mfra', 8192)])
    variants['/real/trail-2mfra'] = Buffer.concat([orig, mkBox('mfra', orig.length - mfraAtOrig)])
  }
  for (const k of Object.keys(variants)) real[k] = { buf: variants[k], type: 'audio/mp4', length: true }
  // 攻击样本：往 mdat 里塞一个「tfdt=0、声称 270 秒」的伪 moof，并让服务器从任意中段回 body。
  // 盒子链按 mdat 的 size 整段跳过，伪 moof 永远不该被解析到。
  const attack = {}
  const mkBox2 = (t, body) => {
    const b = Buffer.alloc(8 + body.length)
    b.writeUInt32BE(8 + body.length, 0)
    b.write(t, 4, 'latin1')
    body.copy(b, 8)
    return b
  }
  const fakeMoof = (durSec) => {
    const tfhd = Buffer.alloc(12)
    tfhd.writeUInt32BE(0x020008, 0)
    tfhd.writeUInt32BE(1, 4)
    tfhd.writeUInt32BE(1024, 8)
    const tfdt = Buffer.alloc(8)
    const trun = Buffer.alloc(12)
    trun.writeUInt32BE(0x000100, 0)
    trun.writeUInt32BE(1, 4)
    trun.writeUInt32BE(durSec * 44100, 8)
    const traf = mkBox2('traf', Buffer.concat([mkBox2('tfhd', tfhd), mkBox2('tfdt', tfdt), mkBox2('trun', trun)]))
    return mkBox2('moof', Buffer.concat([mkBox2('mfhd', Buffer.alloc(8)), traf]))
  }
  if (real180) {
    const b = Buffer.from(real180)
    const mdatAt = b.indexOf('mdat') - 4
    const fake = fakeMoof(270)
    fake.copy(b, mdatAt + 8 + 100000) // mdat 内部，长度不变
    attack['/real/fake-moof-180'] = { buf: b, type: 'audio/mp4', length: true }
    // 把 mdat 的 size 改成提前结束，后面接上伪 moof —— 链必须走不下去
    const c = Buffer.from(real180)
    const mdatAt2 = c.indexOf('mdat') - 4
    c.writeUInt32BE(348282 - mdatAt2, mdatAt2)
    attack['/real/mdat-cut'] = { buf: c, type: 'audio/mp4', length: true }
    // 服务器无视请求起点，从 348282 处回 body（Content-Range 如实写起点）
    attack['/real/from-mid'] = { buf: real180, type: 'audio/mp4', length: true, bodyFrom: 348282 }
  }
  if (real60) {
    // 同一个伪 moof 塞进 60 秒单 moof fMP4 的 mdat 里：必须仍判 60 并被 minSeconds 拒收
    const b = Buffer.from(real60)
    const mdatAt = b.indexOf('mdat') - 4
    fakeMoof(270).copy(b, mdatAt + 8 + 50000)
    attack['/real/fake-moof-60'] = { buf: b, type: 'audio/mp4', length: true }
  }
  for (const k of Object.keys(attack)) real[k] = attack[k]
  const srv = await startServer(real)
  const OK = srv.base

  // 1. 失败级联：前一个报错，后一个顶上
  {
    const children = [stub('aa', music()), stub('bb', music())]
    globalThis.__behavior = {
      aa: () => Promise.reject(new Error('boom')),
      bb: () => Promise.resolve(OK + '/bb.mp3'),
    }
    const state = loadEngine(children, P)
    await sleep(30)
    assert.ok(state.inited, '应触发 inited')
    assert.deepStrictEqual(Object.keys(state.inited.sources), ['kw'])
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/bb.mp3')
    cases.push('ok  失败级联回退')
  }

  // 2. 非 http 地址一律拒绝
  {
    const state = loadEngine([stub('cc', music())], P)
    globalThis.__behavior = { cc: () => Promise.resolve('ftp://nope') }
    await sleep(30)
    await assert.rejects(
      () => state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }),
      /cc: invalid url/,
    )
    cases.push('ok  非 http 地址被拒')
  }

  // 3. 单源超时（CONFIG.timeout = 5000）
  {
    const state = loadEngine([stub('dd', music())], P)
    globalThis.__behavior = { dd: () => new Promise(() => {}) }
    await sleep(30)
    const t0 = Date.now()
    await assert.rejects(
      () => state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }),
      /dd: timeout/,
    )
    const ms = Date.now() - t0
    assert.ok(ms > 4500 && ms < 6500, '超时应在 5s 附近，实际 ' + ms + 'ms')
    cases.push('ok  子源超时（' + ms + 'ms）')
  }

  // 4. 声明支持当前音质的源排最前
  {
    const children = [stub('ee', music(['128k'])), stub('ff', music(['flac24bit']))]
    const order = []
    globalThis.__behavior = {
      ee: () => { order.push('ee'); return Promise.resolve(OK + '/ee.mp3') },
      ff: () => { order.push('ff'); return Promise.resolve(OK + '/ff.mp3') },
    }
    // 并发窗口调成 1：音质优先级只决定「谁先发车」，窗口大于 1 时谁先回来是纯竞速，
    // 断言成落地的 URL 会变成看运气的测试
    const state = loadEngine(children, P, { 'concurrency: 12': 'concurrency: 1' })
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: 'flac24bit', musicInfo: {} } })
    assert.strictEqual(url, OK + '/ff.mp3')
    assert.strictEqual(order[0], 'ff', '声明支持该音质的源应排最前，实际: ' + order.join(','))
    cases.push('ok  音质匹配优先')
  }

  // 5. 探活失败的死链不采纳，继续试下一个
  {
    const children = [stub('gg', music()), stub('hh', music())]
    globalThis.__behavior = {
      gg: () => Promise.resolve(OK + '/dead.mp3'),
      hh: () => Promise.resolve(OK + '/live.mp3'),
    }
    const state = loadEngine(children, P)
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/live.mp3')
    cases.push('ok  死链被探活拦下')
  }

  // 6. id=undefined 这类假成功不当结果
  {
    const children = [stub('ii', music()), stub('jj', music())]
    globalThis.__behavior = {
      ii: () => Promise.resolve(OK + '/a.php?id=undefined&level=standard'),
      jj: () => Promise.resolve(OK + '/jj.mp3'),
    }
    const state = loadEngine(children, P)
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/jj.mp3')
    cases.push('ok  疑似无效地址被跳过')
  }

  // 7. 全是可疑地址时兜底返回，而不是整体失败
  {
    const state = loadEngine([stub('kk', music())], P)
    globalThis.__behavior = { kk: () => Promise.resolve(OK + '/b.php?id=undefined') }
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.ok(url.indexOf('undefined') > -1)
    cases.push('ok  疑似地址兜底')
  }

  // 8. 不支持的 action / source 直接拒绝
  {
    const state = loadEngine([stub('ll', music())], P)
    globalThis.__behavior = { ll: () => Promise.resolve(OK + '/ll.mp3') }
    await sleep(30)
    await assert.rejects(() => state.handler({ action: 'lyric', source: 'kw', info: {} }), /unsupported action/)
    await assert.rejects(() => state.handler({ action: 'musicUrl', source: 'tx', info: {} }), /unsupported source/)
    cases.push('ok  不支持的 action/source 被拒')
  }

  // 9. 熔断不把源彻底断掉：连续失败后仍能给出结果
  {
    const state = loadEngine([stub('mm', music())], P)
    let calls = 0
    globalThis.__behavior = {
      mm: () => { calls++; return Promise.resolve(OK + (calls <= 2 ? '/dead.mp3' : '/ok.mp3')) },
    }
    await sleep(30)
    for (let i = 0; i < 3; i++) {
      try { await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }) } catch (e) {}
    }
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/ok.mp3')
    cases.push('ok  熔断后仍可用')
  }

  // 10. 远端配置生效：禁用的源不再注册，排序按远端给的顺序
  {
    const children = [stub('aa', music()), stub('bb', music())]
    const calls = []
    globalThis.__behavior = {
      aa: () => { calls.push('aa'); return Promise.resolve(OK + '/aa.mp3') },
      bb: () => { calls.push('bb'); return Promise.resolve(OK + '/bb.mp3') },
    }
    const state = loadEngine(children, P, { "remoteConfig: ''": 'remoteConfig: ' + JSON.stringify(OK + '/cfg-order') })
    await sleep(200)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/bb.mp3')
    assert.deepStrictEqual(calls, ['bb'], '远端 disable 的源不该被调用')
    cases.push('ok  远端配置生效（禁用 + 排序）')
  }

  // 11. 远端配置挂了就沿用内置配置，不能把音源一起拖死
  {
    const children = [stub('aa', music())]
    globalThis.__behavior = { aa: () => Promise.resolve(OK + '/aa.mp3') }
    const state = loadEngine(children, P, { "remoteConfig: ''": 'remoteConfig: ' + JSON.stringify(OK + '/dead') })
    await sleep(200)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/aa.mp3')
    cases.push('ok  远端配置失败时回退')
  }

  // 12. 长度过滤：几百字节的「请支持正版」提示音被跳过，换下一个源
  {
    const children = [stub('aa', music()), stub('bb', music())]
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/short.mp3'),
      bb: () => Promise.resolve(OK + '/big.mp3'),
    }
    const state = loadEngine(children, P, { "remoteConfig: ''": 'remoteConfig: ' + JSON.stringify(OK + '/cfg-min') })
    await sleep(200)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/big.mp3')
    cases.push('ok  短音频（提示音）被长度过滤')
  }

  // 13. 时长过滤：合法完整的 60 秒文件被丢弃，换下一个源
  {
    const children = [stub('aa', music()), stub('bb', music())]
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/clip60.mp3'),
      bb: () => Promise.resolve(OK + '/big.mp3'),
    }
    const state = loadEngine(children, P, SEQ)
    await sleep(200)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/big.mp3')
    const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d && d.verdict === 'reject' && /shorter-than-minSeconds/.test(d.reason), '应记录拒收理由，实际: ' + JSON.stringify(d))
    cases.push('ok  60 秒试听片段被丢弃并换源（' + d.reason + '）')
  }

  // 14. 只有试听片段、没有可用长音频时应该报错（不能把试听当成功）
  {
    const children = [stub('aa', music())]
    globalThis.__behavior = { aa: () => Promise.resolve(OK + '/clip60.mp3') }
    const state = loadEngine(children, P)
    await sleep(200)
    await assert.rejects(
      () => state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }),
      /shorter-than-minSeconds/,
    )
    cases.push('ok  只有试听片段时报错')
  }

  // 14. 302 指向错误页：代理接口报错时的真实形态，必须判死换源
  {
    const children = [stub('rr', music()), stub('ss', music())]
    globalThis.__behavior = {
      rr: () => Promise.resolve(OK + '/redirect-err'),
      ss: () => Promise.resolve(OK + '/live'),
    }
    const state = loadEngine(children, P)
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/live', '302 到错误页应判死，继续试下一个')
    cases.push('ok  302 指向错误页被判死')
  }

  // 15. 正常的 302 到音频仍然放行，别把跟随改成一刀切
  {
    const children = [stub('tt', music())]
    globalThis.__behavior = { tt: () => Promise.resolve(OK + '/redirect-ok') }
    const state = loadEngine(children, P)
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/redirect-ok')
    cases.push('ok  正常 302 跟随后放行')
  }

  // 16. 完整的 60 秒文件在 128k 请求下必须被判试听。
  //     这一条专门盯住旧判据的漏洞：128k 请求的字节阈值是 90×128000/8 = 1.44MB，
  //     而 60 秒 320k 文件约 2.4MB —— 比阈值大，旧逻辑会直接采纳。
  {
    const clipBytes = makeMp3(60, { kbps: 320 }).length
    const oldThreshold = Math.floor(90 * 128000 / 8)
    assert.ok(clipBytes > oldThreshold, '这条测试要保证旧判据会放过它: ' + clipBytes + ' > ' + oldThreshold)
    const children = [stub('aa', music()), stub('bb', music())]
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/clip60.mp3'),
      bb: () => Promise.resolve(OK + '/full.mp3'),
    }
    const state = loadEngine(children, P)
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '128k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/full.mp3', '60 秒片段不能因为字节数超过旧阈值就被采纳')
    cases.push('ok  60 秒文件在 128k 请求下仍被判试听（' + clipBytes + 'B > 旧阈值 ' + oldThreshold + 'B）')
  }

  // 17. 拿不到 Content-Length（chunked）：按音频头推出的真实时长判定，而不是「算不出就放过」
  {
    const children = [stub('aa', music()), stub('bb', music())]
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/clip60low.mp3'), // 60 秒 32k，240KB，chunked 无长度
      bb: () => Promise.resolve(OK + '/fulltlen.mp3'), // 270 秒，chunked 无长度，带 ID3 TLEN
    }
    const state = loadEngine(children, P, SEQ)
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/fulltlen.mp3')
    const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d && /shorter-than-minSeconds\(60s/.test(d.reason), '无长度时也要量出 60 秒，实际: ' + JSON.stringify(d))
    const ok = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'bb')
    assert.ok(ok && ok.verdict === 'accept' && ok.seconds >= 260, '无长度但能推时长时应放行，实际: ' + JSON.stringify(ok))
    cases.push('ok  无 Content-Length 时按推断时长判定（reject 60s / accept ' + ok.seconds + 's）')
  }

  // 18. 403 和 chunked 无长度都是 reject，不许「拿不到就放过」
  {
    const children = [stub('aa', music()), stub('bb', music()), stub('cc', music())]
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/forbidden.mp3'),
      bb: () => Promise.resolve(OK + '/nocl.mp3'),
      cc: () => Promise.resolve(OK + '/full.mp3'),
    }
    const state = loadEngine(children, P, { 'concurrency: 12': 'concurrency: 1' })
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/full.mp3')
    const ds = globalThis.__lx_agg__.last.decisions || []
    assert.ok(ds.find((x) => x.source === 'aa' && /http 403/.test(x.reason)), '403 应判死: ' + JSON.stringify(ds))
    assert.ok(ds.find((x) => x.source === 'bb' && /duration-unverifiable/.test(x.reason)), 'chunked 无长度应 reject: ' + JSON.stringify(ds))
    cases.push('ok  HEAD/GET 403 与 chunked 无长度都判 reject')
  }

  // 19. API 层：musicInfo 带 freeTrialInfo 时，60 秒片段直接判试听
  {
    const children = [stub('aa', music()), stub('bb', music())]
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/clip60.mp3'),
      bb: () => Promise.resolve(OK + '/full.mp3'),
    }
    const state = loadEngine(children, P, SEQ)
    await sleep(30)
    const info = { type: '320k', musicInfo: { freeTrialInfo: { start: 0, end: 60 }, interval: '04:29' } }
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info })
    assert.strictEqual(url, OK + '/full.mp3')
    const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d && /api-freeTrialInfo/.test(d.reason), '应命中 API 层判据，实际: ' + JSON.stringify(d))
    cases.push('ok  freeTrialInfo 命中 API 层判据（' + d.reason + '）')
  }

  // 20. API 层：interval 与实测时长明显不符时判试听；但 VIP 标记本身不能一棍子打死正片
  {
    const children = [stub('aa', music()), stub('bb', music())]
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/clip60.mp3'),
      bb: () => Promise.resolve(OK + '/full.mp3'),
    }
    const state = loadEngine(children, P, SEQ)
    await sleep(30)
    const url = await state.handler({
      action: 'musicUrl',
      source: 'kw',
      info: { type: '320k', musicInfo: { interval: '04:29', pay_type: 1, fee: 1, payed: 0 } },
    })
    assert.strictEqual(url, OK + '/full.mp3')
    const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d && /shorter-than-api-interval/.test(d.reason), '应命中官方时长比对，实际: ' + JSON.stringify(d))
    cases.push('ok  interval 比对命中（' + d.reason + '）')
  }

  // 21. VIP 标记 + 完整正片必须放行（别把「有 VIP 标记」当成拒收整首的理由）
  {
    const state = loadEngine([stub('aa', music())], P)
    globalThis.__behavior = { aa: () => Promise.resolve(OK + '/full.mp3') }
    await sleep(30)
    const url = await state.handler({
      action: 'musicUrl',
      source: 'kw',
      info: { type: '320k', musicInfo: { interval: '04:29', fee: 1, payed: 0, freeTrialInfo: { start: 0, end: 60 } } },
    })
    assert.strictEqual(url, OK + '/full.mp3', 'VIP 歌拿到完整正片时应放行')
    cases.push('ok  VIP 标记的完整正片不被误杀')
  }

  // 22. ogg 容器（tx 部分后端就是 audio/x-ogg）：同样按实测时长判定
  {
    const children = [stub('aa', music()), stub('bb', music())]
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/ogg60.mp3'),
      bb: () => Promise.resolve(OK + '/oggfull.mp3'),
    }
    const state = loadEngine(children, P, SEQ)
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/oggfull.mp3')
    const ds = globalThis.__lx_agg__.last.decisions || []
    assert.ok(ds.find((x) => x.source === 'aa' && /shorter-than-minSeconds\(60s/.test(x.reason)), 'ogg 60 秒应被拒: ' + JSON.stringify(ds))
    assert.ok(ds.find((x) => x.source === 'bb' && x.verdict === 'accept' && /ogg-granule/.test(x.reason)), 'ogg 正片应放行: ' + JSON.stringify(ds))
    cases.push('ok  ogg 容器按实测时长判定')
  }

  // 23. 非 faststart 的 m4a（moov 在文件末尾）：必须按 mvhd 量，不能再回退到 mp3 帧扫描。
  //     旧代码在 256KB 窗口找不到 mvhd 就扫 mdat 里的随机字节当 mp3 帧，60 秒能扫成 103 秒。
  {
    const children = [stub('aa', music()), stub('bb', music())]
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/m4a60.mp4'),
      bb: () => Promise.resolve(OK + '/m4a270.mp4'),
    }
    const state = loadEngine(children, P, SEQ)
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/m4a270.mp4')
    const ds = globalThis.__lx_agg__.last.decisions || []
    const bad = ds.find((x) => x.source === 'aa')
    assert.ok(bad && bad.verdict === 'reject' && /shorter-than-minSeconds\(60s/.test(bad.reason), '非 faststart 的 60 秒 m4a 应量出 60 秒并拒收，实际: ' + JSON.stringify(bad))
    assert.strictEqual(bad.seconds, 60, '时长必须来自 mvhd，不能被 mp3 帧扫描带偏')
    const good = ds.find((x) => x.source === 'bb')
    assert.ok(good && good.verdict === 'accept' && /mp4-stts/.test(good.reason) && good.seconds >= 268, '270 秒 m4a 应按 moov 偏移取尾部量出时长并放行，实际: ' + JSON.stringify(good))
    cases.push('ok  非 faststart m4a 走 moov（reject 60s / accept ' + good.seconds + 's）')
  }

  // 24. ID3 TLEN 说谎：60 秒的文件标签写 270 秒。TLEN 只是元数据，不许单独作为放行依据。
  {
    const children = [stub('aa', music()), stub('bb', music())]
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/tlenlie.mp3'),
      bb: () => Promise.resolve(OK + '/full.mp3'),
    }
    const state = loadEngine(children, P, SEQ)
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/full.mp3')
    const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d && d.verdict === 'reject' && /shorter-than-minSeconds\(60s/.test(d.reason), 'TLEN=270000 的 60 秒文件必须按实测 60 秒拒收，实际: ' + JSON.stringify(d))
    assert.strictEqual(d.seconds, 60, '应以实测帧数为准，而不是标签里的 270')
    cases.push('ok  ID3 TLEN 说谎时按实测拒收（' + d.reason + '）')
  }

  // 25. chunked 且忽略 Range：服务端回 200 没有 Content-Length，但拿到的就是整个文件。
  //     这时要按已读到的全部帧算时长，不能因为「读不满窗口」把正常正片判死。
  {
    const state = loadEngine([stub('aa', music())], P)
    globalThis.__behavior = { aa: () => Promise.resolve(OK + '/chunkfull.mp3') }
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/chunkfull.mp3', 'chunked 的完整正片应放行')
    const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d && d.verdict === 'accept' && d.seconds >= 268, 'chunked 整首应量出 270 秒，实际: ' + JSON.stringify(d))
    cases.push('ok  chunked 无长度但整首在手上时放行（' + d.seconds + 's）')
  }

  // 26. 270 秒完整文件照旧放行：mp3（有长度）与 faststart m4a（moov 在前）都不能被新逻辑误杀
  {
    const state = loadEngine([stub('aa', music())], P)
    globalThis.__behavior = { aa: () => Promise.resolve(OK + '/full.mp3') }
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/full.mp3')
    const d1 = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d1 && d1.verdict === 'accept' && d1.seconds >= 268, '270 秒 mp3 应放行，实际: ' + JSON.stringify(d1))

    const state2 = loadEngine([stub('aa', music())], P)
    globalThis.__behavior = { aa: () => Promise.resolve(OK + '/m4afast.mp4') }
    await sleep(30)
    const url2 = await state2.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url2, OK + '/m4afast.mp4')
    const d2 = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d2 && d2.verdict === 'accept' && /mp4-stts/.test(d2.reason) && d2.seconds >= 268, 'faststart 的 270 秒 m4a 应放行，实际: ' + JSON.stringify(d2))
    cases.push('ok  270 秒完整 mp3/m4a 仍放行（' + d1.seconds + 's / ' + d2.seconds + 's）')
  }
  // 27. 伪造 mvhd 变长：60 秒文件把 mvhd 写成 270 秒（mdat 与 stts 还是 60 秒的）。
  //     mvhd 只是头部印章，采样表才是播放长度 —— 必须按采样表判 60 秒并拒收。
  {
    const state = loadEngine([stub('aa', music())], P)
    globalThis.__behavior = { aa: () => Promise.resolve(OK + '/m4aforgelong.mp4') }
    await sleep(30)
    await assert.rejects(
      () => state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }),
      /shorter-than-minSeconds\(60s/,
    )
    const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d && d.verdict === 'reject' && d.seconds === 60, 'mvhd 写 270 的 60 秒文件必须按采样表判 60 秒，实际: ' + JSON.stringify(d))
    assert.ok(/mvhd 写的是 270s/.test(d.reason), '拒收理由里要写清 mvhd 与采样表打架，实际: ' + d.reason)
    cases.push('ok  伪造 mvhd 变长的 60 秒 m4a 被采样表推翻（' + d.reason + '）')
  }

  // 28. 伪造 mvhd 变短：270 秒正片把 mvhd 写成 60 秒。不许因为「mvhd 说 60」就当完整版放行，
  //     也不能因此判死 —— 按采样表算 270 秒才放行。
  {
    const state = loadEngine([stub('aa', music())], P)
    globalThis.__behavior = { aa: () => Promise.resolve(OK + '/m4aforgeshort.mp4') }
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/m4aforgeshort.mp4')
    const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d && d.verdict === 'accept' && d.seconds >= 268, '270 秒文件不能被伪造的短 mvhd 判成 60 秒，实际: ' + JSON.stringify(d))
    assert.ok(/mvhd 写的是 60s/.test(d.reason), '理由里要写清 mvhd 撒谎、按采样表算，实际: ' + d.reason)
    cases.push('ok  伪造 mvhd 变短的 270 秒 m4a 按采样表放行（' + d.seconds + 's）')
  }

  // 29. fMP4（分片 m4a，moof 在 moov 后、moov 里没采样表）：时长走 sidx / tfdt 时间线。
  //     这条以前会被判 duration-unverifiable，把正常正片整死。
  {
    const bad = loadEngine([stub('aa', music()), stub('bb', music())], P, SEQ)
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/fmp4short.mp4'),
      bb: () => Promise.resolve(OK + '/fmp4full.mp4'),
    }
    await sleep(30)
    const url = await bad.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/fmp4full.mp4')
    const ds = globalThis.__lx_agg__.last.decisions || []
    const d1 = ds.find((x) => x.source === 'aa')
    assert.ok(d1 && d1.verdict === 'reject' && /shorter-than-minSeconds\(60s/.test(d1.reason), 'fMP4 60 秒应被拒，实际: ' + JSON.stringify(d1))
    const d2 = ds.find((x) => x.source === 'bb')
    assert.ok(d2 && d2.verdict === 'accept' && d2.seconds >= 269 && /mp4-sidx/.test(d2.reason), 'fMP4 270 秒应放行，实际: ' + JSON.stringify(d2))

    const noSidx = loadEngine([stub('cc', music())], P)
    globalThis.__behavior = { cc: () => Promise.resolve(OK + '/fmp4nosidx.mp4') }
    await sleep(30)
    const url2 = await noSidx.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url2, OK + '/fmp4nosidx.mp4')
    const d3 = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'cc')
    assert.ok(d3 && d3.verdict === 'accept' && d3.seconds >= 269 && /mp4-tfdt/.test(d3.reason), '没有 sidx 的 fMP4 要按末尾 tfdt 算，实际: ' + JSON.stringify(d3))
    cases.push('ok  fMP4 按 sidx/tfdt 判定（60s 拒 / ' + d2.seconds + 's 与 ' + d3.seconds + 's 放行）')
  }
  // 30. ffmpeg 默认 frag_keyframe+empty_moov+default_base_moof：整首只有一个 moof、没有 sidx，
  //     末片就在窗口里（mdat 一直延伸到文件末尾）。这种必须能量出时长，不能因为「尾部找不到 moof」判死。
  {
    for (const [path, want] of [['/fmp4single180.mp4', 180], ['/fmp4single300.mp4', 300]]) {
      const state = loadEngine([stub('aa', music())], P)
      globalThis.__behavior = { aa: () => Promise.resolve(OK + path) }
      await sleep(30)
      const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
      assert.strictEqual(url, OK + path, path + ' 应放行')
      const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
      assert.ok(d && d.verdict === 'accept' && Math.abs(d.seconds - want) <= 2, path + ' 应量出 ' + want + 's，实际: ' + JSON.stringify(d))
      assert.ok(/mp4-tfdt/.test(d.reason), path + ' 应走 tfdt，实际: ' + d.reason)
    }
    cases.push('ok  单 moof 的 fMP4 量出 180s / 300s')
  }

  // 31. stts 条目多到 5000 条：必须全量累计（以前只算前 4096 条，270 秒会变成 221 秒）；
  //     声明 5000 条却只写下一部分的样本要判 unverifiable，不许拿半截和当总时长。
  {
    const state = loadEngine([stub('aa', music())], P)
    globalThis.__behavior = { aa: () => Promise.resolve(OK + '/stts5000.mp4') }
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/stts5000.mp4')
    const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d && d.verdict === 'accept' && Math.abs(d.seconds - 270) <= 2, '5000 条 stts 的 270 秒样本应放行，实际: ' + JSON.stringify(d))

    const cut = loadEngine([stub('bb', music())], P)
    globalThis.__behavior = { bb: () => Promise.resolve(OK + '/sttscut.mp4') }
    await sleep(30)
    let out = ''
    try { out = await cut.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }) } catch (e) { out = 'reject:' + e.message }
    assert.ok(/duration-unverifiable/.test(out), '只读到部分 stts 应判 unverifiable，实际: ' + out)
    cases.push('ok  stts 5000 条全量累计（' + d.seconds + 's）；半截样本判 unverifiable')
  }

  // 32. mdhd version 1：creation/modification 是 8 字节且高 32 位非 0，套 v0 偏移会读到时间戳。
  {
    const state = loadEngine([stub('aa', music())], P)
    globalThis.__behavior = { aa: () => Promise.resolve(OK + '/m4av1.mp4') }
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/m4av1.mp4')
    const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d && d.verdict === 'accept' && Math.abs(d.seconds - 270) <= 2, 'mdhd v1 的 270 秒样本应放行，实际: ' + JSON.stringify(d))
    cases.push('ok  mdhd v1（高 32 位非 0）量出 ' + d.seconds + 's')
  }


  // 33. 真实 ffmpeg 样本（test/fixtures.js 现场生成，命令原文见那里；180s/128k 这个已入库）：
  //     ffmpeg -f lavfi -i sine=...duration=180 -c:a aac -b:a 128k
  //            -movflags frag_keyframe+empty_moov+default_base_moof out.mp4
  //     产出的是 ftyp/moov/moof/mdat/mfra，单 moof，末尾 mfra 67 字节 ——
  //     mdat 的 end 是 total-67，正是上一版 endsFile 判据漏掉的形态。
  {
    for (const [path, want, name] of [
      ['/real/fmp4-180', 180, 'fmp4-single-180s-128k'],
      ['/real/fmp4-300', 300, 'fmp4-single-300s-320k'],
      ['/real/fmp4-dash-180', 180, 'fmp4-dash-180s-128k'],
      ['/real/m4a-270', 270, 'm4a-nonfaststart-270s'],
    ]) {
      if (!real[path]) { console.log('    skip ' + name + '（没有 ffmpeg 现场生成）'); continue }
      const seq = boxSeq(real[path].buf)
      console.log('    盒序列 ' + name + ': ' + seq.join(' '))
      assert.ok(seq.some((x) => x.indexOf('ftyp') === 0) && seq.some((x) => x.indexOf('moov') === 0), name + ' 必须是真 mp4')
      const state = loadEngine([stub('aa', music())], P)
      globalThis.__behavior = { aa: () => Promise.resolve(OK + path) }
      await sleep(30)
      const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
      assert.strictEqual(url, OK + path, name + ' 应放行')
      const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
      assert.ok(d && d.verdict === 'accept' && Math.abs(d.seconds - want) <= 2, name + ' 应量出 ' + want + 's，实际: ' + JSON.stringify(d))
    }
    // 这两条断言是防「手写样本冒充真实文件」的护栏：默认 fMP4 必须带 mfra，-dash 必须带 sidx
    if (real['/real/fmp4-180']) assert.ok(boxSeq(real['/real/fmp4-180'].buf).some((x) => x.indexOf('mfra') === 0), '真实 ffmpeg 默认 fMP4 应带 mfra')
    if (real['/real/fmp4-dash-180']) assert.ok(boxSeq(real['/real/fmp4-dash-180'].buf).some((x) => x.indexOf('sidx') === 0), '-dash 样本应带 sidx')
    if (real['/real/m4a-270']) assert.ok(boxSeq(real['/real/m4a-270'].buf).findIndex((x) => x.indexOf('moov') === 0) > 1, '非 faststart m4a 的 moov 应在最后')

    if (real['/real/m4a-60']) {
      const st = loadEngine([stub('bb', music())], P)
      globalThis.__behavior = { bb: () => Promise.resolve(OK + '/real/m4a-60') }
      await sleep(30)
      await assert.rejects(
        () => st.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }),
        /shorter-than-minSeconds\(60s/,
        'faststart 的 60 秒 m4a 必须拒收',
      )
    }
    cases.push('ok  真实 ffmpeg 样本：fMP4 180/300、dash 180、m4a 270 放行，m4a 60 拒收')
  }

  // 34. 长度撒谎的回归：total 报大 5000 字节、206 只有 Content-Length 没有 Content-Range，
  //     都不能被「尾部盒」这条路径糊过去，两种都只许误杀。
  if (real['/real/fmp4-180-lie']) {
    for (const path of ['/real/fmp4-180-lie', '/real/fmp4-180-nototal']) {
      const state = loadEngine([stub('aa', music())], P)
      globalThis.__behavior = { aa: () => Promise.resolve(OK + path) }
      await sleep(30)
      let out = ''
      try { out = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }) } catch (e) { out = 'reject:' + e.message }
      assert.ok(/duration-unverifiable/.test(out), path + ' 应安全拒绝，实际: ' + out)
    }
    cases.push('ok  total 谎报 / 无 Content-Range 仍安全拒绝')
  }

  // 35. 空 stts 只在「真分片」时才合法：把 stts 清零、mdhd/mvhd 写成 270 秒的普通 m4a，
  //     以及「有 mvex、整段 mdat、没有 moof」的分片壳，都必须判死（复验里的两个假放行变体）。
  for (const path of ['/real/empty-stts-m4a', '/real/fmp4-nomoof']) {
    if (!real[path]) continue
    const state = loadEngine([stub('aa', music())], P)
    globalThis.__behavior = { aa: () => Promise.resolve(OK + path) }
    await sleep(30)
    let out = ''
    try { out = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }) } catch (e) { out = 'reject:' + e.message }
    assert.ok(/duration-unverifiable/.test(out), path + ' 应判死，实际: ' + out)
  }
  if (real['/real/empty-stts-m4a'] || real['/real/fmp4-nomoof']) cases.push('ok  空 stts 的非分片 / 无 moof 变体不再假放行')

  // 36. 单 moof 后面挂不同尾部盒：free 2KB、mfra 8KB、两个 mfra 都要放行；
  //     判断只看盒子类型，不用字节阈值。
  for (const [path, name] of [
    ['/real/trail-free2k', 'free 2KB'],
    ['/real/trail-mfra8k', 'mfra 8KB'],
    ['/real/trail-2mfra', '两个 mfra'],
  ]) {
    if (!real[path]) continue
    const state = loadEngine([stub('aa', music())], P)
    globalThis.__behavior = { aa: () => Promise.resolve(OK + path) }
    await sleep(30)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + path, name + ' 尾部应放行')
    const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
    assert.ok(d && d.verdict === 'accept' && Math.abs(d.seconds - 180) <= 2, name + ' 应量出 180s，实际: ' + JSON.stringify(d))
  }
  if (real['/real/trail-free2k']) {
    const seqFree = boxSeq(real['/real/trail-free2k'].buf)
    console.log('    盒序列 尾部变体 free2k: ' + seqFree.join(' '))
    cases.push('ok  单 moof + free 2KB / mfra 8KB / 两个 mfra 都放行')
  }


  // 37. 攻击样本：mdat 内部的伪 moof 不能被当成时长依据；服务器从任意中段回 body 要判死；
  //     mdat size 提前结束时链走不完，也只许 unverifiable。
  if (real['/real/fake-moof-180']) {
    const cases2 = [
      ['/real/fake-moof-180', 180, 'mdat 里塞了声称 270 秒的伪 moof'],
      ['/real/mdat-cut', 0, 'mdat size 提前结束'],
      ['/real/from-mid', 0, '服务器从中段回 body'],
    ]
    for (const [path, want, name] of cases2.filter((c) => real[c[0]])) {
      const state = loadEngine([stub('aa', music())], P)
      globalThis.__behavior = { aa: () => Promise.resolve(OK + path) }
      await sleep(30)
      let out = ''
      let sec = 0
      try { out = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }) } catch (e) { out = 'reject:' + e.message }
      const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
      sec = (d && d.seconds) || 0
      if (want > 0) {
        assert.ok(/^http/.test(out) && Math.abs(sec - want) <= 2, name + ' 应量出 ' + want + 's，实际: ' + JSON.stringify(d))
      } else {
        assert.ok(!/^http/.test(out) && /duration-unverifiable/.test(out), name + ' 应判死，实际: ' + JSON.stringify(d))
      }
    }
    if (real['/real/fake-moof-60']) {
      const st6 = loadEngine([stub('cc', music())], P)
      globalThis.__behavior = { cc: () => Promise.resolve(OK + '/real/fake-moof-60') }
      await sleep(30)
      let out6 = ''
      try { out6 = await st6.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }) } catch (e) { out6 = 'reject:' + e.message }
      assert.ok(/shorter-than-minSeconds\(60s/.test(out6), '60s 文件里的伪 270s moof 必须仍判 60 并拒收，实际: ' + out6)
    }
    cases.push('ok  伪 moof 在 mdat 内被跳过（180s 判 180、60s 判 60 拒收）；中段 body 与 mdat 早停都判死')
  }

  // 38. 多分片：36/60/100 个 moof 的真实 ffmpeg 文件，都靠「走到 EOF 时最后一个 moof」定时长。
  //     请求次数由字节数决定（512KB 一跳），不是分片数，所以 1.9MB 的文件 4 跳就够。
  {
    let n = 0
    for (const k of ['mfrag36', 'mfrag60', 'mfrag100']) {
      const path = '/real/' + k
      if (!real[path]) continue
      const seq = boxSeq(real[path].buf)
      const moofs = seq.filter((x) => x.indexOf('moof') === 0).length
      const state = loadEngine([stub('aa', music())], P)
      globalThis.__behavior = { aa: () => Promise.resolve(OK + path) }
      await sleep(30)
      const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
      assert.strictEqual(url, OK + path, k + ' 应放行')
      const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
      assert.ok(d && d.verdict === 'accept' && Math.abs(d.seconds - 180) <= 2, k + '（' + moofs + ' moof）应量出 180s，实际: ' + JSON.stringify(d))
      n++
    }
    if (n) cases.push('ok  多分片 36/60/100 moof 都量出 180s（' + n + ' 个真实样本）')
  }

  // 37. 攻击样本：mdat 内部的伪 moof 不能被当成时长依据；服务器从任意中段回 body 要判死；
  //     mdat size 提前结束时链走不完，也只许 unverifiable。
  if (real['/real/fake-moof-180']) {
    const cases2 = [
      ['/real/fake-moof-180', 180, 'mdat 里塞了声称 270 秒的伪 moof'],
      ['/real/mdat-cut', 0, 'mdat size 提前结束'],
      ['/real/from-mid', 0, '服务器从中段回 body'],
    ]
    for (const [path, want, name] of cases2) {
      const state = loadEngine([stub('aa', music())], P)
      globalThis.__behavior = { aa: () => Promise.resolve(OK + path) }
      await sleep(30)
      let out = ''
      let sec = 0
      try { out = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }) } catch (e) { out = 'reject:' + e.message }
      const d = (globalThis.__lx_agg__.last.decisions || []).find((x) => x.source === 'aa')
      sec = (d && d.seconds) || 0
      if (want > 0) {
        assert.ok(/^http/.test(out) && Math.abs(sec - want) <= 2, name + ' 应量出 ' + want + 's，实际: ' + JSON.stringify(d))
      } else {
        assert.ok(!/^http/.test(out) && /duration-unverifiable/.test(out), name + ' 应判死，实际: ' + JSON.stringify(d))
      }
    }
    cases.push('ok  伪 moof 在 mdat 内被跳过（180s 仍判 180）；中段 body 与 mdat 早停都判死')
  }

  await srv.close()
  console.log(cases.join('\n'))
  console.log('\n单元测试全部通过')
  process.exit(0)
}

process.on('unhandledRejection', () => {})
process.on('uncaughtException', (e) => { console.error('FAIL', e); process.exit(1) })
run().catch((e) => { console.error('FAIL', e); process.exit(1) })
