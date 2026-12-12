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
          // 与真实 lx 一致：raw 是字节串（latin1），不是按 UTF-8 解码过的文本。
          // 引擎的 Range 探测要靠它还原 mp3/flac 的帧头，这里退回 utf8 就没法测了。
          cb(null, { statusCode: res.statusCode, statusMessage: res.statusMessage, headers: res.headers, bytes: raw.length, raw: raw.toString('latin1'), body: parsed }, parsed)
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

// 生成一段真正合法的 MPEG1 Layer III CBR 音频（帧头/帧长都对，内容是静音）。
// 试听判定的全部依据都是「从音频本身量出来的时长」，桩数据必须是能算出时长的真音频，
// 拿一串零字节糊弄就变成了在测解析器对垃圾的容错，测不出真问题。
const makeMp3 = (seconds, opts = {}) => {
  const kbps = opts.kbps || 320
  const brIndex = { 32: 1, 40: 2, 48: 3, 56: 4, 64: 5, 80: 6, 96: 7, 112: 8, 128: 9, 160: 10, 192: 11, 224: 12, 256: 13, 320: 14 }[kbps]
  if (!brIndex) throw new Error('不支持的测试码率: ' + kbps)
  const sampleRate = 44100
  const spf = 1152
  const frameLen = Math.floor(144000 * kbps / sampleRate) // padding=0，帧长整数
  const frames = Math.round(seconds * sampleRate / spf)
  const frame = Buffer.alloc(frameLen, 0)
  frame[0] = 0xff
  frame[1] = 0xfb // MPEG1 / Layer III / 无 CRC
  frame[2] = (brIndex << 4) | 0x00 // 码率索引 + 44.1k + padding 0
  frame[3] = 0x00 // 立体声
  const parts = []
  let tag = Buffer.alloc(0)
  if (opts.tlen) {
    // ID3v2.3 + TLEN：很多源返回的文件就带这个。注意 TLEN 是元数据，测试允许它说谎。
    const tlenSec = typeof opts.tlen === 'number' ? opts.tlen : seconds
    const payload = Buffer.concat([Buffer.from([0]), Buffer.from(String(Math.round(tlenSec * 1000))), Buffer.from([0])])
    const frameBody = Buffer.concat([Buffer.from('TLEN'), Buffer.from([0, 0, 0, payload.length, 0, 0]), payload])
    const size = frameBody.length
    tag = Buffer.concat([
      Buffer.from('ID3'), Buffer.from([3, 0, 0]),
      Buffer.from([(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]),
      frameBody,
    ])
    parts.push(tag)
  }
  for (let i = 0; i < frames; i++) parts.push(frame)
  const buf = Buffer.concat(parts)
  buf.__seconds = frames * spf / sampleRate
  return buf
}

// 生成一段结构合法的 Ogg Vorbis（页头/granule/采样率都对，CRC 不校验）。
// 真实环境里 tx 的部分后端就是给 audio/x-ogg，走的就是这条解析路径。
const makeOgg = (seconds, sampleRate = 44100) => {
  const idPacket = Buffer.concat([
    Buffer.from([0x01]), Buffer.from('vorbis', 'latin1'),
    Buffer.from([0, 0, 0, 0]), // version
    Buffer.from([2]), // channels
    Buffer.from([0, 0, 0, 0]), // sampleRate 占位，下面写
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), // bitrates + blocksize + framing 占位
  ])
  idPacket.writeUInt32LE(sampleRate, 12)
  idPacket[idPacket.length - 1] = 0x01 // framing bit
  const pages = []
  const pageCount = 200
  const totalSamples = Math.round(seconds * sampleRate)
  const perPage = Math.round(totalSamples / pageCount)
  const body = Buffer.alloc(1024, 0)
  body.write('vorbis', 0, 'latin1')
  for (let p = 0; p < pageCount; p++) {
    const payload = p === 0 ? idPacket : body
    const header = Buffer.alloc(28)
    header.write('OggS', 0, 'latin1')
    header[4] = 0
    header[5] = 0
    // granule 是 64 位小端
    header.writeUInt32LE((perPage * (p + 1)) % 0x100000000, 6)
    header.writeUInt32LE(Math.floor((perPage * (p + 1)) / 0x100000000), 10)
    header.writeUInt32LE(0x1234, 14)
    header.writeUInt32LE(p, 18)
    header.writeUInt32LE(0, 22)
    header[26] = 1
    header[27] = Math.min(255, payload.length)
    pages.push(header, payload)
  }
  const buf = Buffer.concat(pages)
  buf.__seconds = seconds
  return buf
}

