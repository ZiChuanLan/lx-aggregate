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
const loadEngine = (children, platforms, patch) => {
  const { lx, state } = makeLx()
  globalThis.__children__ = children
  let body = fs.readFileSync(path.join(ROOT, 'engine.js'), 'utf8')
    .replaceAll('__CHILDREN__', () => 'globalThis.__children__')
    .replaceAll('__PLATFORMS__', () => JSON.stringify(platforms))
  // patch: 往引擎源码里做定点替换，用来把 CONFIG.remoteConfig 指到本地桩服务
  if (patch) for (const from of Object.keys(patch)) body = body.replace(from, () => patch[from])
  globalThis.lx = lx
  ;(0, eval)(body)
  return state
}

// 桩子源：signature 与构建产物一致 —— 源码被内联成 function (lx) { ... }
const stub = (name, sources) => ({
  n: name,
  c: function (lx) {
    lx.on(lx.EVENT_NAMES.request, function (ctx) { return globalThis.__behavior[name](ctx) })
    lx.send(lx.EVENT_NAMES.inited, { status: true, sources: sources })
  },
})

const music = (qualitys, quality) => ({ kw: { type: 'music', actions: ['musicUrl'], qualitys: qualitys || [quality || '320k'] } })

// 本地探活端点：/dead 500，/short 100 字节，/long 5000 字节，/cfg* 返回 JSON 配置
const startServer = async () => {
  const server = http.createServer((req, res) => {
    const url = req.url
    const json = (obj) => {
      const s = JSON.stringify(obj)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(s)) })
      res.end(req.method === 'HEAD' ? undefined : s)
    }
    // /cfg-none 给一个不含任何字段的配置，/cfg-order 用于验证排序 + 禁用 + 长度过滤
    if (url.indexOf('/cfg-order') === 0) return json({ order: ['bb'], disable: ['aa'], minBytes: 1000 })
    if (url.indexOf('/cfg-min') === 0) return json({ minBytes: 1000 })
    if (url.indexOf('/cfg-') === 0) return json({})
    if (url.indexOf('/dead') === 0) {
      res.writeHead(500, { 'Content-Length': '0' })
      res.end()
      return
    }
    // 302 桩：真实代理报错时就是回一个指向错误页的 302，而不是音频
    if (url.indexOf('/redirect-err') === 0) {
      res.writeHead(302, { Location: '/errpage', 'Content-Type': 'application/json' })
      res.end()
      return
    }
    if (url.indexOf('/redirect-ok') === 0) {
      res.writeHead(302, { Location: '/big' })
      res.end()
      return
    }
    if (url.indexOf('/errpage') === 0) {
      res.writeHead(403, { 'Content-Length': '0' })
      res.end()
      return
    }
    const len = url.indexOf('/short') === 0 ? 100
      : url.indexOf('/trial') === 0 ? 1000000   // ≈25s@320k，试听片段
        : url.indexOf('/big') === 0 ? 4000000     // ≈100s@320k，正片
          : url.indexOf('/long') === 0 ? 5000 : 0
    res.writeHead(200, { 'Content-Length': String(len) })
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
