'use strict'
// 纯离线单元测试：全部走桩子源 + 本地 127.0.0.1 探活端点，CI 直接跑
const assert = require('assert')
const { loadEngine, stub, music, startServer, sleep } = require('./harness')

const P = ['kw']
const cases = []

const run = async () => {
  const srv = await startServer()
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
    const state = loadEngine(children, P)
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

  // 13. 时长过滤：约 25 秒的试听片段（1MB@320k）被丢弃，换下一个源
  {
    const children = [stub('aa', music()), stub('bb', music())]
    globalThis.__behavior = {
      aa: () => Promise.resolve(OK + '/trial.mp3'),
      bb: () => Promise.resolve(OK + '/big.mp3'),
    }
    const state = loadEngine(children, P)
    await sleep(200)
    const url = await state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } })
    assert.strictEqual(url, OK + '/big.mp3')
    cases.push('ok  短于 1.5 分钟的试听片段被丢弃并换源')
  }

  // 14. 只有试听片段、没有可用长音频时应该报错（不能把试听当成功）
  {
    const children = [stub('aa', music())]
    globalThis.__behavior = { aa: () => Promise.resolve(OK + '/trial.mp3') }
    const state = loadEngine(children, P)
    await sleep(200)
    await assert.rejects(
      () => state.handler({ action: 'musicUrl', source: 'kw', info: { type: '320k', musicInfo: {} } }),
      /too short/,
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

  await srv.close()
  console.log(cases.join('\n'))
  console.log('\n单元测试全部通过')
  process.exit(0)
}

process.on('unhandledRejection', () => {})
process.on('uncaughtException', (e) => { console.error('FAIL', e); process.exit(1) })
run().catch((e) => { console.error('FAIL', e); process.exit(1) })