// 生成结构合法的 m4a：ftyp + moov(mvhd + trak(mdia(mdhd/hdlr/minf(stbl(stsd/stts/stsz))))) + mdat。
// 采样表（stts）写的是真实样本数，mvhd 的时长可以用 opts.mvhdSeconds 单独伪造 ——
// 复验里「60 秒文件把 mvhd 改成 270」和「270 秒文件把 mvhd 改成 60」就是这么造出来的。
// faststart 时 moov 在前（前 256KB 就量得出），非 faststart 时 moov 在文件末尾。
const makeMp4 = (seconds, opts = {}) => {
  const box = (type, payload) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + payload.length, 0)
    head.write(type, 4, 'latin1')
    return Buffer.concat([head, payload])
  }
  const sampleRate = 44100
  const spf = 1024
  const samples = Math.round(seconds * sampleRate / spf)
  const realSec = samples * spf / sampleRate
  const audioBytes = Math.round(seconds * (opts.kbps || 320) * 1000 / 8)
  const sampleSize = Math.floor(audioBytes / samples)
  const mdatBytes = sampleSize * samples
  const mvhdSec = typeof opts.mvhdSeconds === 'number' ? opts.mvhdSeconds : realSec

  const mvhdBody = Buffer.alloc(100)
  mvhdBody.writeUInt32BE(0, 0) // version 0 + flags
  mvhdBody.writeUInt32BE(1000, 12) // movie timescale
  mvhdBody.writeUInt32BE(Math.round(mvhdSec * 1000), 16) // 头部时长（可伪造）
  const mvhd = box('mvhd', mvhdBody)

  // mdhd 用哪个版本：#v1 的 creation/modification 各 8 字节，偏移和 v0 完全不同，
  // 测试里让高 32 位非 0，套错偏移就会读到时间戳
  let mdhdBody
  if (opts.mdhdV1) {
    mdhdBody = Buffer.alloc(32)
    mdhdBody.writeUInt32BE(0x01000000, 0) // version 1（版本号在高 8 位）
    mdhdBody.writeUInt32BE(0x12345678, 4) // creation 高 32 位
    mdhdBody.writeUInt32BE(0x9abcdef0, 8)
    mdhdBody.writeUInt32BE(0x0000000a, 12) // modification 高 32 位：也是非 0，套 v0 偏移会读成 timescale
    mdhdBody.writeUInt32BE(0, 16)
    mdhdBody.writeUInt32BE(sampleRate, 20) // media timescale
    const dur = Math.round(realSec * sampleRate)
    mdhdBody.writeUInt32BE(0, 24) // duration 高 32 位
    mdhdBody.writeUInt32BE(dur, 28)
  } else {
    mdhdBody = Buffer.alloc(24)
    mdhdBody.writeUInt32BE(0, 0)
    mdhdBody.writeUInt32BE(sampleRate, 12) // media timescale
    mdhdBody.writeUInt32BE(Math.round(realSec * sampleRate), 16) // 采样表推得出来，这个不伪造
  }
  const mdhd = box('mdhd', mdhdBody)

  const hdlrBody = Buffer.alloc(24)
  hdlrBody.write('soun', 8, 'latin1')
  const hdlr = box('hdlr', hdlrBody)

  const sttsEntries = Math.max(1, opts.sttsEntries || 1)
  const written = opts.sttsCut ? Math.min(50, sttsEntries) : sttsEntries
  const sttsBody = Buffer.alloc(8 + written * 8)
  sttsBody.writeUInt32BE(sttsEntries, 4) // entry_count（sttsCut 时比实际写下的多）
  const perEntry = Math.floor(samples / sttsEntries)
  for (let i = 0; i < written; i++) {
    const last = i === sttsEntries - 1
    const n = last ? samples - perEntry * (sttsEntries - 1) : perEntry
    sttsBody.writeUInt32BE(n, 8 + i * 8)
    sttsBody.writeUInt32BE(spf, 12 + i * 8)
  }
  const stts = box('stts', sttsBody)

  const stszBody = Buffer.alloc(12)
  stszBody.writeUInt32BE(sampleSize, 4) // 统一样本大小
  stszBody.writeUInt32BE(samples, 8)
  const stsz = box('stsz', stszBody)

  const stbl = box('stbl', Buffer.concat([box('stsd', Buffer.alloc(8)), stts, stsz]))
  const trak = box('trak', Buffer.concat([box('tkhd', Buffer.alloc(84)), box('mdia', Buffer.concat([mdhd, hdlr, box('minf', stbl)]))]))
  const moov = box('moov', Buffer.concat([mvhd, trak]))

  // mdat 里铺一段「看起来像 128k mp3 帧」的字节：真实 AAC 高熵数据同样会撞出帧同步。
  // 旧逻辑找不到 mvhd 就退回 mp3 帧扫描，会把 60 秒的这首量成 150 秒然后直接采纳。
  let tile = Buffer.alloc(417 * 16, 0)
  for (let i = 0; i < tile.length; i += 417) { tile[i] = 0xff; tile[i + 1] = 0xfb; tile[i + 2] = 0x90; tile[i + 3] = 0x00 }
  let fill = tile
  while (fill.length < mdatBytes) fill = Buffer.concat([fill, fill])
  const mdat = box('mdat', fill.subarray(0, mdatBytes))

  const ftyp = box('ftyp', Buffer.from('M4A isomM4A ', 'latin1'))
  const order = opts.faststart ? [ftyp, moov, mdat] : [ftyp, mdat, moov]
  const buf = Buffer.concat(order)
  buf.__seconds = realSec
  return buf
}

