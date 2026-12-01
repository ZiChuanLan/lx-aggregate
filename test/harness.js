'use strict'
// 测试共用：Node 版 lx 桩 + 引擎装载 + 桩子源
const fs = require('fs')
const path = require('path')
const http = require('http')
const https = require('https')
const zlib = require('zlib')
const crypto = require('crypto')
const { URL } = require('url')

const ROOT = path.join(__dirname, '..')

const makeLx = () => {
  const EVENT_NAMES = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' }
  const state = { inited: null, handler: null, updates: [] }
  const lx = {
    EVENT_NAMES,
    version: '2.0.0',
    env: 'desktop',
    currentScriptInfo: { name: 'harness', description: '', version: '0', author: '', homepage: '', rawScript: '' },
    request(url, opts = {}, cb) {
      const method = (opts.method || 'get').toUpperCase()
      let body = opts.body
      if (body && typeof body !== 'string') body = JSON.stringify(body)
      const headers = Object.assign({}, opts.headers)
      if (body && !headers['Content-Length']) headers['Content-Length'] = Buffer.byteLength(body)
      let u
      try { u = new URL(url) } catch (e) { cb(e, null, null); return () => {} }
      const mod = u.protocol === 'https:' ? https : http
      const req = mod.request(u, { method, headers, timeout: Math.min(opts.timeout || 15000, 30000) }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const raw = Buffer.concat(chunks)
          let parsed = raw.toString()
          try { parsed = JSON.parse(parsed) } catch (_) {}
          cb(null, { statusCode: res.statusCode, statusMessage: res.statusMessage, headers: res.headers, bytes: raw.length, raw: raw.toString(), body: parsed }, parsed)
        })
      })
      req.on('timeout', () => req.destroy(new Error('timeout')))
      req.on('error', (e) => cb(e, null, null))
      if (body) req.write(body)
      req.end()
      return () => req.destroy()
    },
    send(name, data) {
      if (name === 'inited') { state.inited = data; return Promise.resolve() }
      state.updates.push({ name, data })
      return Promise.resolve()
    },
    on(name, handler) {
      if (name === 'request') state.handler = handler
      return Promise.resolve()
    },
    utils: {
      crypto: {
        aesEncrypt(buffer, mode, key, iv) { const c = crypto.createCipheriv(mode, key, iv); return Buffer.concat([c.update(buffer), c.final()]) },
        rsaEncrypt(buffer, key) { buffer = Buffer.concat([Buffer.alloc(128 - buffer.length), buffer]); return crypto.publicEncrypt({ key, padding: crypto.constants.RSA_NO_PADDING }, buffer) },
        randomBytes(size) { return crypto.randomBytes(size) },
        md5(str) { return crypto.createHash('md5').update(str).digest('hex') },
      },
      buffer: { from(...a) { return Buffer.from(...a) }, bufToString(buf, format) { return Buffer.from(buf, 'binary').toString(format) } },
      zlib: {
        inflate(buf) { return new Promise((res, rej) => zlib.inflate(buf, (e, d) => e ? rej(new Error(e.message)) : res(d))) },
        deflate(d) { return new Promise((res, rej) => zlib.deflate(d, (e, b) => e ? rej(new Error(e.message)) : res(b))) },
      },
    },
  }
  return { lx, state }
}

// 装载引擎：把 __CHILDREN__ / __PLATFORMS__ 换成实测数据后执行
const loadEngine = (children, platforms) => {
  const { lx, state } = makeLx()
  const body = fs.readFileSync(path.join(ROOT, 'engine.js'), 'utf8')
    .replaceAll('__CHILDREN__', () => JSON.stringify(children))
    .replaceAll('__PLATFORMS__', () => JSON.stringify(platforms))
  globalThis.lx = lx
  ;(0, eval)(body)
  return state
}

// 桩子源：init 声明 sources，请求转给 globalThis.__behavior[名字]
const stub = (name, sources) => ({
  n: name,
  c: 'globalThis.lx.on(globalThis.lx.EVENT_NAMES.request, function (ctx) { return globalThis.__behavior.' + name + '(ctx) })\n' +
    'globalThis.lx.send(globalThis.lx.EVENT_NAMES.inited, { status: true, sources: ' + JSON.stringify(sources) + ' })',
})

const music = (qualitys, quality) => ({ kw: { type: 'music', actions: ['musicUrl'], qualitys: qualitys || [quality || '320k'] } })

// 本地探活端点：/ok 200，/dead 500
const startServer = async () => {
  const server = http.createServer((req, res) => {
    const dead = req.url.indexOf('/dead') === 0
    res.writeHead(dead ? 500 : 200, { 'Content-Length': '0' })
    res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    base: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise((r) => server.close(r)),
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

module.exports = { ROOT, makeLx, loadEngine, stub, music, startServer, sleep }
