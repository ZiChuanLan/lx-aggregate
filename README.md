# lx-aggregate

把 [pdone/lx-music-source](https://github.com/pdone/lx-music-source) 里的音源按健康状态筛过之后，再聚合成**一个**可导入的洛雪自定义源脚本。

An aggregator that flattens all community LX Music sources into a single importable script.

洛雪音源脚本之间不能互相 require，所以这里是构建期打包：把每个音源的 `latest.js` 内联进产物，运行时塞进各自的「假 globalThis」里独立执行，再把它们的请求处理器收进同一个池子。

产物：`dist/lx-aggregate.js`（约 1.4 MB，14 个音源）。

## 在线导入

洛雪 → 设置 → 音源 → 自定义源 → **在线导入**，粘贴：

```
https://raw.githubusercontent.com/ZiChuanLan/lx-aggregate/build/lx-aggregate.js
```

GitHub 访问受限时用加速前缀：

```
https://gh-proxy.org/raw.githubusercontent.com/ZiChuanLan/lx-aggregate/build/lx-aggregate.js
```

也可以下载该文件后走**导入本地文件**。

导入后音源列表里只多出**一个**「洛雪聚合音源」，覆盖 kw / kg / tx / wy / mg 五个平台。

## 它比单个源强在哪

| 机制 | 行为 |
| --- | --- |
| 并发竞速 | 同一平台同时试最多 8 个源，第一个返回的胜出，其余丢弃（不影响播放） |
| 失败级联 | 某个源报错/超时就自动顺延下一个，直到有结果或队列跑完 |
| 探活 | 拿到直链后先发一次 HEAD，5xx / 连不上 / 超时的死链不采纳，继续试下一个 |
| 假成功拦截 | 地址里带 `id=undefined` 这类没解析出来的占位符，不当成功（真地址全废时仍兜底返回） |
| 音质优先 | 声明支持当前音质的源排在前面 |
| 熔断 | 同一源在同一平台连续失败 2 次，进 5 分钟冷却，排到队尾 |
| 远端配置 | 排序与禁用可以由配置服务下发（`web/`），改完不用重新导入脚本 |

## 音源排序与 Web 配置

`web/` 是一个零依赖的小服务：拖排序、勾选禁用、实时生成导入链接。装配好后有两种链接：

- **固定链接** `https://<你的域名>/lx-aggregate.js` —— 脚本启动时自己拉 `/config.json`，改完排序重启洛雪（或在音源管理里重新加载）就生效，不用重新导入；
- **参数链接** `https://<你的域名>/lx-aggregate.js?order=fish,qdy&disable=sixyin&minBytes=1000000` —— 配置写死在地址里，适合直接分享。

拉不到配置就沿用脚本内置的值：配置服务挂了不会把音源一起拖死。

```bash
node web/server.js                                      # http://127.0.0.1:8790
PORT=8790 PUBLIC_URL=https://lx.example.com ADMIN_TOKEN=xxx node web/server.js
```

| 环境变量 | 作用 |
| --- | --- |
| `PORT` / `HOST` | 监听地址，默认 `127.0.0.1:8790`，交给 Caddy / Nginx 反代 |
| `PUBLIC_URL` | 对外地址，用来拼链接并注入 `remoteConfig`；留空则不启用远端配置 |
| `ADMIN_TOKEN` | 设置后保存配置要带 `x-token` 头，配置页会多一个令牌输入框 |
| `UPSTREAM` | 产物地址，逗号分隔多个（前一个失败自动下一个），也可写仓库内相对路径 |

配置存在 `web/config.json`，抓下来的产物与健康状态缓存在 `web/cache/`，两者都不入库。

常驻的话丢一个 systemd unit 出去（`web/deploy/lx-aggregate-config.service` 是现成的模板）：

```bash
install -d /opt/lx-aggregate-config
cp web/server.js web/index.html /opt/lx-aggregate-config/
cp web/deploy/lx-aggregate-config.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now lx-aggregate-config
```

反代（Caddy 示例）：

```
lx.example.com {
    tls /data/rn-certs/lx.example.com/fullchain.pem /data/rn-certs/lx.example.com/privkey.pem
    reverse_proxy 172.17.0.1:8790
}
```

服务绑 `127.0.0.1` 时容器里的 Caddy 连不上，要么把 `HOST` 改成 `0.0.0.0`，要么反代到 `172.17.0.1`。
## 可调参数

产物里的 `CONFIG` 对象就在引擎开头，用文本编辑器改完重新导入即可：

```js
var CONFIG = {
  concurrency: 12,      // 同平台并发数；上游限流严重就调小
  timeout: 5000,        // 单个子源超时 ms（洛雪自身 20s 超时）
  verify: true,         // 直链探活；关掉能省 0.2~1s，但可能拿到死链
  verifyTimeout: 2500,
  initWait: 3000,       // 等子源初始化的上限
  disable: [],          // 例如 ['fish', 'sixyin']
  order: [],            // 例如 ['xinglan', 'qdy']，靠前的先试
  remoteConfig: '',     // 远端配置地址，web/ 服务构建产物时注入；留空则只用内置值
  configTimeout: 1200,  // 拉远端配置的上限，超时就沿用上面的内置值
  minBytes: 0,          // 直链小于这么多字节就当「提示音 / 试听片段」丢弃，0 关闭
}
```

## 构建

```bash
npm run build              # 只打包上游判为「可用」的音源（默认）
npm run update             # 先 git pull 再打包
node build.js --all        # 不做健康过滤，全部打包
node build.js --only fish,xinglan,qdy
node build.js --exclude sixyin,fish
```

`sources/lx-music-source` 不存在时 `build.js` 会自动 clone；拉取失败只会告警，用本地副本继续。

## 健康过滤

上游的 `probe.py` 每天北京时间 01:00 探测一次，把音源级健康度写到 `health-status` 分支的 `health-state.json`，取值为 `可用 / 异常 / 失效 / 无法探测`。

打包时 `build.js` 用 git 拉这个文件（复用已 clone 的仓库，不走 Node 的代理/证书配置），然后：

- **`异常`、`失效` 的音源直接剔除**，不进入产物；
- **状态文件里查不到的源按「未检测」保留**——上游探测脚本并不总覆盖到新加的源，状态也可能滞后几天，按坏源处理会误杀；
- 拉不到状态文件时不做过滤，只告警，避免上游探测挂了导致这边也打不出包。

构建日志会分别列出「剔除」和「未检测但已纳入」，一眼能看出这次打包的取舍。


## 自动化

`.github/workflows/build.yml` 每天北京时间 02:30 跑一轮：拉上游 → 按健康状态过滤打包 → 单元测试 → 发布。

产物只写到 **`build` 分支**，而且每次都是 `git init` 出来的全新单条提交，force push 覆盖：

```
main   ── 只有源码（engine.js / build.js / test / workflow）
build  ── 只有 lx-aggregate.js，永远一条提交
```

这样每日构建不会在 `main` 里线性堆积 1.4 MB 的产物，仓库体积不随时间膨胀；在线导入链接（指向 `build` 分支）始终稳定可用。

也可以在 Actions 页面手动触发（workflow_dispatch）。

## 测试

```bash
npm test          # 纯离线单元测试，走桩子源 + 本地 127.0.0.1 探活端点，CI 用它做门禁
npm run test:live # 真实网络测试，会打上游 API，上游不稳时可能失败
```

单元测试覆盖：失败级联、非 http 地址拒绝、单源超时、音质排序、死链探活拦截、疑似地址跳过与兜底、不支持 action/source 的拒绝、熔断后仍可用、远端配置生效与失败回退、短音频（提示音）长度过滤。

## 已知限制

- **音源数量会浮动**：产物里装几个源取决于上游当天的健康状态（当前 14 个），上游修好了下一轮构建自动加回来，不需要手动改。
- **非标准平台被丢弃**：`qs`（汽水）、`xm`、`bili`、`ytb`、`git`、`local` 这些 source 洛雪客户端硬编码只认 `kw/kg/tx/wy/mg/local`，聚合时直接跳过。
- **`sixyin` 需要联网校验**，离线或校验失败时自身不注册。
- **「请支持正版」提示音**：个别源不放歌，返回一段提示音。把 `minBytes` 设成 1000000（≈1MB）能靠长度拦掉大部分，代价是极短的曲子会被误判；更省事的办法是在配置页把那个源直接禁用。
- **首次请求可能几秒**：上游质量差时要把候选跑完。后续请求靠熔断绕开刚失败的源。
- **探活是 HEAD 探测**：部分 CDN 不支持 HEAD，此时按「可放行」处理，不做二次判断。
- 引擎行为在本地 Node 桩里验证；Electron 渲染进程里未实测。

## 许可

打包的是他人编写的音源脚本，版权归各原作者（见 `sources/lx-music-source/README.md`）。本仓库只提供聚合与调度的引擎代码。
