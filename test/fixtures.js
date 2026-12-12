'use strict'
// 真实 ffmpeg 样本。
//
// 为什么不用手写最小样本：上一轮手写的「单 moof」样本没有 mfra，测试全绿，
// 但 ffmpeg 默认产出的文件末尾带 67 字节 `mfra`，引擎的「文件末尾就是刚走到的 mdat」
// 判据因此失效，真实文件全被拒。所以这一类样本一律现场用 ffmpeg 生成，
// 生成命令就写在这份文件里，缓存到 test/.fixtures/（已 gitignore）。
//
// 拿不到 ffmpeg 时返回 null，调用方要打印 skip 而不是拿手写样本顶替。
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

// 入库的常驻样本（CI 没有 ffmpeg 时至少这条真实 mfra 判据还在跑）
const COMMITTED = path.join(__dirname, 'fixtures')
// 其余样本现场生成（体积大，不入库）
const DIR = path.join(__dirname, '.fixtures')
const CANDIDATES = [process.env.FFMPEG, 'ffmpeg', 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe'].filter(Boolean)

const sine = (sec) => 'sine=frequency=440:sample_rate=44100:duration=' + sec

// key -> 文件名 + 生成参数（命令原文见 REPORT/提交说明）
const JOBS = [
  {
    key: 'fmp4single180',
    commit: true,
    file: 'fmp4-single-180s-128k.mp4',
    args: ['-f', 'lavfi', '-i', sine(180), '-c:a', 'aac', '-b:a', '128k',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof'],
  },
  {
    key: 'fmp4single60',
    file: 'fmp4-single-60s-128k.mp4',
    args: ['-f', 'lavfi', '-i', sine(60), '-c:a', 'aac', '-b:a', '128k',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof'],
  },
  {
    key: 'fmp4single300',
    file: 'fmp4-single-300s-320k.mp4',
    args: ['-f', 'lavfi', '-i', sine(300), '-c:a', 'aac', '-b:a', '320k',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof'],
  },
  {
    key: 'fmp4dash180',
    file: 'fmp4-dash-180s-128k.mp4',
    args: ['-f', 'lavfi', '-i', sine(180), '-c:a', 'aac', '-b:a', '128k',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof+dash'],
  },
  {
    key: 'mfrag36',
    file: 'fmp4-frag36-180s-128k.mp4',
    args: ['-f', 'lavfi', '-i', sine(180), '-c:a', 'aac', '-b:a', '128k',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '5000000'],
  },
  {
    key: 'mfrag60',
    file: 'fmp4-frag60-180s-128k.mp4',
    args: ['-f', 'lavfi', '-i', sine(180), '-c:a', 'aac', '-b:a', '128k',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '3000000'],
  },
  {
    key: 'mfrag100',
    file: 'fmp4-frag100-180s-128k.mp4',
    args: ['-f', 'lavfi', '-i', sine(180), '-c:a', 'aac', '-b:a', '128k',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1800000'],
  },
  {
    key: 'm4a270',
    file: 'm4a-nonfaststart-270s.m4a',
    args: ['-f', 'lavfi', '-i', sine(270), '-c:a', 'aac', '-b:a', '128k'],
  },
  {
    key: 'm4a60',
    file: 'm4a-faststart-60s.m4a',
    args: ['-f', 'lavfi', '-i', sine(60), '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart'],
  },
]

const findFfmpeg = () => {
  for (const bin of CANDIDATES) {
    try {
      execFileSync(bin, ['-version'], { stdio: 'ignore' })
      return bin
    } catch (e) { /* 试下一个 */ }
  }
  return null
}

// 返回 { key: 绝对路径 } 或 null（没有 ffmpeg）
// 返回 { key: 绝对路径 }，只包含真正拿得到的样本（入库的优先，其余靠 ffmpeg 现场生成）
const ensure = () => {
  const bin = findFfmpeg()
  const out = {}
  for (const job of JOBS) {
    const committedFile = path.join(COMMITTED, job.file)
    if (job.commit && fs.existsSync(committedFile)) { out[job.key] = committedFile; continue }
    if (!bin) continue
    fs.mkdirSync(DIR, { recursive: true })
    const dest = path.join(DIR, job.file)
    if (!fs.existsSync(dest)) {
      execFileSync(bin, ['-y', '-hide_banner', '-loglevel', 'error'].concat(job.args, [dest]), { stdio: 'inherit' })
    }
    out[job.key] = dest
  }
  return out
}

module.exports = { ensure, JOBS, DIR }
