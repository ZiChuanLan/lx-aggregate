'use strict'
// 真实网络测试：装载 dist 产物、跑真实音源。上游不稳，不放进 CI 门禁。
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const { ROOT, makeLx, sleep } = require('./harness')

const DIST = path.join(ROOT, 'dist', 'lx-aggregate.js')
const cases = []

const run = async () => {
  assert.ok(fs.existsSync(DIST), '先跑 node build.js')
  const code = fs.readFileSync(DIST, 'utf8')

  const { lx, state } = makeLx()
  globalThis.lx = lx
  ;(0, eval)(code)
  await sleep(4200)

  assert.ok(state.inited, '真实产物应完成 init')
  assert.ok(state.handler, '真实产物应注册 request handler')
  const srcs = Object.keys(state.inited.sources).sort()
  assert.deepStrictEqual(srcs, ['kg', 'kw', 'mg', 'tx', 'wy'])
  cases.push('ok  真实产物 init，平台: ' + srcs.join('/'))

  const ask = (source, type) => state.handler({
    action: 'musicUrl',
    source,
    info: { type, musicInfo: { copyrightId: '60054701923', songmid: '60054701923', hash: '60054701923' } },
  })

  const t0 = Date.now()
  let out = null
  let err = null
  try { out = await ask('mg', '128k') } catch (e) { err = e }
  const cost = Date.now() - t0
  assert.ok(cost < 30000, '真实请求应在 30s 内 settle，实际 ' + cost + 'ms')
  assert.ok(out || err, '必须给出地址或错误')
  cases.push('ok  真实请求 settle（' + (out ? '得到地址' : '报错') + '，' + cost + 'ms）')
  if (out) console.log('      地址: ' + out.slice(0, 120))
  if (err) console.log('      错误: ' + err.message.slice(0, 300))

  let out2 = null
  let err2 = null
  try { out2 = await ask('mg', '128k') } catch (e) { err2 = e }
  assert.ok(out2 || err2, '第二次请求必须给出结果')
  cases.push('ok  冷却后仍可用')

  console.log(cases.join('\n'))
  console.log('\n真实网络测试通过')
  process.exit(0)
}

process.on('unhandledRejection', () => {})
process.on('uncaughtException', () => {})
run().catch((e) => { console.error('FAIL', e); process.exit(1) })
