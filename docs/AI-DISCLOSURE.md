# AI 生成内容说明 / AI-Generated Content Disclosure

## 简体中文

### 一句话结论

**本项目的全部代码与文档由 AI 编程代理生成**，人类负责提出需求、做设计决策、审查结果并验收。
没有任何一行第三方项目的源码被复制进来。

### 生成方式

- 生成环境：[DeepSeek Harness](https://github.com/deepseek-ai)（DSH）上的 AI 编程代理。
  0.8.0 起的合并、0.9.x 的生图 / 人设 / 跨对话能力、0.10.0 的多协议适配层，早期是在**当时的 DSH 0.2.1-rc.2**
  上通过 SSH 远程操作完成的；当前 0.15.x 的部署环境见下方「当前部署环境」。
- 生成过程：人类用自然语言提出需求与约束 → AI 编写代码与测试 → AI 在真实运行环境中执行测试并修复
  → 人类审查、否决不合适的方案、追加约束 → 迭代。
- 人类做出的关键决策（可由提交历史与文档佐证）：
  - 技术路线选择 **OneBot 11 协议 + 现成协议端**，而不是自造 QQ 协议；
  - 否决"用执行级硬闸锁死非拥有者"的初版方案，改为**入口路由 + 权限模型**；
  - 要求**指令必须整条严格匹配**（斜杠在首位、无多余内容），防止聊天内容夹带指令样内容被误执行；
  - 要求**动态授权不可跨群**、**只有拥有者能永久授权**；
  - 最终选定 `tools.guard`（一次注册 + 可变标志位）作为访客工具闸，理由是 0 额外 token 且不破坏对话一致性。

### 当前部署环境（维护者真机）

| 项目 | 值 |
| --- | --- |
| 操作系统 | Ubuntu 24.04.4 LTS，内核 6.8.0-151-generic |
| Node.js | v24.22.3（CI 另跑 Node 22 / 24） |
| DSH | 0.4.0-rc.2（web profile，独立进程运行；**公网入口默认关闭**，需要时临时开窗口） |
| QQ 接入 | OneBot 11 **正向 WebSocket**（插件连本机回环地址，不经公网） |
| 机器人账号 | 真实 QQ 号（OneBot `get_login_info` 可查），非模拟器 |
| LLM | 自定义 OpenAI 兼容中转（地址与 key **只存在于部署侧配置，不进仓库**） |
| 生图 | 自填 OpenAI 兼容 `/images/generations`（实测 `seedream-5.0-lite`，约 40 秒出图、单张约 3.6 MB） |
| 已验证工具 | OneBot 11 下注册 10 个：`qqbot` / `qqconfig` / `qqgroup` / `qq_websearch` / `qq_webfetch` / `qq_imgsearch` / `qq_history` / `qq_draw` / `qq_sticker` / `qqauth`；`qq_send_file` 仅 QQ 官方协议（共 11 个定义） |

### 验证情况

 - **自动化测试 84 个套件 / 3694 项全部通过**（`npm test` = `node test/run-all.mjs`；CI 在 Node 22 / 24 双版本上跑）：
  下面按关注点分组列出（与 [DEVELOPMENT.md](DEVELOPMENT.md) 的逐套件表 / `test/run-all.mjs` 的 `SUITE_BASELINE` 一致，**分组合计正好等于 3694**；那 84 行套件表相加同样等于总数）：
  - 协议适配器 395 项：OneBot 11 正向 24 ／ 反向 19（含半开回收）／ 适配器重连 11 ／ OneBot 12 30 ／ Satori 70 ／ Milky 83 ／ QQ 官方 128 ／ acid-uds 30
  - Host 插件端到端与客户端设置页 388 项：Host 插件端到端 191 项（假 ctx + 真适配器 + Config 契约 + 配置热更新 + 废弃配置清理 + 默认准入 fail-closed + 入站限流 + 点名判定与白名单次序 + 引用动态上下文注入 + 设置页路由与 DSH 0.4 Peer 鉴权闸门；能解析到 `@deepseek-ai/dsh-tools` 时跑满 191 条，裸克隆 165 条 + 26 条 SKIP）／ 客户端设置页 197 项
  - 消息基础 78 项：分条 15 ／ 气泡 16 ／ 中间发言 14 ／ 入站去重 13 ／ 流式桥接 20
  - 消息编解码与统一出站 574 项：入站编解码 43 ／ 行内占位符 145 ／ 信封·能力表·翻译器 192 ／ 目标与会话路由 42 ／ outbox + OutboundService 67 ／ 出站收口接线 27 ／ 行内占位符端到端 58
  - 权限·群管理·安全 416 项：admin 40 ／ 群管理 35 ／ 闸门码判定 32 ／ AuthorityService 26 ／ 拥有者设置通道 60 ／ 安全小修回归 29 ／ 安全回归 67（SSRF 公网判定与 F1 ／ IPv6 映射写法 ／ 6to4 与 Teredo 内嵌 IPv4 ／ 识图下载源码断言 ／ 跨群与撤回绑群 ／ 凭据不进日志 ／ 路由闸门 fail-closed ／ 文档测试总数与基线一致）／ 历史消息鉴权 25 ／ 内网校验代理 53（含「本地监听器 accept 计数 = 0」判别力断言、上游代理链路、403/502 语义分离、解析失败必须拒绝）／ HTTP·代理隧道 31 ／ 运行时兼容自检 18
  - 配置与搜索 144 项：配置合并 56 ／ 多引擎搜索解析与后端编排 88
  - 媒体与工具 292 项：表情包图库 101 ／ 表情包闸门 25 ／ 生图引擎 38 ／ 图像元信息 16 ／ Moli 引擎封装 24 ／ 二维码编码器 18 ／ 客户端 QR 一致性 10 ／ 工具返回值清理 8 ／ 适配器写调度 10 ／ 文件发送判定 42
  - 会话·准入·通知·主动发言 709 项：会话 id 作用域回退 5 ／ 会话归档 57 ／ SessionService 62 ／ TurnQueue 36 ／ 入站准入管线 35 ／ VisionService 18 ／ 图片提示按需注入 43 ／ 引用上下文统一（含引用块纯构造/pre-step 注入）55 ／ 主动发言纯逻辑 76 ／ 主动发言接线 44 ／ 主动发言回合端到端 62 ／ 会话通知服务与 TurnRunner 62 ／ 模型路由 23 ／ 模型选择指令 20 ／ 入站限制 21 ／ 路由接线 15 ／ HTTP 路由挂载 33 ／ 产物收集 15 ／ 流程产物投递 27
  - 流程授权链路 350 项：TOTP 43 ／ 终端绑定 14 ／ 流程状态机 43 ／ 流程脚本存取 17 ／ 指令解析 49 ／ 授权闸门 16 ／ 闸门接线 23 ／ 授权续跑 68（含真实 turn-runtime 续跑行为断言、人格/风格 provider 热更新与 section order 不撞号）／ QQ 审批卡 57 ／ 扫码绑定状态机 20
  - 内部服务与注册表 348 项：存储服务 40 ／ AdapterClient 42 ／ ToolRegistry 32 ／ HttpRouteRegistry 51 ／ 拆分模块门面 53 ／ ProtocolCapabilities 43 ／ 阀门组装 27 ／ 配置热更新接线 19 ／ 可观测状态 21 ／ 组合根装配 20
- 测试对端是项目自带的**零依赖 OneBot 11 模拟器**（`test/mock-onebot.mjs`，手写 RFC 6455 帧编解码），
  **不需要真实 QQ 账号**即可回归。
- **真机验证**（上述部署环境，证据来自 DSH 端日志，可复现）：
  - `已注册 qqbot / qqconfig / qqgroup / qq_websearch / qq_webfetch / qq_imgsearch / qq_history / qq_draw / qq_sticker / qqauth 工具` 10 个齐全；`qq_send_file` 在 OneBot 11 下按设计跳过；
  - `OneBot 已连接`（正向 WS 链路 + lifecycle connect）；
  - 群聊/私聊会话创建、消息收发、群管理指令、访客工具闸按预期工作；
  - 设置页字段（含列表字段逗号输入、生图与人设分组）在真实浏览器里读写正常；
  - 生图端到端：一次失败重试后成功（`attempts=3, 38s`），图片落盘并作为 QQ 图片段发出；
  - 配置热更新：改 `cordis.patch.yml` → 适配器重启 → 重连；
  - 跨工作区旧会话冲突：真实复现过 `session "..." belongs to "/root", not ".../QQ_msg"`，
    修复后改用 `-ws<哈希>` id 重建（见 CHANGELOG 0.9.2）。
- **版本兼容复核（0.15.1：DSH 0.4-only）**：当前部署 DSH 0.4.0-rc.2 与隔离 profile 的 0.4.0-rc.1 均验证通过；
  启动日志 10 个工具注册齐全、适配器 ready、无报错。历史 0.2.1-rc.3 复核属于 0.15.0 及更早版本，0.15.1 已移除 0.2/0.3 兼容分支。
  插件启动会自检并打印实际 DSH 版本与判定；范围来自 `lib/shared/compat.js` 的 `0.4.0-0 <= v < 0.5.0-0`，不逐版本硬编码；timer 服务名固定为 `std:timer`（插件 `inject` 静态声明）。
- 打包与组合校验：`dsh --profile web --dump-config` 接受插件行与 preset 行；
  解包到 profile 后 `@deepseek-ai/dsh-tools` 可解析；客户端清单通过 `dsh.client` 校验。
- 核对过的上游文档：[OneBot 11 鉴权规范](https://github.com/botuniverse/onebot-11)、
  [OneBot 11 消息段定义](https://github.com/botuniverse/onebot-11/blob/master/message/segment.md)。

### 已知限制与**尚未验证**的部分（请务必阅读）

1. **Milky 已实测（真实账号 + 真实协议端），其余多协议适配器只对「本地假协议端」验证过**：Milky 适配器在真实 QQ 账号 + Milky 1.3 协议端上跑过完整回合——webhook/WS 入站收到群消息并 @ 触发回合、`send_group_message` 出站（文本 + 引用段）成功、`message_seq` 回填与 `get_impl_info` 自检通过；另覆盖 webhook 入站（mention 段解析）与 Bearer 鉴权。OneBot 12 / Satori / QQ 官方三个适配器各有独立测试套件，但未接真实实现端跑过端到端；上真实协议端时请先看 README「协议与连接方式」的能力边界。
2. **真实 QQ 只在维护者的单一账号 / 单机 Ubuntu 24.04 上跑过**。其它 QQ 版本、其它 OneBot 实现
   （OneDisc / Lagrange 等）的字段细节、限流与风控未逐一验证；报错请附 `[dsh-qq-bot]` 日志。
3. **跨对话检索（session_search 系列）尚未在真实 QQ 会话里端到端跑过一遍**：它依赖 DSH 的
   `session-query-sqlite` 索引与「cwd 完全一致」授权，本地组合校验通过，真实检索结果待实测。
4. **平台覆盖**：Linux（Ubuntu 24.04 / Node 24）是主要验证环境，CI 另覆盖 Node 22 / 24；Windows 在 0.6.1 时代
   实测过（Windows 11 + Node 24），0.8–0.10 未复测；macOS 未测试。Windows 上测试脚本里的
   `import(path.join(...))` 会报 `ERR_UNSUPPORTED_ESM_URL_SCHEME`。

5. **设置契约按 DSH 0.1.7 实现**：0.1.7 移除了 `settings.register()`，改为读插件自己导出的
   `Config` schema（可编辑字段必须标 `.volatile()`）。上游若再次改动设置契约，设置页会先失效，
   收发消息不受影响。
6. **未实现自动治理**（关键词/刷屏自动撤回或禁言）。`notice` 事件目前只做透传与计数。
7. 回复段的处理只取了被引用消息的 id；合并转发、嵌套回复链未处理。
8. 群管理动作的实际效果（撤回是否成功、禁言时长是否被平台裁剪等）依赖具体 OneBot 实现，
   本项目只保证按协议发出请求并如实回报结果。

### 第三方与协议归属

特别感谢：

- [**OneBot 11 规范**](https://github.com/botuniverse/onebot-11) —— 接口与消息段定义，默认协议按它实现。
- [**梁圣**](https://www.deepseek.com/) —— 忠！橙！


- **OneBot 11** 是开放协议标准，由社区（botuniverse）维护；本项目是对其的客户端实现，
  未复制其任何代码。
- **AstrBot** 等第三方机器人框架与协议端是各自独立的项目，本项目**不包含**它们的代码，
  仅在文档中作为可对接的实现被提及。
- **`@deepseek-ai/dsh-*`** 是 DSH 运行时，本项目以 **peerDependency** 方式使用，不打包、不分发。
- 本项目运行时唯一依赖 `@deepseek-ai/schemastery`（Config schema 用）；
  唯一可选的 `@deepseek-ai/dsh-tools` 仅用于注册一个动态工具，缺失时功能会自动降级。

### 项目初始成本

初始原型由**一次连续会话**完成（2026-09-20）：

| 项 | 数值 |
| --- | --- |
| 时间 | 约 **5 小时 10 分**（06:26 → 11:37，含人工确认与等待）|
| Token | 约 **110M** |
| 费用 | 约 **¥7.2** |

说明：会话中途切换过多个模型；时间由文件系统时间戳推算，非精确计时。
也就是说，这个项目的全部代码、测试与文档，**成本大概是一杯咖啡，以及一个无聊的下午**。

### 维护状态：社区化维护中（0.8.0 起不封版）

本仓库是 fork 自上游的**继续维护版**：修复 bug、适配 DSH 变更。
原作者的封版版本（0.6.x 及更早）请到上游 [arrow1031/dsh-qq-bot](https://github.com/arrow1031/dsh-qq-bot) 安装。

为了让动手快一点，仓库里有 [ARCHITECTURE.md](ARCHITECTURE.md)：文件职责地图、一条消息的完整旅程、
每个设计决策的原因、以及「想加一条指令 / 一个工具 / 一个设置项」的分步指南。

### 安全与免责

- 群管理包含**破坏性操作**（禁言、踢人、撤回、改群名）。项目内置了授权链与演练模式，
  但**最终责任在使用者**：请先打开 `admin.dryRun` 确认行为，再正式启用。
- 非拥有者默认**不允许使用 DSH 内部工具**（读写文件、执行命令等），这是执行级拦截而非提示词约束；
  但任何自动化系统都不应被当作绝对安全边界，请自行评估风险。
- 本项目按 MIT 许可"按原样"提供，不附带任何形式的担保。

### 许可与作者

[MIT](../LICENSE) · 原作者 [@arrow1031](https://github.com/arrow1031) · 维护 [@nd002723](https://github.com/nd002723) · 维护仓库 <https://github.com/nd002723/dsh-qq-bot>

---

## English

**Every line of code and documentation in this project was generated by an AI coding agent.**
A human directed the requirements, made the design decisions, reviewed the output, and accepted the result.
No source code from third-party projects was copied into this repository.

- **Generated with:** an AI coding agent running on DeepSeek Harness (DSH). The 0.8.0 merge and the
  0.9.x image-gen / persona / cross-conversation work and the 0.10.0 multi-protocol adapter layer
  were originally done against the then-current **DSH 0.2.1-rc.2 deployment** over SSH;
  the current 0.15.x deployment is listed below.

**Current deployment environment (maintainer's machine):**

| Item | Value |
| --- | --- |
| OS | Ubuntu 24.04.4 LTS, kernel 6.8.0-151-generic |
| Node.js | v24.22.3 (CI also runs Node 22 / 24) |
| DSH | 0.4.0-rc.2 (web profile, standalone process; the **public entry is closed by default** and opened only for a manual time window) |
| QQ transport | OneBot 11 **forward WebSocket** (the plugin connects to a loopback address; nothing is exposed publicly) |
| Bot account | a real QQ account (via OneBot `get_login_info`), not a simulator |
| LLM / image APIs | self-hosted OpenAI-compatible relays; **endpoints and keys live only in deployment config and are never committed** |
| Tools verified | 10 registered on OneBot 11: `qqbot` / `qqconfig` / `qqgroup` / `qq_websearch` / `qq_webfetch` / `qq_imgsearch` / `qq_history` / `qq_draw` / `qq_sticker` / `qqauth`; `qq_send_file` is QQ-official only (11 definitions total) |

- **Verification:** the browser settings page was **manually confirmed on a real device**.
  **84 suites / 3694 automated checks pass** (`npm test` = `node test/run-all.mjs`; CI runs on Node 22 and 24),
  covering the six protocol adapters, the Host plugin (fake `ctx` + real adapter + Config contract + config hot reload),
  the settings page, the permission/group-management subsystem, HTTP/proxy, multi-engine search parsing, the image-gen
  engine, the sticker library, the message codec / outbound envelope + inline placeholders + translator + outbox
  (OutboundService), session service / turn queue / session notices (notice-driven proactive turns), inbound admission
  pipeline, AuthorityService / VisionService, ProtocolCapabilities, StorageService / AdapterClient / ToolRegistry /
  HttpRouteRegistry, on-demand image-hint injection via `agent/pre-step`, and the session-id workspace fallback.
  The QQ-side peer used in CI is a zero-dependency OneBot 11 simulator bundled in `test/`,
  so **no real QQ account is required** to reproduce the suite.
- **Observed on the real deployment** (evidence in DSH logs, reproducible): all ten OneBot 11 tool registrations (`qq_send_file` is skipped there by design);
  `OneBot connected` over the forward WS link; group/private session creation and messaging; group-admin
  commands and the guest tool gate; settings read/write in a real browser; image generation end-to-end
  (one retry then success, `attempts=3, 38s`); config hot reload (adapter restart + reconnect);
  and the cross-workspace session conflict (`belongs to "/root", not ".../QQ_msg"`), fixed by re-creating
  the session under a workspace-scoped id while keeping the old session intact.
- **Upstream documentation consulted:** the OneBot 11 specification and its message-segment definitions
  (links in the Chinese section above).

**Not verified — read before relying on this:**

1. Real QQ testing so far covers **one account on one Ubuntu 24.04 host**. Other QQ builds and other OneBot
   implementations (OneDisc, Lagrange, …) were not exercised field-by-field; include `[dsh-qq-bot]` logs in reports.
2. **Cross-conversation retrieval (`session_search` and friends) has not yet been run end-to-end inside real QQ
   sessions.** It depends on the DSH `session-query-sqlite` index and its "identical cwd" authorization; the
   composition was validated locally, but real search results are still to be measured.
3. **Platform coverage:** Linux (Ubuntu 24.04 / Node 24) is the primary environment and CI adds Node 22 / 24;
   Windows was measured in 0.6.1 (Windows 11 + Node 24) but **not re-tested in 0.8–0.10**; macOS is untested.

4. **The settings contract follows DSH 0.1.7**: `settings.register()` was removed, so the plugin exports a
   `Config` schema whose editable fields are marked `.volatile()`. If upstream reshapes that contract again,
   the settings page breaks first; messaging keeps working.
5. **Automatic moderation is not implemented.** `notice` events are passed through and counted only.
6. Reply handling captures only the referenced message id; merged forwards and nested reply chains are not handled.

**Third-party attribution:** OneBot 11 is an open protocol standard (botuniverse) — this project is an
independent client implementation and copies none of its code. AstrBot and other third-party bot
frameworks / protocol servers are separate projects and are **not** bundled. `@deepseek-ai/dsh-*` packages are consumed as peer dependencies
and are not redistributed. The only runtime dependency is `@deepseek-ai/schemastery` (for the Config schema);
the adapter uses only Node 22's built-in `WebSocket` and `fetch`.

**Security:** group management includes destructive actions (mute, kick, recall, rename). Authorization
chains and a dry-run mode are built in, but **responsibility rests with the operator** — enable dry-run first.
This software is provided "as is" under the MIT license, without warranty of any kind.
