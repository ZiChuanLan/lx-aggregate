#!/usr/bin/env node
/**
 * 把 lx-music-source 下的音源打包成一个洛雪自定义源脚本。
 *
 *   node build.js                  # 只打包上游判为「可用」的音源
 *   node build.js --all            # 不做健康过滤，全部打包
 *   node build.js --update         # 先 git pull 再打包
 *   node build.js --only a,b,c     # 只打包指定音源（跳过健康过滤）
 *   node build.js --exclude a,b    # 排除指定音源
 *
 * 产物：dist/lx-aggregate.js（洛雪「自定义源」直接导入）
 */
'use strict'

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = __dirname
const REPO = 'https://github.com/pdone/lx-music-source.git'
const SRC = path.join(ROOT, 'sources', 'lx-music-source')
const DIST = path.join(ROOT, 'dist', 'lx-aggregate.js')

// 上游 probe.py 每天 01:00(北京时间) 把音源级健康度写到这个分支
const HEALTH_URL = 'https://raw.githubusercontent.com/pdone/lx-music-source/health-status/health-state.json'
const HEALTHY = '可用'

// 洛雪只认这几个平台；qs/xm/bili/ytb/git/qsvip 等会被客户端直接丢弃
const PLATFORMS = ['kw', 'kg', 'tx', 'wy', 'mg']

const argv = process.argv.slice(2)
const flag = (name) => argv.includes('--' + name)
const value = (name) => {
  const i = argv.indexOf('--' + name)
  return i < 0 ? null : (argv[i + 1] || '').split(',').map(s => s.trim()).filter(Boolean)
}

// 一律用 git 子进程问真相：.git 是空目录、半截 clone、或者目录压根不是仓库，
// git 都会往上找到外层仓库，光看 .git 存不存在会把这些情况当成「已 clone」。
const gitOut = (args) => {
  try {
    return execFileSync('git', ['-C', SRC].concat(args), { encoding: 'utf8', stdio: 'pipe' }).trim()
  } catch (e) {
    return ''
  }
}
const repoState = () => {
  if (!fs.existsSync(path.join(SRC, '.git'))) return 'missing'
  const top = gitOut(['rev-parse', '--show-toplevel'])
  if (!top) return 'broken'
  const same = path.resolve(top).toLowerCase() === path.resolve(SRC).toLowerCase()
  return same ? 'ok' : 'broken'
}
const upstreamInfo = () => {
  const sha = gitOut(['rev-parse', '--short=8', 'HEAD'])
  if (!sha) return '未知'
  return sha + ' ' + gitOut(['log', '-1', '--format=%s'])
}

const ensureSource = () => {
  const state = repoState()
  // 网络抖动不该让整次打包失败：拉不到就用本地副本继续
  if (state === 'missing') {
    fs.mkdirSync(path.dirname(SRC), { recursive: true })
    console.log('clone', REPO)
    try {
      execFileSync('git', ['clone', '--depth', '1', REPO, SRC], { stdio: 'inherit' })
    } catch (e) {
      throw new Error('克隆上游仓库失败，无法首次打包: ' + e.message)
    }
    return
  }
  if (state === 'broken') {
    // 以前这里会静默用残留目录：音源清单停在上一次的样子，健康状态也拉不到，
    // 两个机器打出来的音源数和体积就对不上了。宁可在这里失败。
    throw new Error(
      'sources/' + path.basename(SRC) + ' 不是有效的 git 仓库（.git 是空目录或半截 clone）。\n' +
        '这种状态下既不会重新克隆、也拉不到健康状态，打出来的是本机残留的旧音源。\n' +
        '删掉这个目录后重跑 node build.js 即可。'
    )
  }
  if (!flag('update')) return
  console.log('pull', SRC)
  try {
    execFileSync('git', ['-C', SRC, 'pull', '--ff-only'], { stdio: 'inherit' })
  } catch (e) {
    console.warn('上游更新失败，改用本地副本继续: ' + e.message.split('\n')[0])
  }
}

// 用 git 而不是 fetch 拉健康状态：复用已 clone 的上游仓库，走 git 自己的网络配置，
// 不受 Node 的代理/证书环境变量影响。拉不到就不过滤，别让上游的探测脚本卡住构建。
const fetchHealth = () => {
  try {
    execFileSync('git', ['-C', SRC, 'fetch', '--depth', '1', 'origin', 'health-status'], { stdio: 'pipe' })
    const raw = execFileSync('git', ['-C', SRC, 'show', 'FETCH_HEAD:health-state.json'], { encoding: 'utf8', stdio: 'pipe' })
    const json = JSON.parse(raw)
    return { sources: json.sources || {}, updatedAt: json.updated_at || '未知', ok: true }
  } catch (e) {
    console.warn('健康状态拉取失败，本次不做过滤: ' + String(e.message).split('\n')[0])
    return { sources: {}, updatedAt: null, ok: false }
  }
}

