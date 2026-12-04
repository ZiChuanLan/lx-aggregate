'use strict'
/**
 * 洛雪聚合音源的配置服务。
 *
 *   GET  /                   配置页（拖拽排序 / 启用禁用 → 实时生成链接）
 *   GET  /api/state          音源清单 + 当前配置
 *   POST /api/config         保存配置（带 x-token 时校验）
 *   GET  /config.json        下发配置，脚本启动时自己拉
 *   GET  /lx-aggregate.js    定制后的脚本；可用 ?order=&disable=&minBytes=&minSeconds= 临时覆盖
 *
 * 零依赖，只读写本目录下的 config.json 与 cache/。
 * 环境变量：PORT / HOST / PUBLIC_URL / ADMIN_TOKEN / UPSTREAM（逗号分隔的多个地址）
 */
const http = require('http')
const fs = require('fs')
const path = require('path')

const ROOT = __dirname
const PORT = Number(process.env.PORT || 8790)
const HOST = process.env.HOST || '127.0.0.1'
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '')
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''
const UPSTREAMS = (process.env.UPSTREAM || [
  'https://raw.githubusercontent.com/ZiChuanLan/lx-aggregate/build/lx-aggregate.js',
  'https://gh-proxy.org/raw.githubusercontent.com/ZiChuanLan/lx-aggregate/build/lx-aggregate.js',
].join(',')).split(',').map((s) => s.trim()).filter(Boolean)
const HEALTH_URLS = [
  'https://raw.githubusercontent.com/pdone/lx-music-source/health-status/health-state.json',
  'https://gh-proxy.org/raw.githubusercontent.com/pdone/lx-music-source/health-status/health-state.json',
]

const CONF_FILE = path.join(ROOT, 'config.json')
const CACHE_DIR = path.join(ROOT, 'cache')
const CACHE_FILE = path.join(CACHE_DIR, 'lx-aggregate.js')
const HEALTH_FILE = path.join(CACHE_DIR, 'health.json')
const TTL = 10 * 60 * 1000

// 配置就是脚本里那几个可调项的镜像；order 存完整顺序，rank() 才能完全确定
const DEFAULT_CONFIG = { order: [], disable: [], minBytes: 0, minSeconds: 90 }
const store = { script: null, scriptAt: 0, sources: [], health: {}, healthAt: 0, updatedAt: 0, missing: {}, features: {} }

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { return fallback }
}

const currentConfig = () => {
  const cfg = readJson(CONF_FILE, {})
  return {
    order: Array.isArray(cfg.order) ? cfg.order.filter((x) => typeof x === 'string') : [],
    disable: Array.isArray(cfg.disable) ? cfg.disable.filter((x) => typeof x === 'string') : [],
    minBytes: Number(cfg.minBytes) > 0 ? Number(cfg.minBytes) : 0,
    minSeconds: Number(cfg.minSeconds) > 0 ? Number(cfg.minSeconds) : 0,
  }
}

const saveConfig = (cfg) => {
  const clean = {
    order: (Array.isArray(cfg.order) ? cfg.order : []).filter((x) => typeof x === 'string').slice(0, 200),
    disable: (Array.isArray(cfg.disable) ? cfg.disable : []).filter((x) => typeof x === 'string').slice(0, 200),
    minBytes: Math.max(0, Math.min(50 * 1024 * 1024, Number(cfg.minBytes) || 0)),
    minSeconds: Math.max(0, Math.min(3600, Number(cfg.minSeconds) || 0)),
  }
  fs.writeFileSync(CONF_FILE, JSON.stringify(clean, null, 2))
  return clean
}

const fetchText = async (urls) => {
  let lastErr = null
  for (const url of urls) {
    // 非 http 地址当成仓库内的本地文件，方便离线调试与本地预览
    if (!/^https?:/.test(url)) return fs.promises.readFile(path.resolve(ROOT, url), 'utf8')
    try {
      const resp = await fetch(url, {
        headers: { 'user-agent': 'lx-aggregate-config' },
        signal: AbortSignal.timeout(20000),
      })
      if (resp.ok) return await resp.text()
      lastErr = new Error('HTTP ' + resp.status + ' ' + url)
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr || new Error('全部上游地址都失败')
}

// 产物 10 分钟一换；拉不到就用内存里的，再不行用磁盘缓存，实在没有才报错
const getScript = async () => {
  if (store.script && Date.now() - store.scriptAt < TTL) return store.script
  try {
    const text = await fetchText(UPSTREAMS)
    parseSources(text)
    store.script = text
    store.scriptAt = Date.now()
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    fs.writeFileSync(CACHE_FILE, text)
  } catch (e) {
    if (store.script) return store.script
    const cached = (() => { try { return fs.readFileSync(CACHE_FILE, 'utf8') } catch (_) { return null } })()
    if (!cached) throw e
    parseSources(cached)
    store.script = cached
    store.scriptAt = Date.now()
    console.warn('上游拉取失败，用磁盘缓存的产物继续: ' + e.message)
  }
  return store.script
}

const parseSources = (text) => {
  // 产物版本能力探测：build 分支还没跑到新版时，这里会全是 false，UI 要据此提示
  store.features = {
    remoteConfig: /^    remoteConfig: '',$/m.test(text),
    minBytes: /^    minBytes: \d+,?$/m.test(text),
    minSeconds: /^    minSeconds: \d+,?$/m.test(text),
  }
  const names = []
  const re = /\n    n: "([^"]+)",\n    c: function/g
  let m
  while ((m = re.exec(text))) names.push(m[1])
  store.sources = names
  store.updatedAt = Date.now()
}

