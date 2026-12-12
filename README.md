# lx-aggregate

把 [pdone/lx-music-source](https://github.com/pdone/lx-music-source) 里那堆音源脚本合成一个，导入洛雪一次就够。

洛雪的源脚本之间不能互相 require，所以只能构建期打包：把每个源的 `latest.js` 原样内联进产物，运行时给它们各自一个假的 `globalThis` 独立执行，再把活下来的请求处理器收进同一个池子。产物 `dist/lx-aggregate.js` 大约 1.4 MB，眼下装了 14 个源。

## 用

洛雪 → 设置 → 音源 → 自定义源 → 在线导入，粘这个：

```
https://raw.githubusercontent.com/ZiChuanLan/lx-aggregate/build/lx-aggregate.js
```

GitHub 打不开就加个加速前缀：

```
https://gh-proxy.org/raw.githubusercontent.com/ZiChuanLan/lx-aggregate/build/lx-aggregate.js
```

也可以下载下来走「导入本地文件」。导入后音源列表只多一项「洛雪聚合音源」，但 kw / kg / tx / wy / mg 五个平台都能用。

## 请求是怎么走的

单个源的问题是它只有一个后端，挂了就是挂了。这里一个平台同时挂多个源上去跑：

同平台开 12 个并发窗口，谁先拿到**能验证时长**的地址就用谁，其余直接丢掉（不等它们，不影响播放）。某个源报错或超时就顺延下一个，直到队列跑完。拿到地址后先按 `Range` 取前 256KB，从音频本身量出真实时长；连不上、5xx、超时的死链不采纳，接着试下一个。

几个防呆的地方：

- 地址里带 `id=undefined` 这类没解析出来的占位符，当失败处理，免得播放器拿着烂链接转圈。真地址全废了还是会兜底返回一个，总比没有强。
- 声明支持当前音质的源排前面。
- 同一个源在同一个平台连续失败 2 次，进 5 分钟冷却，排到队尾。上游大面积挂掉的时候，靠这个不用每次都等满超时。
- 排序和禁用可以由配置服务下发，改完不用重新导入脚本。
- 试听判定在最前面：`musicInfo` 里带 `freeTrialInfo` / `fee&payed` / `pay_play` / `pay_type` 的，官方 `interval` 和实测时长一比对就知道是不是片段；判断依据写进 `__lx_agg__.last.decisions`，每条都带一句理由。
- 算不出时长一律当失败。没有任何「拿不到长度就放行」的分支，只有显式把 `verify` 关掉才会不验证。

## 配置服务

`web/` 是个零依赖的小服务，拖排序、勾禁用、实时生成链接。

两种链接：

- 固定链接 `https://<你的域名>/lx-aggregate.js`，脚本启动时自己去拉 `/config.json`，改完重载音源就生效，不用重新导入。
- 参数链接 `https://<你的域名>/lx-aggregate.js?order=fish,qdy&disable=sixyin&minSeconds=120`，配置写死在地址里，适合发给别人。

拉不到配置就用脚本内置的值，配置服务挂了不会把音源一起拖死。

```bash
node web/server.js                                      # http://127.0.0.1:8790
PORT=8790 PUBLIC_URL=https://lx.example.com ADMIN_TOKEN=xxx node web/server.js
```

| 环境变量 | 作用 |
| --- | --- |
| `PORT` / `HOST` | 监听地址，默认 `127.0.0.1:8790`，一般交给 Caddy / Nginx 反代 |
| `PUBLIC_URL` | 对外地址，用来拼链接、注入 `remoteConfig`。留空就不启用远端配置 |
| `ADMIN_TOKEN` | 设了之后保存配置要带 `x-token` 头，配置页会多一个令牌输入框 |
| `UPSTREAM` | 产物地址，逗号分隔多个，前一个失败自动下一个，也可以写仓库内相对路径 |

配置存在 `web/config.json`，抓下来的产物和健康状态缓存在 `web/cache/`，两个都不入库。

要常驻就扔个 systemd unit，`web/deploy/lx-aggregate-config.service` 是现成的模板：

```bash
install -d /opt/lx-aggregate-config
cp web/server.js web/index.html /opt/lx-aggregate-config/
cp web/deploy/lx-aggregate-config.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now lx-aggregate-config
```

反代（Caddy）：

```
lx.example.com {
    tls /data/rn-certs/lx.example.com/fullchain.pem /data/rn-certs/lx.example.com/privkey.pem
    reverse_proxy 172.17.0.1:8790
}
```

服务默认绑 `127.0.0.1`，容器里的 Caddy 连不上，要么把 `HOST` 改成 `0.0.0.0`，要么反代到 `172.17.0.1`。

## 可调参数

产物开头的 `CONFIG` 就是全部旋钮，拿文本编辑器改完重新导入即可。

```js
var CONFIG = {
  concurrency: 12,      // 同平台并发窗口数；上游限流严重就调小
  timeout: 5000,        // 单个子源超时 ms（洛雪自身是 20s）
  verify: true,         // 直链校验。关掉省 0.2~1s，但没有任何时长判定（见下方警告）
  verifyTimeout: 6000,  // 单个候选校验上限 ms：要 Range 取 256KB 再解析，比纯 HEAD 宽一点
  failCooldown: 300000, // 熔断冷却 5 分钟
  initWait: 3000,       // 等子源 init 的上限，到点带着已就绪的源先跑
  disable: [],          // 例如 ['fish', 'sixyin']
  order: [],            // 例如 ['xinglan', 'qdy']，靠前的先试
  remoteConfig: '',     // 配置服务构建产物时注入；留空只用内置值
  configTimeout: 1200,  // 拉远端配置的上限，超时就用上面的值
  minBytes: 0,          // 直链小于这么多字节就当提示音丢掉，0 关闭
  minSeconds: 90,       // 实测时长小于这么多秒就当试听片段丢掉；设到 60 以下会放行试听，0 关闭
}
```

`minSeconds` 比的是**实测时长**：拿到地址后按 `Range` 取前 256KB，按字节特征认出容器（mp3 帧头 / FLAC STREAMINFO / mp4 mvhd / ogg granule），再乘上整首字节数得出总时长。几处边界都按实测结果收口：ID3 `TLEN` 只是元数据（主播版、转码工具、源站都会写错），必须和帧数交叉校验，对不上以帧数为准；非 faststart 的 m4a 把 `moov` 放在文件末尾，会按 atom 头算出偏移再取一段尾部读 `mvhd`，绝不退回 mp3 帧扫描；服务端忽略 `Range` 直接回 200（chunked 代理常见）时拿到的是整首，按全部帧算。默认 90 秒不是随便定的：试听片段一般 30~60 秒，正片基本都过 120 秒，切在中间最省事。

以前是按「`Content-Length` ÷ 假设码率」估时长，实测下来两头都会错，所以换掉了：同一个地址 `Content-Type` 可能是 `audio/mpeg` 而字节其实是 FLAC；要 128k 的源经常给 320k，要 320k 的源可能塞给你 FLAC。字节数除以猜出来的码率，既会放过比假设码率更高的短片段（60 秒 320k 文件 2.4MB，比 128k 请求的 1.44MB 阈值还大），也会把低音质的正片误杀。

算不出时长的（二进制被上游洗过、容器不认识、跳转目标打不开）一律判失败换源，没有任何「拿不到就放过」的兜底；唯一例外是显式把 `verify` 关掉。

### 关掉判据之前先看清楚

这三个旋钮直接决定「要不要拒绝试听片段」，改动前先读一遍：

- **`verify: false`**：探活和时长判定一起跳过，**没有任何时长判定**。60 秒试听、24 秒错误提示音、已经失效的死链都会原样交给播放器，日志里只留一条 `verify-disabled`。只适合临时排查。
- **`minSeconds` 调到 60 以下**：60 秒试听片段重新变成合格结果，而试听长度普遍就在 30~60 秒。设成 0 等于彻底关掉时长判据。
- **`minBytes` 设成 0**：关掉「提示音 / 几百字节 JSON 冒充音频」的长度过滤。

更要紧的是：这三项都能被**远端配置**改。构建时注入的 `remoteConfig` 指向的 `/config.json` 可以下发 `verify` / `minSeconds` / `minBytes`，参数链接（`?minSeconds=30`）也是同一类入口。也就是说判据本身暴露在一个可被篡改的配置面上 —— 配置服务走 HTTPS、写入侧用 `ADMIN_TOKEN` 拦住，别把配置页裸露在公网；换了配置源之后，先在 `__lx_agg__.last` 里确认判定理由还在。

### mp4 的时长是怎么量的（以及量不出来的时候）

mp4 家族不猜尾巴，沿盒子链表走：从 offset 0 起按每个盒子的 `size` 逐个跳过；要读后面的盒子时，
从「上一个已知盒子的 end」发起 Range，并要求响应 `Content-Range` 的起点**正好等于**请求起点
（服务器从中段回 body 一律不采信）。`mdat` 只读 8/16 字节的盒子头、内容整段跳过，所以塞在
mdat 里的伪 moof 永远不会被当成时长依据。

一次探测最多 **8 次 Range**（含第一次 256KB 头窗口），后续每次最多续读 512KB，也就是最多覆盖
约 4MB：够走完 ffmpeg 默认的单 moof 文件（2–3 次），也够走完 36/60/100 个分片的 180s 样片
（约 1.9MB，4 次）。超限就判 `duration-unverifiable`。

- **多分片文件超过约 4MB 会判 `duration-unverifiable`**：这是 8 次上限的直接代价，只误杀不假放行；
  要放宽就调 `MP4_MAX_RANGE` / `MP4_HOP`。
- `sidx` 是整份分片索引，读到就直接用（不再走完后面的盒子）；reference 超过 8192 条不再累加。
- `mvhd` 与 `stts` 同时伪造仍可骗过（只挡单表伪造；平台转码不会产出双表都错的文件）。
- mp3 / flac / ogg 不走盒子链，仍是「窗口 + 整首字节折算」；算不出时长照旧 `duration-unverifiable`。

## 构建

```bash
npm run build              # 只打包上游判为「可用」的源（默认）
npm run update             # 先 git pull 再打包
node build.js --all        # 不做健康过滤，全打
node build.js --only fish,xinglan,qdy
node build.js --exclude sixyin,fish
```

`sources/lx-music-source` 不在的话 `build.js` 会自己 clone。拉取失败只告警，用本地副本接着跑。

### 同一 commit 的产物为什么可能不一样

产物内容不只取决于本仓库的 commit，还取决于两个外部输入：上游仓库的 HEAD，以及 `health-status` 分支当天的状态。所以「12 个音源 / 1144 KB」和「19 个音源 / 1497 KB」这种差异，先看下面三行锚点，别先怀疑代码：

```
打包完成: dist/lx-aggregate.js  1144 KB  (12 个音源)
  上游: 2792bff9 chore: 更新 xinghai 到 v3.2.23
  健康状态: 2026-12-12 01:10
```

同样三行也会写进产物头部（`/* 构建锚点: ... */`），拿到别人的 dist 可以直接对。要完全跳过健康过滤就用 `--all`（日志里会写「已跳过」）；要固定上游输入，就先 `npm run update` 再用日志里的 upstream 短 sha 记录。

`sources/lx-music-source` 必须是**有效的 git 仓库**。`.git` 是空目录、或者 clone 到一半断掉时，git 会往上层找到本仓库自己，`build.js` 以前只看 `.git` 存不存在，于是把它当成「已 clone」：既不会重新拉，健康状态也拉不到，产物里塞的是本机残留的旧音源（实测多出 `ikun`、`sixyin` 两个上游已经下线的源，外加 5 个本该被健康过滤剔掉的源）。现在构建会直接失败并提示删掉目录重跑，不再默默打出对不上的数字。

## 健康过滤

上游的 `probe.py` 每天北京时间 01:00 探一轮，把每个源的健康度写进 `health-status` 分支的 `health-state.json`，取值是 `可用 / 异常 / 失效 / 无法探测`。

打包时 `build.js` 用 git 去拉这个文件（复用已经 clone 的仓库，绕开 Node 的代理和证书配置），然后：

`异常` 和 `失效` 的直接不进产物。状态文件里查不到的源一律保留——上游探测脚本并不总能覆盖到新加的源，状态也可能滞后几天，按坏源处理会误杀。连状态文件都拉不到就完全不过滤，只告警，不然上游探测挂了这边也跟着打不出包。

构建日志会把「剔除」和「未检测但已纳入」分开列出来，打包时到底丢了些什么是看得见的。

## 自动化

`.github/workflows/build.yml` 每天北京时间 02:30 跑一轮（排在 01:00 的健康探测后面）：拉上游 → 过滤打包 → 单元测试 → 发布。也可以在 Actions 页面手动点。

产物只发到 `build` 分支，而且每次都是 `git init` 出来的一条全新提交，force push 覆盖：

```
main   ── 只有源码（engine.js / build.js / test / workflow）
build  ── 只有 lx-aggregate.js，永远一条提交
```

这样每日构建不会在 main 里堆 1.4 MB 的产物，仓库体积不随时间涨，而在线导入链接（指向 `build` 分支）一直有效。

## 测试

```bash
npm test          # 离线单元测试，桩子源 + 本地 127.0.0.1 探活端点，CI 拿它当门禁
npm run test:live # 真打上游 API，上游不稳时会失败
```

离线那套覆盖了：失败级联、非 http 地址拒绝、单源超时、音质排序、死链探活拦截、疑似地址跳过与兜底、不支持的 action / source 拒绝、熔断后仍可用、远端配置生效与失败回退、提示音长度过滤。

## 已知问题

产物里装几个源取决于上游当天的健康状态，会浮动，上游修好了下一轮构建自动加回来，不用手动改。

`qs`（汽水）、`xm`、`bili`、`ytb`、`git`、`local` 这些平台会被丢掉——洛雪客户端硬编码只认 `kw/kg/tx/wy/mg/local`，聚合了也没用。

`sixyin` 启动时要联网校验，离线或校验失败时它自己就不注册了。

有的源不放歌，返回一段「请支持正版」提示音。`minSeconds` 默认 90 秒能拦掉大部分，代价是极短的曲子会被误判。真嫌烦就直接在配置页把那个源禁掉，比调阈值省事。

上游普遍拉胯时首次请求可能要几秒，得把候选跑完才有结果。后续请求靠熔断绕开刚失败的源，会快不少。

校验发的是带 `Range` 的 GET（只要前 256KB），不是 HEAD：HEAD 在不少 CDN 上被拒绝或者不给长度，而时长必须从字节里读。同样因为要读字节，`Content-Type` 一概不信——实测过 `audio/mpeg` 里装 FLAC、`audio/x-ogg` 里装 FLAC 的情况。

引擎是在本地 Node 桩里验证的，Electron 渲染进程里没实测过。

## 许可

打包的是别人写的音源脚本，版权归各原作者（见 `sources/lx-music-source/README.md`）。这个仓库只提供聚合和调度的引擎。
