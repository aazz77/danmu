# danmu-lite

用 Rust + QuickJS 运行原版 [danmu_api](https://github.com/huangxd-/danmu_api) 的精简运行时：
单个二进制，不需要 Node.js。业务逻辑仍是原版 JS（打包时嵌进二进制）。

当前内置的原版版本：**v1.22.3**。

## 使用

```bash
./danmu-lite /path/to/data     # 不写目录则用当前目录
```

首次启动生成 `config/.env`，改完约 2 秒自动生效，变量名与原版一致。建议先改：

- `TOKEN`、`ADMIN_TOKEN`
- `RATE_LIMIT_MAX_REQUESTS`（默认每分钟 3 次）

要在重启后保留缓存、收藏和本地弹幕，在数据目录里建一个 `.cache` 目录（与原版行为一致）：

```bash
mkdir -p /path/to/data/.cache
```

默认端口 9321（`DANMU_API_PORT`）。访问地址：`http://IP:9321/TOKEN`。

## 与原版的差异

| 项目 | 说明 |
|---|---|
| 本地 Redis（`LOCAL_REDIS_URL`） | 不支持。Upstash（HTTP）走普通请求，未实测 |
| 5321 代理端口 | 不监听。`PROXY_URL` 的正向代理由运行时内部处理（未实测）；万能反代写法沿用原版逻辑 |
| `NODE_TLS_REJECT_UNAUTHORIZED`、`DANMU_API_HOST` 等服务端专用变量 | 不处理，监听所有地址 |
| 中文排序 | 没有 ICU，`localeCompare` 的中文顺序可能与 Node 不同 |
| 云平台部署 | 不涉及，只做本机常驻服务 |
| CPU 密集操作 | QuickJS 没有 JIT，大量弹幕和 ASS 转换明显更慢 |

## 实测（云端 x86_64，模拟弹幕源，对比 Node 22）

| 指标 | Node | danmu-lite |
|---|---|---|
| 空闲内存 | 约 101–109 MB | 33 MB |
| 峰值内存 | 约 175–181 MB | 63 MB |
| 2 万条弹幕首次请求 | 约 120–155 ms | 约 355–505 ms |
| 3 千条 ASS 转换 | 约 170–210 ms | 约 920–930 ms |

搜索、分集、匹配、JSON/XML/ASS 弹幕输出与 Node 版一致（搜索结果的先后顺序本身随请求完成顺序变化；
XML 里的弹幕 ID 含时间戳哈希，比较时忽略）。

## 测试情况

上游测试在本运行时里通过 4578 条，端到端的 `worker-api.test.js` 57/57。
没通过或没跑起来的主要是：前端页面测试（需要 `node:vm` 模拟浏览器）、用 Node 的 zlib/AES/子进程
造数据的测试、本地 Redis、Node 自带 HTTP 服务相关的测试。

**没有验证过**：真实视频平台的抓取（开发环境访问不了）、扫码登录、AI 匹配、长时间运行。

## 从源码构建

`js/dist/` 已经生成好，只编 Rust 不需要 Node：

```bash
cargo build --release
# 静态链接版
RUSTFLAGS="-C target-feature=+crt-static" cargo build --release --target x86_64-unknown-linux-gnu
```

跟进上游新版本（需要 Node）：

```bash
git clone https://github.com/huangxd-/danmu_api upstream/app
(cd upstream/app && npm install)
(cd js && npm ci && node build.mjs)
cargo build --release
(cd js && node run-tests.mjs)      # 对比 Node 与本运行时
```

上游如果用到运行时还没提供的接口，测试或启动日志里会报 `not a function` 之类的错误。

## 目录

- `src/`：Rust 运行时（HTTP 服务、请求、定时器、文件、哈希、解压）
- `js/runtime/`：Web 接口与 `AsyncLocalStorage`
- `js/shims/`：Node 模块替身
- `js/entry.js`：对应原版 `server.js`
- `bench/`：性能对比和冒烟测试

## 许可证

内嵌的 danmu_api 采用 AGPL-3.0，本项目按同样许可证发布。