const getHealth = async () => {
  if (Date.now() - store.healthAt < TTL && Object.keys(store.health).length) return store.health
  try {
    const json = JSON.parse(await fetchText(HEALTH_URLS))
    store.health = json.sources || {}
    store.healthAt = Date.now()
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    fs.writeFileSync(HEALTH_FILE, JSON.stringify(json))
  } catch (e) {
    store.health = readJson(HEALTH_FILE, {}).sources || {}
    store.healthAt = Date.now()
  }
  return store.health
}

// 只在唯一命中时替换：产物结构一旦变了，宁可 500 也不要悄悄下发一个没生效的脚本。
// optional 用于「老产物没有这个字段」——比如 build 分支还没跑到新版时，
// 缺 remoteConfig 只影响固定链接的自动同步，不该连整个脚本都发不出去。
const swap = (src, re, value, label, optional) => {
  const hits = src.match(new RegExp(re.source, 'gm')) || []
  if (!hits.length && optional) {
    store.missing[label] = true
    return src
  }
  if (hits.length !== 1) throw new Error('产物里定位 ' + label + ' 失败（命中 ' + hits.length + ' 次），上游结构可能变了')
  return src.replace(re, () => value)
}

const buildScript = (script, cfg) => {
  let out = script
  store.missing = {}
  if (PUBLIC_URL) {
    out = swap(out, /^    remoteConfig: '',$/m, '    remoteConfig: ' + JSON.stringify(PUBLIC_URL + '/config.json') + ',', 'remoteConfig', true)
  }
  // 老产物的 order / minBytes / remoteConfig 是 CONFIG 的最后一项，行尾没有逗号；
  // 新版把它们挪到中间才有。两种都接受，替换时统一补逗号（对象字面量允许尾逗号）。
  out = swap(out, /^    disable: \[[^\]]*\],$/m, '    disable: ' + JSON.stringify(cfg.disable) + ',', 'disable')
  out = swap(out, /^    order: \[[^\]]*\],?$/m, '    order: ' + JSON.stringify(cfg.order) + ',', 'order')
  out = swap(out, /^    minBytes: \d+,?$/m, '    minBytes: ' + cfg.minBytes + ',', 'minBytes', true)
  out = swap(out, /^    minSeconds: \d+,?$/m, '    minSeconds: ' + cfg.minSeconds + ',', 'minSeconds', true)
  return out
}

const send = (res, code, type, body) => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' })
  res.end(body)
}
const sendJson = (res, code, obj) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj))

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = []
  let size = 0
  req.on('data', (c) => {
    size += c.length
    if (size > 64 * 1024) { reject(new Error('请求体过大')); req.destroy(); return }
    chunks.push(c)
  })
  req.on('end', () => {
    try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch (e) { reject(new Error('非法 JSON')) }
  })
  req.on('error', reject)
})

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(path.join(ROOT, 'index.html')))
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      const script = await getScript()
      const health = await getHealth()
      const cfg = currentConfig()
      const rank = (name) => {
        const i = cfg.order.indexOf(name)
        return i < 0 ? cfg.order.length + name.charCodeAt(0) : i
      }
      return sendJson(res, 200, {
        sources: store.sources.slice().sort((a, b) => rank(a) - rank(b)).map((name) => ({
          name,
          health: health[name] || '',
        })),
        config: cfg,
        upstreamAt: new Date(store.scriptAt).toISOString(),
        publicUrl: PUBLIC_URL,
        hasToken: !!ADMIN_TOKEN,
        features: store.features,
      })
    }

    if (req.method === 'POST' && url.pathname === '/api/config') {
      if (ADMIN_TOKEN && req.headers['x-token'] !== ADMIN_TOKEN) return sendJson(res, 401, { error: 'token 不对' })
      const cfg = saveConfig(await readBody(req))
      return sendJson(res, 200, { ok: true, config: cfg })
    }

    if (req.method === 'GET' && url.pathname === '/config.json') {
      return sendJson(res, 200, currentConfig())
    }

    if (req.method === 'GET' && url.pathname === '/lx-aggregate.js') {
      const script = await getScript()
      const cfg = currentConfig()
      const pick = (key) => {
        const v = url.searchParams.get(key)
        return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : null
      }
      const order = pick('order')
      const disable = pick('disable')
      const minBytes = Number(url.searchParams.get('minBytes'))
      const eff = {
        order: order || cfg.order,
        disable: disable || cfg.disable,
        minBytes: minBytes > 0 ? minBytes : cfg.minBytes,
      }
      return send(res, 200, 'text/javascript; charset=utf-8', buildScript(script, eff))
    }

    if (req.method === 'GET' && url.pathname === '/healthz') return sendJson(res, 200, { ok: true })

    send(res, 404, 'text/plain; charset=utf-8', 'not found')
  } catch (e) {
    console.error(req.method, url.pathname, e.message)
    sendJson(res, 500, { error: e.message })
  }
})

server.listen(PORT, HOST, () => {
  console.log('lx-aggregate config server: http://' + HOST + ':' + PORT + (PUBLIC_URL ? '  public ' + PUBLIC_URL : ''))
})