// 生成 fMP4（分片 m4a）：moov 只有模板（mvhd 时长 0、mvex/trex），真实时长在分片时间线里。
// 每片 = moof(mfhd + traf(tfhd/tfdt/trun)) + mdat；opts.sidx 额外写一个分片索引。
const makeFmp4 = (seconds, opts = {}) => {
  const box = (type, payload) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + payload.length, 0)
    head.write(type, 4, 'latin1')
    return Buffer.concat([head, payload])
  }
  const sampleRate = 44100
  const spf = 1024
  const fragSec = opts.fragSec || 2
  const frags = opts.singleMoof ? 1 : Math.max(1, Math.round(seconds / fragSec))
  const samplesPerFrag = opts.singleMoof ? Math.round(seconds * sampleRate / spf) : Math.round(fragSec * sampleRate / spf)
  const mdatPerFrag = opts.singleMoof
    ? Math.round(seconds * (opts.kbps || 320) * 1000 / 8)
    : Math.round(fragSec * (opts.kbps || 320) * 1000 / 8)

  const mvhdBody = Buffer.alloc(100)
  mvhdBody.writeUInt32BE(1000, 12)
  mvhdBody.writeUInt32BE(0, 16) // 分片文件的 mvhd 时长就是 0
  const mdhdBody = Buffer.alloc(24)
  mdhdBody.writeUInt32BE(sampleRate, 12)
  const hdlrBody = Buffer.alloc(24)
  hdlrBody.write('soun', 8, 'latin1')
  const stbl = box('stbl', box('stsd', Buffer.alloc(8)))
  const trak = box('trak', Buffer.concat([box('tkhd', Buffer.alloc(84)), box('mdia', Buffer.concat([box('mdhd', mdhdBody), box('hdlr', hdlrBody), box('minf', stbl)]))]))
  const trexBody = Buffer.alloc(24)
  trexBody.writeUInt32BE(1, 4) // track_ID
  trexBody.writeUInt32BE(1, 8) // default_sample_description_index
  trexBody.writeUInt32BE(spf, 12) // default_sample_duration
  const moov = box('moov', Buffer.concat([box('mvhd', mvhdBody), trak, box('mvex', box('trex', trexBody))]))

  const ftyp = box('ftyp', Buffer.from('iso5iso5', 'latin1'))
  const parts = [ftyp]
  if (!opts.singleMoof && opts.sidx !== false) {
    const entries = []
    for (let i = 0; i < frags; i++) {
      const e = Buffer.alloc(12)
      e.writeUInt32BE(mdatPerFrag + 8, 0) // reference_type=0 + reference_size
      e.writeUInt32BE(samplesPerFrag * spf, 4) // subsegment_duration（媒体时间基）
      e.writeUInt32BE(0x90000000, 8) // starts_with_SAP
      entries.push(e)
    }
    const s = Buffer.alloc(24)
    s.writeUInt32BE(0, 0) // version 0 + flags
    s.writeUInt32BE(1, 4) // reference_ID
    s.writeUInt32BE(sampleRate, 8) // timescale
    s.writeUInt32BE(0, 12) // earliest_presentation_time
    s.writeUInt32BE(0, 16) // first_offset
    s.writeUInt16BE(frags, 22) // reference_count（20 是 reserved）
    parts.push(box('sidx', Buffer.concat([s].concat(entries))))
  }
  parts.push(moov)

  for (let i = 0; i < frags; i++) {
    const mfhdBody = Buffer.alloc(8)
    mfhdBody.writeUInt32BE(i + 1, 4) // sequence_number
    const tfhdBody = Buffer.alloc(opts.singleMoof ? 12 : 8)
    // default-base-is-moof；单 moof 的样本不带逐样本时长，改由 tfhd 的 default_sample_duration 给
    tfhdBody.writeUInt32BE(opts.singleMoof ? 0x020008 : 0x020000, 0)
    tfhdBody.writeUInt32BE(1, 4) // track_ID
    if (opts.singleMoof) tfhdBody.writeUInt32BE(spf, 8) // default_sample_duration
    const tfdtBody = Buffer.alloc(8)
    tfdtBody.writeUInt32BE(samplesPerFrag * spf * i, 4) // baseMediaDecodeTime
    const trunHead = Buffer.alloc(12)
    trunHead.writeUInt32BE(opts.singleMoof ? 0x000001 : 0x000101, 0) // data-offset（+ 逐样本时长）
    trunHead.writeUInt32BE(samplesPerFrag, 4) // sample_count
    const dur = Buffer.alloc(opts.singleMoof ? 0 : 4 * samplesPerFrag)
    for (let j = 0; j < dur.length / 4; j++) dur.writeUInt32BE(spf, j * 4)
    const trun = box('trun', Buffer.concat([trunHead, dur]))
    const traf = box('traf', Buffer.concat([box('tfhd', tfhdBody), box('tfdt', tfdtBody), trun]))
    const moof = box('moof', Buffer.concat([box('mfhd', mfhdBody), traf]))
    // 头部窗口里只有一个 moof 时，data_offset 也不影响解析（我们只读 tfdt/trun）
    parts.push(moof, box('mdat', Buffer.alloc(mdatPerFrag, 0)))
  }

  const buf = Buffer.concat(parts)
  buf.__seconds = frags * samplesPerFrag * spf / sampleRate
  return buf
}