const collect = (health) => {
  const dirs = fs.readdirSync(SRC, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.'))
    .map(d => d.name)
    .sort()

  const only = value('only')
  const exclude = new Set(value('exclude') || [])
  const children = []
  const skipped = []
  const untested = []

  for (const name of dirs) {
    if (only && !only.includes(name)) continue
    if (exclude.has(name)) continue
    // 只剔除明确判死的。上游状态文件常年滞后（探测脚本哪天挂了就不更新），
    // 导致新加的源根本不在状态里 —— 把它们当「未检测」放过，而不是误杀。
    if (health && health.ok && !only) {
      const st = health.sources[name]
      if (st === '异常' || st === '失效') {
        skipped.push({ name, reason: st })
        continue
      }
      if (!st) untested.push(name)
    }
    const file = path.join(SRC, name, 'latest.js')
    if (!fs.existsSync(file)) continue
    // 统一行尾，否则 Windows 本地打包和 Linux CI 打包出来的字节不一致
    children.push({ n: name, c: fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') })
  }
  return { children, skipped, untested }
}

const header = (children, build) => `/*!
 * @name 洛雪聚合音源（多源级联版）
 * @description ${children.length} 个音源并发级联的聚合源
 * @version 1.0.0
 * @author lx-aggregate
 * @homepage https://github.com/YOUR_NAME/lx-aggregate
 */
/* 构建锚点: upstream=${build.upstream} health=${build.health} sources=${children.length} */
`
// 洛雪音源页面的 CSP 是 default-src 'none'，脚本里跑 eval / new Function 会被拦掉，
// 聚合脚本本身就会静默失效。所以子源一律以「静态函数 + 形参注入 lx」内联，
// 构建期把源码里的 globalThis.lx / globalThis['lx'] / globalThis['\x6c\x78'] 改写成形参。
const LX_PARAM = '__lx_agg'
const LX_REF = /globalThis\s*\.\s*lx(?![\w$])|globalThis\s*\[\s*(['"])(?:lx|\\x6[cC]\\x78|\\u006[cC]\\u007[8])\1\s*\]/g

const inlineChild = (child) => {
  const code = child.c.replace(LX_REF, LX_PARAM)
  // 漏网就意味着这个源会去摸真正的 window.lx，把洛雪的 request handler 覆盖掉
  if (code.match(LX_REF)) throw new Error(child.n + ' 里还有没改写掉的 lx 引用')
  return `  {\n    n: ${JSON.stringify(child.n)},\n    c: function (${LX_PARAM}) {\n${code}\n    }\n  }`
}

const main = async () => {
  ensureSource()

  const health = flag('all') ? null : fetchHealth()
  const { children, skipped, untested } = collect(health)
  if (!children.length) throw new Error('没有找到任何音源，检查 sources/lx-music-source')

  const body = fs.readFileSync(path.join(ROOT, 'engine.js'), 'utf8')
    .replaceAll('__CHILDREN__', () => '[\n' + children.map(inlineChild).join(',\n') + '\n]')
    .replaceAll('__PLATFORMS__', () => JSON.stringify(PLATFORMS))

  // 构建锚点：上游 commit 和健康状态时间决定了这次打进去哪些音源。
  // 两台机器数字不一样时，先比这三行（upstream / health / 音源数），别怀疑代码。
  const build = {
    upstream: upstreamInfo(),
    health: flag('all') ? '已跳过(--all)' : (health && health.ok ? health.updatedAt : '未拉取(不做过滤)'),
  }

  fs.mkdirSync(path.dirname(DIST), { recursive: true })
  fs.writeFileSync(DIST, header(children, build) + body, 'utf8')

  const kb = (fs.statSync(DIST).size / 1024).toFixed(0)
  console.log(`打包完成: ${path.relative(ROOT, DIST)}  ${kb} KB  (${children.length} 个音源)`)
  console.log(`  上游: ${build.upstream}`)
  console.log(`  健康状态: ${build.health}`)
  if (!health || !health.ok) console.log('  注意: 健康过滤没生效，本次把上游所有音源都打进去了，音源数会比干净副本多')
  for (const c of children) console.log(`  + ${c.n}  ${(c.c.length / 1024).toFixed(0)} KB`)
  if (skipped.length) {
    console.log(`健康过滤剔除 ${skipped.length} 个（上游状态 ${health.updatedAt}）:`)
    for (const s of skipped) console.log(`  - ${s.name}  ${s.reason}`)
  }
  if (untested.length) console.log('未检测但已纳入（不在上游状态里）: ' + untested.join(', '))
}

main().catch((e) => {
  console.error('FAIL', e.message || e)
  process.exit(1)
})
