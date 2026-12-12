# 入库的真实样本

`fmp4-single-180s-128k.mp4` 是 ffmpeg 真实产物，入库是因为：这台机器之外（CI）不一定装了
ffmpeg，而这条样本守的正是「真实 ffmpeg 单 moof fMP4 末尾带 67 字节 mfra」的判据 ——
上一轮手写的单 moof 样本没有 mfra，测试全绿但真实文件全被拒。

生成命令（ffmpeg 6.x，洛雪无关，纯 lavfi 正弦）：

```
ffmpeg -y -f lavfi -i sine=frequency=440:sample_rate=44100:duration=180 \
       -c:a aac -b:a 128k \
       -movflags frag_keyframe+empty_moov+default_base_moof \
       fmp4-single-180s-128k.mp4
```

顶层盒序列（`node test/units.js` 里 boxSeq 会打印并断言）：

```
ftyp@0 moov@24 moof@705 mdat@62829 mfra@1941776
```

其余样本（300s/320k、dash、非 faststart m4a 270s、faststart m4a 60s）体积大，不入库，
由 `test/fixtures.js` 在 `npm test` 时用同一条 ffmpeg 命令现场生成到 `test/.fixtures/`。
没有 ffmpeg 时这部分用例打印 skip，但上面这个入库样本仍然参与回归。