// 本地探活端点：
//   /clip60    合法完整的 60 秒 320k 文件（带 Content-Length）—— 试听片段的真实形态
//   /clip60low 合法完整的 60 秒 32k 文件，chunked 无 Content-Length（240KB，一个窗口装得下）
//   /full      正片 270 秒 320k
//   /fulltlen  live chunked 无 Content-Length，但带 ID3 TLEN 标签
//   /tlenlie   60 秒 320k，ID3 TLEN 却写 270 秒（元数据说谎）
//   /m4a60     非 faststart 的 60 秒 m4a（moov 在文件末尾）
//   /m4a270    非 faststart 的 270 秒 m4a，要取尾部才量得出
//   /m4afast   faststart 的 270 秒 m4a（moov 在前，一个窗口就够）
//   /chunkfull 270 秒 320k，chunked 且忽略 Range：返回 200 无长度，但拿到的是整个文件
//   /dead 500，/short 100 字节，/long 5000 字节，/forbidden 403，/nocl chunked，/cfg* 返回 JSON 配置
const startServer = async (extra) => {
  const clip60 = makeMp3(60, { kbps: 320 })
  const clip60low = makeMp3(60, { kbps: 32 })
  const full = makeMp3(270, { kbps: 320 })
  const fullTlen = makeMp3(270, { kbps: 320, tlen: true })
  const tlenLie = makeMp3(60, { kbps: 320, tlen: 270 })
  const ogg60 = makeOgg(60)
  const oggFull = makeOgg(270)
  const m4a60 = makeMp4(60)
  const m4a270 = makeMp4(270)
  const m4aFast = makeMp4(270, { faststart: true })
  // 伪造只改 mvhd：mdat 与 stts 还是原样，引擎必须按采样表推翻头部
  const m4aForgeLong = makeMp4(60, { faststart: true, mvhdSeconds: 270 })
  const m4aForgeShort = makeMp4(270, { faststart: true, mvhdSeconds: 60 })
  const fmp4Full = makeFmp4(270, { kbps: 64 })
  const fmp4Short = makeFmp4(60)
  const fmp4NoSidx = makeFmp4(270, { sidx: false, kbps: 64 })
  // ffmpeg 默认 -movflags frag_keyframe+empty_moov+default_base_moof：整首一个 moof、无 sidx
  const fmp4Single180 = makeFmp4(180, { singleMoof: true, kbps: 128 })
  const fmp4Single300 = makeFmp4(300, { singleMoof: true, kbps: 320 })
  const stts5000 = makeMp4(270, { faststart: true, sttsEntries: 5000 })
  const sttsCut = makeMp4(270, { faststart: true, sttsEntries: 5000, sttsCut: true })
  const m4aV1 = makeMp4(270, { faststart: true, mdhdV1: true })
  const payloads = {
    '/clip60': { buf: clip60, type: 'audio/mpeg', length: true },
    '/clip60low': { buf: clip60low, type: 'audio/mpeg', length: false },
    '/big': { buf: full, type: 'audio/mpeg', length: true },
    '/full': { buf: full, type: 'audio/mpeg', length: true },
    '/fulltlen': { buf: fullTlen, type: 'audio/mpeg', length: false },
    '/tlenlie': { buf: tlenLie, type: 'audio/mpeg', length: true },
    '/m4a60': { buf: m4a60, type: 'audio/mp4', length: true },
    '/m4a270': { buf: m4a270, type: 'audio/mp4', length: true },
    '/m4afast': { buf: m4aFast, type: 'audio/mp4', length: true },
    '/m4aforgelong': { buf: m4aForgeLong, type: 'audio/mp4', length: true },
    '/m4aforgeshort': { buf: m4aForgeShort, type: 'audio/mp4', length: true },
    '/fmp4full': { buf: fmp4Full, type: 'audio/mp4', length: true },
    '/fmp4short': { buf: fmp4Short, type: 'audio/mp4', length: true },
    '/fmp4nosidx': { buf: fmp4NoSidx, type: 'audio/mp4', length: true },
    '/fmp4single180': { buf: fmp4Single180, type: 'audio/mp4', length: true },
    '/fmp4single300': { buf: fmp4Single300, type: 'audio/mp4', length: true },
    '/stts5000': { buf: stts5000, type: 'audio/mp4', length: true },
    '/sttscut': { buf: sttsCut, type: 'audio/mp4', length: true },
    '/m4av1': { buf: m4aV1, type: 'audio/mp4', length: true },
    // chunked 代理的真实形态：既没有 Content-Length，也不按 Range 分段，只能整首吐回来
    '/chunkfull': { buf: full, type: 'audio/mpeg', length: false, range: false },
    '/ogg60': { buf: ogg60, type: 'audio/x-ogg', length: true },
    '/oggfull': { buf: oggFull, type: 'audio/x-ogg', length: true },
    '/nocl': { buf: Buffer.alloc(1200000), type: 'audio/mpeg', length: false },
    '/short': { buf: Buffer.alloc(100), type: 'audio/mpeg', length: true },
    '/long': { buf: Buffer.alloc(5000), type: 'audio/mpeg', length: true },
    '/trial': { buf: Buffer.alloc(1000000), type: 'audio/mpeg', length: true },
    ...(extra || {}),
  }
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
    if (url.indexOf('/forbidden') === 0) {
      res.writeHead(403, { 'Content-Length': '0' })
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
    // 没登记的路径当「正常能播的源」：给一首完整的 270 秒正片。
    // 按前缀匹配（长度优先），这样 /clip60low 不会被 /clip60 抢走，/short.mp3 也能命中 /short
    const keys = Object.keys(payloads).sort((a, b) => b.length - a.length)
    const hitKey = keys.find((k) => url.indexOf(k) === 0)
    const hit = hitKey ? payloads[hitKey] : { buf: full, type: 'audio/mpeg', length: true }
    // 支持 Range：引擎只取前 256KB，测试里也别把 10MB 全传一遍。
    // bytes=N- 也要支持：非 faststart 的 m4a 要按 moov 偏移取尾部。
    // range:false 的端点故意忽略 Range（chunked 代理的真实行为）。
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (m && hit.range !== false) {
      // bodyFrom：故意无视请求起点，从中段回一段（Content-Range 如实写起点），
      // 用来验证引擎会不会因为「body 不是从头开始的」而判死
      const start = typeof hit.bodyFrom === 'number' ? hit.bodyFrom : Number(m[1])
      const want = Number(m[1]) === 0 && typeof hit.bodyFrom !== 'number' ? 0 : start
      const end = m[2] && typeof hit.bodyFrom !== 'number' ? Math.min(Number(m[2]), hit.buf.length - 1) : hit.buf.length - 1
      const part = hit.buf.slice(start, end + 1)
      const headers = { 'Content-Type': hit.type, 'Content-Length': String(part.length) }
      if (!hit.noRangeTotal) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + (hit.buf.length + (hit.lieTotal || 0))
      res.writeHead(206, headers)
      res.end(req.method === 'HEAD' ? undefined : part)
      return
    }
    const headers = { 'Content-Type': hit.type, 'Accept-Ranges': 'bytes' }
    if (hit.length) headers['Content-Length'] = String(hit.buf.length)
    res.writeHead(200, headers)
    res.end(req.method === 'HEAD' ? undefined : hit.buf)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    base: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise((r) => server.close(r)),
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const boxSeq = (buf) => {
  const out = []
  let p = 0
  while (p + 8 <= buf.length) {
    let size = buf.readUInt32BE(p)
    let head = 8
    if (size === 1) { size = buf.readUInt32BE(p + 8) * 4294967296 + buf.readUInt32BE(p + 12); head = 16 }
    else if (size === 0) size = buf.length - p
    out.push(buf.toString('latin1', p + 4, p + 8) + '@' + p)
    if (!(size >= head)) break
    p += size
  }
  return out
}

module.exports = { ROOT, makeLx, loadEngine, stub, music, startServer, sleep, makeMp3, makeOgg, makeMp4, makeFmp4, boxSeq }



