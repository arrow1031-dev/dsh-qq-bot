# 开发与维护

面向要**改代码、跑测试、发版**的人。只是想用起来请看 [README.md](../README.md)。

- 运行时：**Node 22+**（依赖内置 `WebSocket` / `fetch`），插件要求 **DSH ≥ 0.4.0-0 且 < 0.5.0-0**（0.4-only，不再兼容 0.2 / 0.3）。
- 运行时依赖只有 `@deepseek-ai/schemastery`（Config schema）；`@deepseek-ai/dsh-tools` 可选，缺失时自动降级（少几个模型工具，消息照常收发）。

## 1. 本地开发

```sh
git clone https://github.com/arrow1031-dev/dsh-qq-bot
cd dsh-qq-bot
npm install          # 运行时只装 schemastery；开发依赖是 typescript + @types/node
npm run typecheck    # tsc --noEmit
node test/run-all.mjs
```

裸克隆即可跑全部测试：需要 DSH 运行时才能成立的少数断言（动态工具注册、`qqgroup` 工具路径）会自动跳过而不是判失败；
想连那部分一起跑，把 `DSH_PROFILE_MODULES` 指向一个装了 DSH 运行时的 profile 的 `node_modules`。

### 1.1 类型检查为什么是 JSDoc 而不是 .ts

`tsconfig.json` 走的是 `allowJs` + `checkJs`：**源码仍然是 `.js` / `.mjs`，类型写在 JSDoc 里**，
`tsc --noEmit` 只做检查、不产出任何文件。没有构建步骤，发布出去的还是原样源码。

这是权衡后的选择，不是将就：

| 方案 | 代价 |
| --- | --- |
| 全量迁到 `.ts` | DSH 是把本插件 **import 进它自己的进程**跑的，没法给那个进程加 `--experimental-strip-types`；要么把 `engines.node` 抬到 `>=23.6`（Node 原生剥离类型），要么引入构建步骤。前者把一半用户挡在门外，后者违反「零构建」 |
| JSDoc + `checkJs` | 无构建、无运行时改动、Node 版本不变，编辑器里同样是完整的类型提示与跳转 |

`strict: false` / `noImplicitAny: false` 是有意的：这是一份存量 JS 代码，一步切到严格模式会淹没在
噪声里。现在的目标是**先让类型检查跑起来并进 CI**，再逐步收紧。

范围：`lib/**/*.js`、`lib/**/*.mjs`、`lib/**/*.d.ts`。**`lib/client/**` 暂不在内**——那份 bundle 是手写的
`__ModuleLoader__` 格式、只允许 `require('react')`，类型化它要先把加载器契约描述出来，另开一轮。

外部可选依赖（`@deepseek-ai/dsh-tools`、`@tencent-connect/qqbot-connector`）在 `lib/externals.d.ts` 里
声明成 ambient module：装没装都能通过检查，符合「零运行时依赖、缺了就降级」的设计。

两个 JSDoc 的坑（踩过）：

- `/** @type {boolean} */ let x = false;` **不管用**——初值仍被控制流分析收窄成字面量 `false`，
  闭包里的 `x = true` 不被跟踪，后面 `x === true` 照样报 TS2367。要写成 `let x = /** @type {boolean} */ (false);`
- 用 `@param {X} deps.foo` 这类**限定名**时，父参数必须保持 `@param {object} deps`；
  把它换成 `Record<string, any>` 会报 TS8032（「限定名不能没有前导的 @param {object}」）

## 2. 测试（84 个套件 / 3694 项）

```sh
node test/run-all.mjs      # 一键全量（套件失败会自动重试一次，重试通过会标注）
npm test                   # 同上
```

| 套件 | 项数 | 覆盖什么 |
| --- | --- | --- |
| `test-adapter.mjs` | 24 | OneBot 11 正向适配器 |
| `test-adapter-reverse.mjs` | 19 | OneBot 11 反向适配器（含半开连接回收） |
| `test-adapter-reconnect.mjs` | 11 | 适配器重连：握手超时必重试、open 前不算链路、断线后重试、reconnect() 主动重连、背压不判失败 |
| `test-adapter-onebot12.mjs` | 30 | OneBot 12 适配器 |
| `test-adapter-satori.mjs` | 70 | Satori 适配器 |
| `test-adapter-milky.mjs` | 83 | Milky 适配器（含 WebHook 默认准入与读体上限） |
| `test-adapter-qq-official.mjs` | 128 | QQ 官方适配器（含回调重放防护、@ 判定、按钮帧、markdown 回退、附件上传与 file_type 分流、流式消息与 token 刷新） |
| `test-adapter-acid-uds.mjs` | 30 | acid-uds 适配器（UDS + 4 字节长度帧）：握手、事件→message 帧、send 载荷、action 透传与不支持动作、ping/shutdown |
| `test-action-priority.mjs` | 10 | 适配器写调度：大帧整帧原子写（不切片，帧完整性）、小帧在帧边界插队、空闲时一片直写、动作往返与超时如实报错 |
| `test-plugin.mjs` | 191 | Host 半边：假 ctx + 真适配器 + 真 `lib/index.js`（入口薄壳 → `lib/gateway/plugin.js`），含 Config 契约、热更新、OneBot 11 下注册的 10 个工具（11 个定义中 qq_send_file 仅 QQ 官方）、适配器重启、默认准入 fail-closed、入站限制、点名判定（按段而非字符串）、群白名单次序、引用正文经 agent/pre-step 动态上下文注入（不塞进用户正文；被回复图片不自动识别，只给消息 id/图片数提示走 qq_history），以及设置页模板路由（200 / 405 / 只回模板不回配置 / 注销）与路由鉴权闸门（DSH 0.4-only：Peer 准入 + 同源校验，缺 Peer fail-closed）（解析不到 `@deepseek-ai/dsh-tools` 的裸克隆里为 165 项，另有 6 次 `[SKIP]`（那 6 次守着 26 条断言，所以 `run-all` 用单独一套基线 `SUITE_BASELINE_SKIPPED`）） |
| `test-client.mjs` | 197 | 客户端设置页：模拟模块加载器 + 最小 React 渲染 + 四档标签（字段来自服务端模板）+ 只写密钥护栏 + 纯数字名单校验 + 一键还原默认 + 两段式 provider/model 配对与未知值保留 |
| `test-chunk.mjs` | 15 | 回复分条：短文本原样 / 长文本不超限且不丢行 / 代码块围栏成对 / 表格不切行 / 超长单行硬切 / 未闭合围栏兜底 |
| `test-bubbles.mjs` | 16 | 回复气泡拆分：空行切 2–3 段、每段单行且 ≤80 字、代码块 / 表格 / 列表 / 标题 / 引用块整条不拆 |
| `test-interim.mjs` | 14 | 中间发言：最后一条留给结论、锚点丢了不重播 |
| `test-msgid-cache.mjs` | 13 | 入站去重：首见/复见、TTL 过期、有界淘汰、空 id、重复不延 TTL |
| `test-stream-bridge.mjs` | 20 | 官方 v2 私聊流式桥：增量合并、节流、done 收尾、失败停用、取消；shouldStream 能力判据（P2-1 后走 ProtocolCapabilities） |
| `test-message-codec.mjs` | 43 | 入站消息编解码（P0-2 + R3 生产接线）：renderParts 四种 style 内联保序、labelImagePlaceholders（只替换 min(图片数,出现次数) + 剩余文件名补尾 + 字面占位符转义）、摘要统一入口；生产接线等价（segments.mjs `segmentsToText`/`summarizeSegments`、proactive 摘要转发、tools/runtime 历史摘要转发、turn-runtime 图片占位符标注） |
| `test-outbound-placeholders.mjs` | 145 | 出站行内占位符（P0-2）：只认 `[/.../]` 语法——解析 / 复合别名 / 显式 #n 绑定 / FIFO / 转义 / 可识别未绑定占位符丢弃 / 能力降级（expandEntry / flattenBlocks）/ 保序切块不切开占位符；`[/img/]` / `[/img#n/]` / `[/br/]` / `[/文件:…/]` / `[/@qq/]` / `[/引用:id/]` / `[/卡片:…/]`、绘图与表情包混排绑定、`[/br/]` 任意位置分气泡；普通方括号 `[图片]` / `[1/2]` 按字面保留；协议能力降级 |
| `test-outbound-translator.mjs` | 192 | 出站信封 / 能力表 / 翻译器（P0-2）：行内占位符单帧保序、qq-official 标签降级/有序多帧、纯文本快路径逐字段等于旧 sendReply 帧、`[/br/]` 分条、超长切条不切开媒体、引用只首帧、延迟元数据 |
| `test-target.mjs` | 42 | 目标与会话路由纯函数（P0-2）：targetOfFrame / targetOfEntry（回合快照，不读会被覆盖的 entry.groupId）/ routeOf（safeSessionId + perChatSession 归并） |
| `test-outbox.mjs` | 67 | 统一出站 outbox + OutboundService（P1-1）：echo 回执关联、超时/适配器退出标 accepted、action 帧、actionFirst 私聊回退、同会话串行队列、累积延迟调度、`[/br/]` 分条、同步发卡、快路径帧字段等价 |
| `test-outbound-wiring.mjs` | 27 | P1-1 出站收口接线：auth-flow 私聊提示、flow-delivery 产物上传/摘要、qq-approval 卡片与回执、tools qqbot send / qq_sticker / qq_send_file、adapter-supervision 退出把在途回执交 outbox.adapterDown |
| `test-inline-placeholders.mjs` | 58 | 开放行内占位符端到端：reply-media 登记消费（`[/img/]` / `[/img#n/]`）、文本+媒体单帧保序（onebot11/satori）、qq-official 默认标签降级与 inlineSequence 有序多帧、`[/br/]` 与媒体混发/转义/独立降级、流式遇媒体占位符自动关闭、模型提示段（动态读配置且稳定）、qq_sticker send=false 走闸门并返回占位符、被拦跳过不建占位符、同回合绘图+表情包同泡保序、`[/br/]` 任意位置分气泡且不泄漏、同气泡普通换行保持旧行为、未登记/被拦占位符不泄漏且文字照发（裸克隆 53：5 条工具断言跳过） |
| `test-image-hint-context.mjs` | 43 | 图片提示按需动态注入（P2-3）：`messageNeedsImageHint` 判定（image 块 / `[图片<name>]` / `[图片描述]` / `[被回复消息的图片]` / `[图片文件]`、裸 `[图片]` 不算）、snapshot 消息形态与闭合标签转义、纯文字零注入、带图一次/去重/新图再注入/配置热更新/留空不注入、无 `ctx.on` 回退内联（含引用块回退）与 `runTurn` 端到端 |
| `test-flow-resume.mjs` | 68 | 授权后续跑：`/auth` 通过后重跑被拦回合；失败只打一行日志、不惊动用户；agent 级系统提示注册契约（人格 / 风格 / 回复格式段的段名与 order 60/70/80、只注册一次、留空不注入、无服务静默跳过、失败不外抛），人格/风格改 provider 函数后的配置热更新、与宿主 order 100 不撞号及相对顺序稳定，以及图片提示改为 agent/pre-step 按需钩子（不再静态段） |
| `test-proactive.mjs` | 76 | 主动发言纯逻辑（时间窗、判据、去重、两段式、人格优先级、表情包关键词与发送方式） |
| `test-proactive-wiring.mjs` | 44 | 主动发言接线：依赖键名对账（getSessionApi / runNoticeTurn）、缺依赖启动即告警、NoticeKind/NoticeService 形态（source.form=notice、summary≤120、不冒充用户）、真实 tick 行为（R6：host-persona 死代码已删，其 9 条专属断言随模块移除）；通知带图片提示/最新消息锚点/qq_history 通知回合强制带图；qq_history 按消息范围拉图、image_limit/单次硬上限、配置化 count 上限与通知回合清理接线；qq_sticker 描述引导 send=false 与正文合成单气泡 |
| `test-proactive-round.mjs` | 62 | 主动发言回合端到端（P1-2 后）：确定性闸门 → 会话通知投递（notice）→ 常规回合 → OutboundService 出站；空回复/静默丢弃、超时取消残留回合、不再直调 ctx.llm.stream |
| `test-notice-service.mjs` | 62 | SessionNoticeService + NoticeKind + TurnRunner 通知回合（P1-2）：form=notice / summary≤120 / kind≠user、wake/steer/next-step/silent 语义、dedupe/cancel、guest 身份隔离、超时 fail-closed、空回复/静默标记丢弃；通知回合正常结算清理图片缓存、超时不清理 |
| `test-admin.mjs` | 40 | 权限 · 群管理 · 访客工具闸 |
| `test-group-actions.mjs` | 35 | 群管理动作表：权限必填（缺字段/非法档位/缺 build 必须加载期报错）、13 个动作的请求构造、工具与指令两条路径不再各自硬编码；补管理指令真实按 GROUP_ACTIONS 构造请求的行为断言 |
| `test-gate-guard.mjs` | 32 | 闸门区改动判定：关着不需要码 / 没码·错码·无 secret 拒绝 / 对码接受 / ±1 窗口 / 开关本身变更也要码 / 名单没变时清码 / **保护面（密钥·恢复码·试错上限·授权时长）变更也要码且必须用变更前的密钥验** / 码不能重放 / 连错锁定 |
| `test-authority.mjs` | 26 | AuthorityService：owners/superAdmins 归一化、speakerOf 唯一回退口径、checkOwnerPrivate code、checkOwnerCaller/ownerPrivateGate 既有文案逐字保持，owner-settings/group-admin 委托后行为一致 |
| `test-owner-settings.mjs` | 60 | 拥有者设置通道（白名单 / 确认码 / 限流 / 审计） |
| `test-safety-fixes.mjs` | 29 | P0-3 安全/正确性小修：qq_draw 目标用回合快照、qq_sticker together 段数组 [text,image]、4 条路由缺 guard 拒绝挂载（fail-closed）、turnSpeaker 回合结束清理与主动回合 fail-closed |
| `test-flow-auth.mjs` | 43 | 授权状态机（授权 / 重放 / 锁定 / 过期 / 工具绑定）；`/flow unbind` 的显式工具通道；恢复码独立节流且不牵连动态码 |
| `test-flow-store.mjs` | 17 | 流程脚本存取（路径穿越 / sha 校验 / 目录删不掉要报错） |
| `test-flow-commands.mjs` | 49 | `/auth` 与 `/flow` 解析（含不可见字符与控制符） |
| `test-flow-gate.mjs` | 16 | 流程授权闸门 |
| `test-flow-wiring.mjs` | 23 | 闸门接线：一次调用只吃一个授权 / 关着原样放行 / moli_fetch 进 gatedTools 后「没码被拦、拿码放行」 |
| `test-flow-delivery.mjs` | 27 | 流程产物投递（P0-5）：flow.deliver private/group:<群号>/none、armedAt 一次性清算、目标校验、maxBytes 筛选与截断提示、上传/打包失败可读反馈 |
| `test-artifact-collect.mjs` | 15 | 产物收集与打包（P0-5）：按 mtime 只收本轮新文件、隐藏项/旧产物包跳过、limit 与深度、zip 优先 tar 回退真实产出、artifactDirs 优先 flowWorkdir |
| `test-inbound-limits.mjs` | 21 | 入站限制（P0-5）：限流/队列/长度默认值与非法值回退、热更新即时生效、60s 滑动窗口计费、限流提示按会话 60s 去重 |
| `test-model-pick.mjs` | 20 | 模型选择指令（P0-5）：/model show/models/set 文案与行为、可写接口切默认模型、只读接口落偏好文件、失败文案、实时前缀与 provider 截断 |
| `test-model-router.mjs` | 23 | 模型路由自动检测：agentDefaultModel 优先 / llm 只读 / 都没有不假装；偏好文件 fallback |
| `test-routes-glue.mjs` | 15 | 路由接线层（P0-5）：createRouteGlue 接 qqBind/routeGuard、搜索后端目录（内置 + web 注册表去重/降级）、boundAppId 去空白、Peer + 同源闸门 |
| `test-gateway-routes.mjs` | 33 | HTTP 路由统一挂载（P0-5）：ROUTE_MOUNTS 缺依赖跳过/注册失败回滚/逆序注销/日志、mountRoutesWhenReady 等 webServer 与 disposer、已挂路由 handler 鉴权与方法校验 |
| `test-config.mjs` | 56 | 配置合并、volatile 还原、废弃键清理、`-conf.json` / `-set.json` 自动发现与护栏（组不存在 / 路径不存在 / 标签页不存在 / `priority` 非法 / 文件头 tab 也缺）、设置页分区顺序与字段继承 |
| `test-http.mjs` | 31 | HTTP / 代理隧道 / IP 归一与公网判定 |
| `test-websearch.mjs` | 88 | 多引擎搜索结果解析 / 后端优先级与降级 / 错误分类 / 取消语义 / 解析器对病态输入保持线性 / 覆盖率与 summary 判定 |
| `test-guard-proxy.mjs` | 53 | 内网校验代理：CONNECT 与明文请求拒绝回环 / 元数据 / 私网 / IPv6 / 6to4 / Teredo / localhost；用「本地监听器 accept 计数 = 0」证明真的没有连过去（把判定改成一律放行必然变红），另覆盖上游代理链路与 403/502 语义分离、CONNECT 目标归一（尾点 / userinfo / 多冒号）、并发 start 去重、socks5 上游告警、拒绝后不崩、stop 后端口关闭、**解析失败在直连模式下必须拒绝（不再退化成盲连主机名）** |
| `test-compat.mjs` | 18 | 运行时兼容自检 |
| `test-security.mjs` | 67 | 安全回归：帧 id 净化 / 越界复核 / 跨群重算 / 撤回绑群 / 出站公网判定与 F1 / 识图下载源码断言 / 凭据不进日志 / 路由闸门 fail-closed / 文档测试总数与基线一致 |
| `test-history.mjs` | 25 | 聊天记录鉴权与定向；单次消息条数上限由 `history.maxCount` 控制（默认 50、可配到 200、非法值回退默认） |
| `test-session-id.mjs` | 5 | 会话 id 作用域回退（旧工作区会话不删、改用工作区限定 id） |
| `test-session-archive.mjs` | 57 | 会话归档召回 / 删除后重建：两种删除器的终态、派生 id 确定性、连续消息只重建一次 |
| `test-session-service.mjs` | 62 | 会话服务（SessionService）：routeOf（safeSessionId / 分流 / 共享）、entry 唯一 owner 与同 tick 原子 get/set、回合作用域身份（withTurnScope / guest fail-closed）、flow 记账、A/B 群交替串行、queueMax、LRU 忙会话保护（主动回合 / 授权续跑）、interrupt/cancelAll、proactive 冷启动路由净化 |
| `test-turn-queue.mjs` | 36 | 回合队列（TurnQueue）：同会话串行、pendingTurns 记账（失败也成对）、queueMax 判据、generation 作废、到达顺序锁串行/异键独立/超时兜底与 release 幂等 |
| `test-admission-pipeline.mjs` | 35 | 入站准入管线（stage 单测）：去重 / 策略/白名单/偷表情包 / 指令注册表（admin→/model→/auth→/flow）与各 stage 短路；mention（前缀、回复 bot、@ 判定与剥离）、引用上下文拉取、compose（空正文占位、不再把引用正文拼进用户正文、长度截断） |
| `test-vision-service.mjs` | 18 | VisionService：resolveVisionRoute（显式 → 会话当前模型 model.current → options）、describeHistoryImages 与识图同源（能力检查/附件/下载失败可读提示）；历史图片写入会话 qq-images 缓存并随结算目录删除 |
| `test-imagegen.mjs` | 38 | 生图重试 / 轮询 / 响应解析；本地图片白名单必须解符号链接（软链指向白名单外一律拒）；P0-5 补 qq_imgsearch 工具级行为断言（白名单 real 路径上传/直传，裸克隆 7 条 SKIP） |
| `test-imagemeta.mjs` | 16 | 图像元信息（P0-5）：扩展名 ↔ mediaType、isImageExt/mediaTypeOf 边界、sniffImage 按魔数嗅探六种格式与未知/短缓冲 |
| `test-sticker.mjs` | 101 | 表情包图库：目录扫描 / sha1 增量索引（touch 不重打标、改内容只重打一张、改名与换系列按 sha1 认领标签）/ 坏索引自愈 / 搜索与挑图 / 发送目标判定 / 状态与重建路由 / 配置契约 / GIF 首帧转码与兼容模式（含假 .gif 按真实内容发） |
| `test-sticker-gate.mjs` | 25 | 表情包闸门：概率抽样（注入 random）、每群每小时上限（force 也受限）、同图 TTL 去重（force 可绕过）、按群隔离、记录与 reset |
| `test-moli.mjs` | 24 | Moli 引擎封装（P0-5）：meFindMoli 探测顺序（显式 → MOLI_BIN → 标准位置 → PATH）、meMoliFetchText 入口校验（未找到/非法 URL/非 http(s)/非公网）、参数顺序/守卫优先/timeout 夹取/maxChars 截断/退出码透传 |
| `test-qr.mjs` | 18 | 二维码编码器（固定矩阵守回归） |
| `test-qr-consistency.mjs` | 10 | 客户端 QR 副本与服务端编码器逐位比对矩阵（11 组输入 / 多版本 / 超长拒绝）；补真实客户端 bundle 经 __ModuleLoader__ 加载与注册行为断言 |
| `test-tool-output.mjs` | 8 | 工具返回值清理：递归删除 undefined，避免宿主 lossless JSON 判 invalid |
| `test-qq-send-file.mjs` | 42 | 文件发送判定层：默认目标（群里也私发）、路径白名单与软链、内容闸策略（魔数/大小）、卡片清洗、脱敏副本回归 |
| `test-qq-approval.mjs` | 57 | QQ 审批卡：协议硬挡、原生 markdown 判定、两条授权通道（允许/拒绝/超时/abort/卡片顶替）与设置页分流 |
| `test-qq-bind.mjs` | 20 | 扫码绑定状态机：二维码等待 / 凭据只经回调一次 / 失败与刷新 / 异步工厂 / 路由不泄露 appSecret / 状态路由只认 GET |
| `test-totp.mjs` | 43 | TOTP / HOTP（RFC 4226 + 6238 官方向量） |
| `test-totp-cli.mjs` | 14 | 终端绑定（secret / otpauth URI / 二维码） |
| `test-valve-assembly.mjs` | 27 | 三道阀门的契约字段（含「已删的薄包装不该再出现」）、装配顺序与依赖、网络判定口径（编码变体 / 云元数据 / 本机保留名 / 域名不误判）、**代理归属**（阀门接管传输层、工具不持有代理串）、工具阀一次性消费、传输层注册表 |
| `test-protocol-capabilities.mjs` | 43 | P2-1 ProtocolCapabilities：6 协议能力矩阵、config 派生能力、旧薄包装等价（officialMarkdownEnabled / shouldStream / reply-hints）、协议判断收口源码守卫 |
| `test-storage.mjs` | 40 | StorageService：根路径/subdir/file 路径语义与越界拒绝、readJson/writeJson（原子替换不残留 tmp）、appendJsonl、ensureDir/listDir/stat/removeFile/removeTree（withinRoot 拒绝越界）、imageCacheDir 净化、session/workspace.js 旧导出兼容 |
| `test-adapter-client.mjs` | 42 | AdapterClient：sendFrame/sendFrameAsync/call 封装与默认超时、语义动作名映射（getMessage/getLoginInfo/getGroupMessageHistory/uploadPrivateFile/deleteMessage 等）、onFrame/dispatchFrame 订阅分发与抛错隔离、旧裸函数注入包装、messaging-stack 帧分发接线 |
| `test-tool-registry.mjs` | 32 | ToolRegistry：TOOL_SPECS 声明表（顺序/条件/日志文案）、按声明挂载与 when/skipLog、disposer 逆序注销幂等、registerToolManaged 三条注册路径（ready/inject/fallback）、createTools 导出形状 |
| `test-route-registry.mjs` | 51 | HttpRouteRegistry：4 组 6 条路由声明表、guard 缺失 fail-closed 拒绝挂载、guard 统一包装与方法 405 文案、注册失败回滚与日志、disposer 逆序注销幂等、4 个 routes-*.js 行为/文案保持、readJsonBody |
| `test-services-split.mjs` | 53 | P1-5 拆分模块单测：shared/{errors,logger}、gateway/{route-kit,runtime/context,host-services,workspace-service,gate-edit,reply-probe,adapter-events,valve-wiring,notice-wiring,media-services,messaging-stack} 与 config 门面兼容 |
| `test-reply-context.mjs` | 55 | 引用上下文统一 API（R4）：探针参数（reply-probe 与 collectReplyContext 同口径）与缓存、同会话归属校验与并帧（被回复图片只记消息 id/数量，不存 URL/不自动识别）、引用块单行化防注入与截断、被回复图片隐藏提示（消息 id + `from/to_message_id` 引导走 `qq_history`）、本条消息图片文件/描述段；引用块纯构造（`buildQuotedReplyBlock`）与 `quote-context` 的 agent/pre-step 动态注入（snapshot 形态、闭合标签转义、去重、未消费登记清理、缺 `ctx.on` 返回 false） |
| `test-hot-reload.mjs` | 19 | 配置热更新接线（R5）：监听 loader/volatile-update、刷新配置/复核闸门/重排主动发言与清理、仅连接方式变化才先停旧适配器再 250ms 后起新（restarts 归零）、错误隔离与注册失败降级 |
| `test-observability.mjs` | 21 | 可观测状态（R5）：outbox 回执/在途统计、会话通知计数与在途（过滤 dedupeKey/正文/摘要）、回合队列计数、列表截断与缺服务/抛错降级；qqbot status 新增 outbox/notices/queue 且既有 JSON 形状兼容 |
| `test-composition.mjs` | 20 | 组合根基础装配（R6）：state 初始形状、uid、transportKey 只认连接字段、currentAdapterPath、stickerGate、废弃配置清理调度（挂起去重/失败记日志）、node 路径解析 |

**手动联调**（假 OneBot 端口用常见默认值，不用真 QQ 号）：

```sh
node test/mock-onebot.mjs --http-port 3000 --ws-port 3001
# 另开终端：伪造一条 @机器人的群消息
node -e "fetch('http://127.0.0.1:3000/__inject',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({message_type:'group',group_id:33333,user_id:22222,nickname:'小明',message:[{type:'at',data:{qq:'10000'}},{type:'text',data:{text:'你好'}}]})}).then(r=>r.json()).then(console.log)"
# 看它回了什么
node -e "fetch('http://127.0.0.1:3000/__sent').then(r=>r.json()).then(j=>console.log(JSON.stringify(j.messages,null,2)))"
```

> **文档里的测试数必须自洽**：改测试就同步本表、README 顶部的 `tests` 徽章与「更多文档」里那一行、以及 `AI-DISCLOSURE.md` 的验证情况。正文里别再手写第二份数字（写一次就会过期一次）。数字以可解析 `@deepseek-ai/dsh-tools` 的环境跑 `npm test` 的输出为准；裸克隆里 `test-plugin` / `test-admin` / `test-imagegen` 会少跑依赖宿主的段落（由 `SUITE_BASELINE_SKIPPED` 单独登记下限），总数随之变少。跳过项按 `[SKIP]` 单列，不计入通过数；设 `DSH_TOOLS_DISABLE=1` 可以在这台机器上模拟裸克隆（否则 `test/dsh-tools-link.mjs` 会把链接建回来，永远看不到跳过路径——CI 就是这么红的）。

<a id="完整配置参考"></a>
## 3. 完整配置参考

### 新增配置项时改哪几处

同一项配置会出现在几个地方，漏一处不会加载期报错，所以列成必做项：

1. **默认值**：归属工具/阀门的加在 `lib/<能力目录>/*-conf.json` 的 `defaults`；不归属的（传输/消息/网关/会话等）加在 `lib/core-conf.json`（`"group": "core"`，字段直接摊在配置树顶层）。schema 的 `.default()` 用 `defaultsOf('组名')` / `defaultsOf('core').路径` 引用它，**不要再写一遍字面量**——写了就会遮蔽 JSON，改 JSON 不再生效。
2. **schema**：`lib/config.js` 的 `Config`：字段类型、`volatile()`、描述。核心组的值只在 `lib/core-conf.json` 里，schema 只引用。
3. **设置页**：`lib/<能力目录>/*-set.json`（或核心的 `lib/settings-core-set.json`）加字段：`path` / `label` / `tab` / `subtab` / 可选 `priority`。

   **要做一张卡片？只改 JSON**（带按钮的卡片还需要控件提供对应 `actions` 实现）：写一条 `kind: "card"`（壳字段通常是配置键本身；纯锚点才加 `virtual: true`，
   它只是外壳锚点），卡的标题/副标题/徽标/开关/高级设置/按钮/提示全部在 `card` 对象里声明；
   卡里的字段写 `in: "<card.id>"`（或自己起的组名，配 `card.body` / `card.advanced` 的槽位）。
   `lib/client/settings.js` 里只有一份通用 `renderCard`，不需要为每张卡写 `renderXxxCard`。
   只有引入**全新控件**（一类前端实现，如排序表 / 运行状态）时才动前端：在 `WIDGETS` 表里注册
   `render`（必填）以及可选的 `summary` / `badge` / `enabled` / `actions`。

   **数字字段写一份 `num`**：`{ mode: "slider"|"plain"|"digits", min, max, step, unit, display }`。
   概率、比例这类 0 到 1 的值用 `display: { scale: 100, suffix: "%", decimals: 0 }` 在界面上
   以百分比呈现（存储值不变）。老的平铺写法（`slider: true` / `digitsOnly: true` / `min` …）
   仍然有效，服务端会推导成同一份 `num`，但新加的字段请直接写 `num`。

跑 `node test/test-config.mjs`：`DEFAULTS` 与 `new Config({})` 现在**逐叶子双向比对**（嵌套也能抓），任何一边改了另一边没跟上都会红；`path` 落不到 schema、组不存在、标签页不存在也会红。

下面是全部字段与默认值（等价于「设置页什么都不改」的状态）。落点是 profile 的 `cordis.patch.yml`，**不要改包内的同名文件**。

```yaml
- id: dsh-qq-bot
  name: '@sputnikzaychik/dsh-qq-bot'
  config:
    adapterPath: ''
    nodePath: ''
    protocol: "onebot11"   # onebot11 | onebot12 | satori | milky | qq-official
    mode: "forward"   # forward | reverse（仅 onebot11/12）
    onebot:
      wsUrl: "ws://127.0.0.1:3001"   # mode=forward 用
      listen: "0.0.0.0:6199"   # mode=reverse 用
      httpUrl: "http://127.0.0.1:3000"   # 留空则改用 WS action 发消息
      accessToken: ''
    protocols:
      onebot12:
        wsUrl: "ws://127.0.0.1:3001"
        httpUrl: "http://127.0.0.1:3000"
        listen: "0.0.0.0:6199"
        accessToken: ''
        mode: "forward"
      satori:
        wsUrl: "ws://127.0.0.1:5140"
        httpUrl: "http://127.0.0.1:5140"
        token: ''
        platform: "qq"
        selfId: ''
      milky:
        wsUrl: "ws://127.0.0.1:3010/event"
        httpUrl: "http://127.0.0.1:3010"
        accessToken: ''
      qqOfficial:
        mode: "webhook"
        appId: ''
        appSecret: ''
        botSecret: ''
        selfId: ''            # 机器人自己的 QQ 号；留空则退化成「正文里有 @ 就响应」
        selfOpenId: ''        # 机器人自己的 openid（全量消息的 @ 判定用，逗号分隔可填多个）
        listen: "0.0.0.0:8443"
        path: "/qqbot"
        streaming: false      # 官方 v2 私聊流式（只在该协议支持时生效）
    group:
      enabled: true
      allow: []   # 群号白名单，空数组 = 所有群
      requireAt: true
    private:
      enabled: true
      allow: []   # 用户号白名单，空数组 = 所有人
    commandPrefix: ''   # 例如 '/ai'，空串 = 不限制
    reply:
      maxChars: 1200
      ackAfterMs: 8000   # 慢回合先回 ackText；0 关闭
      ackText: "正在处理，请稍候…"
      firstTurnHint: "（提示：这是一次 QQ 聊天。请用简体中文、简洁自然的口语作答；不要输出 Markdown 表格，代码块保持简短。群聊里被 @ 或需要结合群内近期消息/图片作答时，主动调 qq_history 工具拉取聊天记录与图片。）"
      contextHeader: true   # 给消息加 "[QQ群 123 · 小明(22222)]" 前缀
      botReply: true   # 回复（引用）bot 的消息也算 @
      interim: true   # 中间发言：长回合里先说的那几句单独发（不引用、不 @）
      interimMaxPerTurn: 4   # 每回合最多几条（0 = 关）
      interimMinGapMs: 2500   # 两条之间最短间隔
      bubbleSplit: true   # 按空行把回复拆成 2–3 个气泡（代码块/表格/列表/标题/引用块不拆）
      bubbleGapMinMs: 500   # 气泡之间最短延迟
      bubbleGapMaxMs: 10000   # 气泡之间最长延迟；每段之间在这个区间里随机取
      officialMarkdown: true   # 官方协议下用 msg_type=2 发 markdown（只对 qq-official 生效；发送失败自动回退纯文本）
      stylePrompt: "…"   # 输出风格提示：挂成 agent 级系统提示（只影响本插件的 QQ 会话）；留空即不注入
      imageHint: "…"   # 图片提示：按需动态注入（仅带图步骤经 agent/pre-step 追加一次 snapshot 消息，纯文字回合零注入；读当前配置热更新）；留空即不注入
    limits:
      perMinute: 20   # 每个（会话, 用户）每分钟最多驱动几个回合（防刷额度；超了回一句提示）
      queueMax: 5   # 同一会话最多排几个待处理回合（超了直接拒收，不排队）
      maxChars: 4000   # 单条消息正文上限（超出截断，避免几十 KB 整段进提示词）
    auth:
      owners: []   # 拥有者：全权限 + 永久授权
      superAdmins: []   # 高级管理员：群管理权限，不能永久授权
      ownerPreset: ''   # 填了才把拥有者/非拥有者分成两条会话（仅人格分离）
      guestPreset: ''   # 非拥有者用的 preset（仅人格分离，不是安全边界）
      grantTtlMinutes: 60
      grantMaxTtlMinutes: 1440
      guestToolAllow: ["qqgroup", "qq_websearch", "qq_webfetch", "qq_imgsearch", "qq_history", "qq_sticker"]   # 访客仍可用的工具白名单（qqbot / qqconfig / qq_draw 只给拥有者；不放 moli_fetch）
      guestDshTools: false   # 是否允许访客用 DSH 内部工具（默认否）
      ownerSettings: true
      ownerSettingsMaxPerHour: 6
      ownerSettingsMaxPerDay: 30
    admin:
      enabled: true
      manageGroups: []   # 可管理的群；空 = 回退用 group.allow
      requireGroupAdmin: true
      prefix: "/"
      dryRun: false   # true = 只回复将执行什么
      allowConsole: false   # 允许 Web UI 会话直接调用管理工具
    moli:
      enabled: false   # qq_webfetch 改用 Moli 引擎渲染；需引擎就绪（设置页卡片检测，dsh-moli 只负责装引擎）
      exePath: ''      # 留空 = 自动探测 ~/.local/bin/moli 与 PATH
      proxy: ''        # 留空 = 透传 webSearch.proxy
      defaultTimeoutMs: 30000   # 对应 moli 的 -t
      maxChars: 200000          # 单次输出上限（超出按头尾省略）
      insecureTls: true         # 跳过 TLS 证书校验（默认开）：关掉后自签名证书 / 网关 TLS 拦截 / CRL 取不到都会让渲染失败
      guardProxy: true          # 内网防护：moli 全部流量（重定向 / 子资源 / 页面 JS）先过本地校验代理；确定是内网才拒（403），
                                # 本机解析不了的域名交给上游代理解析，连接类失败回 502
      allowGuest: true          # 允许访客（群聊 / 别人的私聊）触发渲染；关掉后只有拥有者私聊可用，访客退回普通抓取
      rateLimitPerMin: 5        # 每个会话每分钟最多渲染几次（0 = 不限；普通抓取不受限）
      maxConcurrentRenders: 2   # 全局同时最多几个渲染在跑（跨会话，0 = 不限；超出的直接返回忙，不排队）
    approval:
      enabled: true   # 把 dsh 的审批弹窗转成 QQ 私聊按钮卡（只对 qq-official 生效；关掉 = 只在网页弹）
      seconds: 120   # 审批卡有效期（30–600 秒），超时按取消处理（fail-closed）
    sendFile:
      enabled: true                # 启用 qq_send_file（只对 qq-official 生效，仅拥有者可用）
      restrictPaths: true          # 只允许会话工作区 + extraRoots；关掉 = 允许发全盘
      extraRoots: []               # 额外允许发送的目录（绝对路径）
      maxBytes: 20971520           # 单文件上限（官方 /files 直传上限 20MB）
      askOutsideWhitelist: true    # 白名单外发审批卡；false = 一律拒绝
      scanSecrets: true            # 内容像凭证/私钥/卡密 → 即使在工作区内也要审批
      maskedFallbackOnReject: true # 拒绝后改发脱敏副本到主人私聊（原文不发）
    flowAuth:
      enabled: false   # 流程授权总开关（子代理/队友/工作流需私聊动态码）
      totpSecret: ''   # base32；node lib/valve/security/totp-cli.mjs enroll 生成后粘过来（不经 QQ）
      enrolledAt: 0   # 0 = 未确认绑定；>0 后设置页不再展示二维码
      qqApproval: true   # 官方协议：流程授权也走「允许一次 / 拒绝」按钮卡（不用动态码）
      approvalSeconds: 90   # 授权卡有效期（30–600 秒），超时作废、不签授权
      grantTtlSeconds: 30
      maxAttempts: 5
      lockoutMinutes: 15
      gatedTools: ["subagent", "subagent_fork", "spawn_teammate", "workflow", "moli_fetch"]   # 要过闸门的工具名
      gateEditCode: ""   # 改上面这份名单时一次性填的 6 位码（GUI「闸门区」填；校验后插件清空，不落盘）
      recoveryHashes: []
      recoverySalt: ''
    flow:
      deliver: "private"   # 产物流向：private | group:<群号> | none
      maxBytes: 20971520
      maxFiles: 40
      skipHidden: true
    session:
      fixedName: true   # 新会话名固定为 群聊_<群号> / 私聊_<QQ号>
    perChatSession: true   # true = 每个 QQ 会话一条 DSH 会话
    agentPreset: ''   # '' = 部署默认 preset；可填 standard / ptc / minimal / cordis 或自定义 id
    restart:
      baseMs: 1000
      maxMs: 30000
    logAdapterFrames: false
    vision:
      enabled: true
      provider: ''   # 识图 provider（与 model 都留空 = 复用会话模型，图片当附件直接进会话）
      model: ''   # 识图模型 id（填了则先识别成文字再并入回复；须声明 input: [text, image]）
      # 两条路径共用：附件名/落盘名 = 内容 sha1 前 16 位 + 扩展名；正文 [图片] 占位符会换成 [图片<文件名>]
      maxImages: 3   # 本条消息自动识图最多送入几张图（被回复消息图片由 qq_history 按需拉取）
      downloadTimeoutMs: 10000
    webSearch:
      # 搜索后端优先级：从上到下依次尝试，未注册 / 不可用 / 失败 / 整批无简介就降级到下一个。
      # 可填内置占位 dsh-qq-bot-free（免 Key 多引擎）与任意已注册的 web provider id。
      order:
        - deepseek-search-api   # DeepSeek Search API（凭据：官方 key 优先、DSH 登录账号兜底，由 provider 自己选）
        - zhipu-web-search-prime  # 智谱 GLM 搜索（装了对应插件才会注册，没装静默跳过）
        - dsh-qq-bot-free       # 免 Key 多引擎兜底
      perQuery: 0   # 单条查询最多几条来源；0 = 不截断（沿用后端自己的默认）
      proxy: ''   # http://host:port；留空直连；免 Key 多引擎的请求都走它
      tavilyKey: <secret>   # Tavily API Key（只写字段，仿 imgSearch.saucenaoKey）；留空 = 只读环境变量 TAVILY_API_KEY
      # 没有 baseUrl / apiKeyEnv：端点与凭据由 provider 自己管，本插件不填、也不回退
    imgSearch:
      enabled: true
      maxResults: 5
      saucenaoKey: ''   # SauceNAO API key；留空不启用该引擎
      weightedShuffle: false   # 有代理时按体量权重随机重排引擎顺序
    history:
      scopeMessages: 5        # 未指定范围时的识图窗口：触发消息往前多少条
      imageLimit: 3           # 未指定 image_limit / 范围时的默认识图张数
      maxCount: 50            # qq_history 单次最多拉取消息条数（1–200）
      maxImagesPerCall: 20    # qq_history 单次最多识别图片张数的硬上限（1–50；模型 image_limit 只能少不能超）
    proactive:
      enabled: false
      groups: []   # 生效群号；留空 = 不启用
      intervalMinutes: 60
      windowMessages: 30
      minNewMessages: 6
      quietHours: ["23:00-08:00"]
      maxPerHour: 2
      maxPerDay: 8
      minGapMinutes: 15
      eventGuard: true
      staleMinutes: 15
      topicCooldownMinutes: 120
      provider: ''   # 留空 = 跟随群会话模型（零密钥）
      model: ''
      speakProvider: ''
      speakModel: ''   # 填了才启用两段式（判断 / 发言分用两个模型）
      idleTimeoutMs: 180000   # 主动回合最长等多久；超时就放弃并取消残留回合（0 = 不限）
      timeoutMs: 60000
      maxChars: 120
      interests: ''
      persona: ''
      dryRun: false   # 演练：只记日志不发送
      verbose: false
    imageGen:
      enabled: false
      baseUrl: ''   # OpenAI 兼容，例 https://api.example.com/v1
      apiKeyEnv: "IMAGE_API_KEY"
      apiKey: ''   # 只写字段；留空则读 apiKeyEnv
      model: "seedream-5.0-lite"
      size: "1024x1024"
      timeoutMs: 180000
      maxAttempts: 4
      retryIntervalMs: 5000
      poll: true
      pollIntervalMs: 5000
      maxPolls: 30
    sticker:
      enabled: true    # 表情包图库：目录 + index.json 索引 + AI 自动打标
      dir: ''          # 留空 = QQ_msg/sticker；相对路径按 QQ_msg 解析
      autoTag: true    # 首次使用 / 文件内容变动（哈希比对）时只给变动的图重新打标
      gifCompat: false # GIF 兼容模式：false=原样发 GIF；true=本地解首帧转 PNG 再发
      provider: ''     # 打标 provider（留空 = 跟随 vision.provider；两者都留空 = 跟随会话模型）
      model: ''        # 打标模型（留空 = 跟随 vision.model；两者都留空 = 跟随会话模型；必须是能看图的模型）
      maxPerRun: 40    # 一次重建最多打标几张（超出的留到下次）
      timeoutMs: 60000 # 单张打标超时
      # —— 发送闸门（治「每轮对话都配图」）——
      chance: 0.3        # 主动配图概率（0–1）：模型自己想配时按这个概率发；用户明确要求不受限
      maxPerHour: 6      # 同一群每小时最多几张（含用户明确要求的），0 = 不限
      dupTTLHours: 24    # 同一张图多少小时内不重复发（用户明确要求时不受限），0 = 关
      # —— 偷表情包（默认关）——
      collect: false          # 自动把群里/私聊收到的表情包收进图库
      collectMaxMb: 2         # 单张收图上限（MB，0.1–10）
      collectMaxCount: 100    # 图库上限（张），满了不再收
      collectAutoTrim: false  # 到上限自动删最早的，腾位置给新图
      collectChance: 0.3      # 看到表情包时实际收下的概率（0–1）
    persona:
      enabled: false   # 自定义人格：每个新会话第一轮附一次
      name: ''
      text: ''
    agentPresetCustom: ''   # 非空时优先于 agentPreset
```

- **volatile 字段**（设置页可编辑的那些）改动即时生效，会触发 `loader/volatile-update`；连接类字段（`protocol` / `mode` / 各协议连接参数）改动会重启适配器。
- `onebot.accessToken` / `flowAuth.totpSecret` / `flowAuth.recoverySalt` / `imageGen.apiKey` / `imgSearch.saucenaoKey` 是 `role('secret')`：**只写**，不下发到浏览器，空值不会覆盖已有值。
- 本插件只认自己那一行：改配置形成的残留键会被自动清理（见 ARCHITECTURE.md「废弃配置自动清理」）。

<a id="工具细节"></a>
## 4. 工具细节

插件共定义 11 个工具（OneBot 11 下注册 10 个，`qq_send_file` 仅 QQ 官方），访客只能看到 `auth.guestToolAllow` 里的。工具之间共用同一套权限判定（见 README「权限与指令」）。

工具描述是**零成本引导位**：`description` 每轮请求都会随 schema 下发，所以「什么时候该主动用」直接写在描述里
（`qq_sticker` 是最早这么写的一个：合适就主动挑一张发出去）。这样不用往会话提示词里塞东西，也不会因为
不同 preset 的人格提示词不同而失效。新增工具时请把触发条件写进描述，而不是只罗列能力。

### qqbot

- `{action:'status'}` —— 连接状态、模式、适配器 pid/端口、各会话回合数、统计计数、当前 DSH 运行时版本。
- `{action:'send', message_type:'group'|'private', target_id:'123', text, image?}` —— 主动发一条消息；`image` 是本地绝对路径（**只允许 `<QQ_msg>/qq-images` 目录内**），插件转 base64 与文本一起发。
- `{action:'interrupt', conversation:'group-123'|'all'}` —— 中断正在跑的回合。

### qq_websearch

`{query, per_query?}` → `{ok, count, sources, text}`。

后端按 `webSearch.order` 的优先级列表依次尝试：
每一项要么是 `ctx.web` 注册表里的 search provider（`deepseek-search-api` / `zhipu-web-search-prime` …），
要么是内置占位 `dsh-qq-bot-free`（免 Key 多引擎：Tavily → DuckDuckGo（html→lite，串行 + 限流记忆）
→ Yandex / Bing / Wikipedia 并发兜底、聚合去重）。

本模块**不自带 DeepSeek / 智谱的 HTTP 实现**：这两个后端的能力（端点、凭据、以及「先官方 key、
后 DSH 登录账号」的选源顺序）全在 provider 里，本插件只是按 id 去注册表取用。注册表里没有就是
「未注册」——跳过，**不回退到自建实现**。

降级语义：未注册 / `available()` 为假 → 静默跳过不记失败；调用失败 → 记归因继续下一个；
**成功但整批结果没有简介**（snippet 覆盖率 < 0.5）→ 记为回落候选继续试，
全部后端都无简介时回落到候选（绝不比不加闸门更差）；全部失败才抛错，且错误里聚合每个后端的归因；
全部无结果且无真实失败 → 空数组。用户取消时立即停止并把取消原样抛出，不继续降级。

`per_query` 覆盖 `webSearch.perQuery`（0 = 不截断）。免 Key 多引擎的请求都走 `webSearch.proxy`（非空时 HTTP CONNECT 隧道 + TLS）。

**日志里三类事件分开记**（前缀 `[dsh-qq-bot]`）：

| 事件 | 例子 | 含义 |
| --- | --- | --- |
| 跳过 | `后端跳过：DeepSeek Search API 未注册，跳过` | 注册表里没有这个 provider |
| 跳过 | `后端跳过：… 报告不可用（凭据缺失 / 端点无效 / 配置非法），跳过` | `available() === false` |
| 降级 | `后端降级：… 返回 N 条但整批没有简介，继续尝试下一个` | 成功但没摘要 |
| 失败 | `后端失败：… 余额不足 — …` | **官方 key 没余额**（HTTP 402 / Insufficient Balance） |
| 失败 | `后端失败：… 凭据无效 / 未登录 — …` | 401 / 403 / invalid api key |
| 失败 | `后端失败：… 被限流 — …` · `凭据缺失` · `后端不可用` · `调用失败` | 其余分类 |

**「余额不足」必须与「凭据缺失」分成两句话**：前者是「配好了但没钱，去充值」，后者是「没配或配错，
去填 key / 重新登录」。分类器是 `classifySearchError()`（`lib/tools/websearch.js`），
`qq_websearch` 对这几类也**跳过重试**（等 500ms 不会让 402 变成 200）。

DeepSeek 只有 **Search API** 一条检索后端（`deepseek-search-api`），凭据「官方 key 优先、
DSH 登录账号兜底」由 provider 自己选。其它已注册的 provider（如智谱）按 id 加进 `webSearch.order`
即可接入，本插件不内置任何第三方实现。
Tavily 的 key 与 SauceNAO 同一套写法：设置页里是只写字段（`webSearch.tavilyKey`，落 profile 配置），
填了就用它，留空才读环境变量 / 凭据文件里的 `TAVILY_API_KEY`。

### qq_webfetch

`{url, max_chars?}` → 抓公网网页原文；抓取前校验目标为公网 IP，内网 / 回环 / 私有地址一律拒绝（防经代理扫内网）。`moli.enabled` 时改用无头浏览器渲染（可抓 SPA），未检测到引擎时返回 `moliUnavailable` 明确报错，**不回退**普通抓取（要普通抓取请自己再调一次）；渲染失败会区分「被内网防护拦下 / 上游代理不可达 / 目标 4xx-5xx / 没拿到内容」四种文案。

### qq_imgsearch

`{url | file, max_results?, kind?}` → `{ok, count, sources, via, text}`。

- 本地文件：先上传图床（zixiaoyun / scdn / uguu 按质量加权随机，依次试到成功）拿公网 URL 再反搜；上传失败直接文件传 TraceMoe。`file` 限 `qq-images` 目录内。
- 引擎顺序：无代理按可用性（TraceMoe → IQDB → SauceNAO（有 key）→ Soutubot）；有代理放开全部按体量（Yandex → Tineye → Copyseeker → SauceNAO → Soutubot → IQDB → TraceMoe），`weightedShuffle` 时按权重随机重排。
- `kind=comic`：漫画截图优先 Soutubot → SauceNAO → IQDB → TraceMoe；配合 `file` 时不上图床。

实测（2026-10）：直连可用 TraceMoe / IQDB / Soutubot；代理可用 Copyseeker / Yandex / Tineye（新图未收录时为 0 条）；SauceNAO 需 key；ascii2d / anime_trace / bing / google_lens / ehentai 不可用。

### qq_history

`{group_id?, peer_id?, user_id?, count?, before_seq?, with_images?, from_message_id?, to_message_id?, image_limit?}` → 聊天记录（`message_id` / 时间 / 说话人 / 文本 / 图片）。

- 当前群或当前私聊直读；**跨群**要「拥有者 / 高级管理员」，或「本人是该群管理员且该群在可管理范围」；别人的私聊只有拥有者 / 高级管理员能读。
- 分页：`before_seq` 传上一页最旧的 `message_id`，返回的 `next_before` 是下一页游标。
- 条数：`count` 默认 20，硬上限由 `history.maxCount`（默认 50，可配 1–200）控制，超过按上限截断。
- 识图：默认锚定「触发本条回复的那条消息」往前 `history.scopeMessages` 条、最多 `history.imageLimit` 张；也可用 `from_message_id` / `to_message_id`（含端点，端点须在本次拉取到的历史里）指定聊天记录区间，拉取该区间内的图片（指定范围且未传 `image_limit` 时默认按 `history.maxImagesPerCall` 硬上限）。`image_limit` 可让模型在单次硬上限 `history.maxImagesPerCall`（默认 20，可配 1–50）内少拉，不能超过；每次调用分别计数，单回合多轮调用不累计封顶。被回复消息带图时不会自动识别：引用隐藏上下文会给出被回复消息 id 与图片数，模型用 `from_message_id`/`to_message_id` 指定该消息 id 调 `qq_history` 查看。
- 文件：下载的原图写入 `<QQ_msg>/qq-images/<会话id>/`，普通回合与主动发言通知回合结算时删除（超时/异常回合由定期 sweep 兜底）。

### qq_draw

`{prompt, model?, size?, reference?, caption?, send?}`：`send` 默认 true，直接画成 QQ 图片段发到当前会话。失败策略：429 / 5xx / 网络错 / 空结果按 `retryIntervalMs` 重试到 `maxAttempts`；4xx 直接报错不重试。响应是 `task_id` 时按 `pollIntervalMs` 轮询（依次试 `/images/generations/<id>`、`/images/tasks/<id>`、`/tasks/<id>`），最多 `maxPolls` 次。图片落盘 `<QQ_msg>/qq-images/gen/`。

接口约定：OpenAI 兼容 `POST <baseUrl>/images/generations`，请求体 `{model, prompt, n:1, size?, image?}`，返回 `data[0].url` 或 `data[0].b64_json`。

### qq_sticker

表情包图库（`lib/tools/sticker.js`，目录默认 `<QQ_msg>/sticker`）：

- `{action:'list'}` —— 目录、张数、系列、已标记 / 待标记、打标模型、后台任务进度。
- `{action:'search', query?, series?, limit?}` —— 按标签 / 描述 / 文件名 / 系列找图，返回 `id`（即索引里的相对路径）、标签、描述、绝对路径。
- `{action:'send', id?|query?, series?}` —— 把选中的一张发进**当前会话**（目标由 `resolveStickerTarget` 从 `entry.key`/发言人推出来，不接受外部指定的群号，所以不能拿它往别的群灌图）。
- `{action:'rebuild', tag?}` —— 扫目录重建索引（**仅拥有者**；Web UI 要开 `admin.allowConsole`），`tag:false` 只算哈希不打标。

索引约定：`<dir>/index.json`，`items[]` 每项 `{file, series, sha1, size, mtimeMs, tags, desc, taggedAt, tagModel, tagFailedAt?}`。重建是**增量**的：先比 `size+mtime` 跳过没变的文件，可疑的才算 sha1，哈希相同视为没变；只有真变了或新文件才清空标签重新打标。

**改名 / 移动 / 复制不丢标签**：目录就是库，用户随时会在磁盘上整理（改名、换系列子目录、复制一份），路径一变旧记录就找不到了。所以重建时会额外建一张 `sha1 → 已打标记录` 的内容认领表：某个路径在旧索引里不存在、但它的 sha1 能对上一条已打标的记录时，直接继承 `tags / desc / taggedAt / tagModel / addedAt`（`series` 按新路径重算），计入报告的 `moved`（「认领」）。只在**路径此前不存在**时认领——同路径换了内容仍按真变动重新打标；`tagFailedAt` 不继承，挪过位置的图会重新获得一次打标机会。打标走 `ctx.llm.stream` + `ctx.attachments.saveImage`（与识图同一条路），provider/model 取 `sticker.provider/model`，留空跟随 `vision.*`，两者都留空跟随会话模型；每次最多打 `sticker.maxPerRun` 张，每打一张就落盘，失败记 `tagFailedAt`（10 分钟内自动流程不重试）。

送去模型前的 `visionPayload(buf, relPath, {gifCompat})` **只看真实内容**（`sniffImage`），不信扩展名：`.gif` 里装 JPEG 的按 JPEG 发；真 GIF 默认原样发（`image/gif`），`sticker.gifCompat: true` 时先 `gifFirstFrameToPng` 解首帧（纯 JS：GIF LZW 解码 + 手写 PNG 编码）。单张上限 `MAX_FILE_BYTES = 10 MB`，超了直接跳过不进索引。

HTTP：`GET /dsh-qq-bot/sticker` 读状态、`POST /dsh-qq-bot/sticker/rebuild`（`{mode:'tag'|'index'}`）起后台任务——设置页卡片靠这两条显示进度。

发送闸门（`lib/tools/sticker-gate.js`，状态只在内存）：`send` 会先过三道判定——**概率**（`sticker.chance`，`random()<chance` 才发）、**每群每小时上限**（`maxPerHour`，`force` 也受它限制）、**同图去重**（`dupTTLHours`）。用户明确要求发表情时传 `force: true`，跳过概率与去重（上限仍生效，防刷屏）。发送方式随机：`pickStickerSendStyle()` 决定「图文合并一条」还是「先图后字两条」，返回里带 `style` 字段。

### qqauth

只在拥有者私聊可用（`flowAuth.enabled` 关着时直接拒绝）：`{action:'request', purpose?}` 申请一次授权、`{action:'status'}` 看开关 / 绑定状态 / 待授权与未用授权（不打印密钥）。

### qq_send_file

**仅 QQ 官方协议 + 仅拥有者**。`{file_path, target?, name?}` 把服务器上的文件发到 QQ：
图片走图片通道，其余走 `upload_group_file` / `upload_private_file`（`/files` 换 `file_info` +
`msg_type=7`）。默认目标是**拥有者私聊**（群里要的也不落群）；显式 `target: group:<id>` 才往群发。

四道闸：协议（非官方不注册 + 运行时再判）、拥有者、路径（会话 cwd + `sendFile.extraRoots`，
realpath 后比边界）、内容（`shared/secret-scan.js` 扫凭证/私钥/卡密；媒体按魔数放行，超 2MB 的
非媒体强制审批）。工作区外或内容敏感时走 dsh 的 `approval.request`，官方协议下由审批卡转私聊；
拒绝/超时/审批服务不可用都不发。判定层在 `tools/send-file.js`，单测见 `test-qq-send-file.mjs`。

### qqgroup

见 README 的权限表。工具路径的授权依据是「当前会话最近一条消息是否来自管理员白名单」——群里普通成员没法靠一句话驱动管理动作，这是提示注入的主要防线。

### qqconfig

拥有者私聊里改设置：`show` / `propose` / `apply` / `cancel`。`propose` 只校验不写盘并返回一次性确认码（TTL 5 分钟，绑定 owner + path + value + revision）；`apply` 前复核 revision，走 `ctx.settings.update`（schema 校验 + 原子写 + 热重载），本模块不手改 YAML。限流每小时 6 次 / 每天 30 次，审计写 `QQ_msg/qqbot-config-audit.jsonl`。总开关 `auth.ownerSettings`。

### web_fetch（DSH 自带）

仍然注册，但**已从访客默认白名单移除**：访客抓网页请用 `qq_webfetch`。拥有者不受白名单限制。

### 人格

两条路互不冲突：**自定义人格**（`persona.*`，每个新会话第一轮附一次设定，零额外 token）与**整档 preset**（`agentPreset` / `agentPresetCustom`，换的不只是人格还有工具面）。

三个 preset 字段（`agentPresetCustom` / `auth.ownerPreset` / `auth.guestPreset`）都在设置页「高级 → 会话与排错」，标了「如果你不知道你在做什么，最好别动这个」：它们只决定人格与工具面偏好，**不是安全边界**（边界是访客工具白名单与流程授权）。用户加装了不影响安全的第三方扩展插件、又没进任何 preset 时，正确的用法是在 DSH 里自建一个 preset、把这些插件行加进它的 `plugins`，再把 id 填到 `agentPresetCustom`（或分流的两个字段）——而不是去放宽白名单。

## 5. 主动发言（细节）

默认关闭，只有 `enabled: true` **且** `groups` 显式列了群号才生效。流程：按 `intervalMinutes` 看一次群里最近 `windowMessages` 条 → 频率 / 时段 / 新消息量闸门 → 模型判断要不要接、接什么 → 文本校验（长度、链接、@、重复）→ 发送或安静待着。

- **两段式（可选）**：`speakProvider` 与 `speakModel` **必须成对填**才启用（provider 留空 = 与判断阶段相同，此时发言模型自动跟随判断模型，设置页不给单独设）。判断阶段**只出 JSON**（`{speak, topic}`），正文由被触发的那个 agent 回合自己写——本插件不再「先校验正文再发送」，所以也没有回退正文、没有 `speakFallback`、没有多次重试。一次判断 + 一个回合，就是全部成本。
- **超时保护**：`proactive.idleTimeoutMs`（默认 180000）限制主动回合最长占用时间。超时会放弃本次发言并 `agent.cancel({ kind: 'disposed' })` 取消残留回合——不取消的话那个回合会一直占住 `whenIdle()`，导致下一条用户消息被静默丢弃。设为 0 = 关闭上限（等于放弃这层保护）。
- **`eventGuard`（默认开）**：最新消息超过 `staleMinutes` 视为过错窗口；最新一条只是应答不插话；两个人来回说时视为他们的对话；同话题 `topicCooldownMinutes` 内不重复。
- 提示词有两道防编造约束（`topic` 只能来自聊天记录、发言阶段只用记录里的信息），但模型编造是概率性的，只能压低不能消除。
- `dryRun: true` 只记日志，先观察再开。
- **人设来源（三级）**：`proactive.persona`（设置页「主动发言 → 人设」，填了就用它）→
  宿主求值的人格段（调 `ctx.systemPrompt.assemble({ agent })` 取 `soul:persona`，
  即 dsh-soul-md 按「会话指定 → 工作区 → 默认卡」求值后的文本）→ `config.persona`
  （插件自己的「人格 → 身份设定」，原有回退）。三级都空就不加人格段。
  只取人格段、**不取记忆段**：短期上下文由群聊历史窗口提供，记忆几千字纯浪费 token。
  宿主没有 `systemPrompt` 服务 / 没有该段 / 求值报错 → 静默回退，不影响主动发言本身。
- **配表情包（图库可用时）**：判断阶段的 JSON 多一个可选字段 `sticker`（1–3 个中文关键词，
  由模型从聊天内容里给）。插件按关键词 `pick()` 挑一张，**随机**决定「图文合并成一条」还是
  「先图后字两条」（`pickStickerSendStyle`）；挑不到图 / 读文件失败 / 写适配器失败都退回纯文字。
  图库没开（`sticker.enabled`）就不向模型要关键词，不浪费 token。

## 6. 流程授权（细节）

`flowAuth.enabled` 打开后，QQ 会话里的原生编排工具（`subagent` / `subagent_fork` / `spawn_teammate` / `workflow`）与第三方抓取工具（`moli_fetch`）被同名遮蔽接管：拥有者私聊要过一次 6 位动态码，其它会话直接拿到「只能在拥有者私聊里驱动」的拒绝。DSH 里正常建的会话不受影响。

- 密钥导入**不走 QQ**：设置页「高级 → 流程授权 → 绑定二维码」就地生成 base32 密钥并画二维码，认证器扫码绑定；也可以用 `node lib/valve/security/totp-cli.mjs enroll` 在服务器上生成后粘贴。密钥只存 seed，不写日志。
- 授权窗口 `grantTtlSeconds`（默认 30 秒，最小 30）内 **1 次有效**，用掉即弃；连续错 `maxAttempts` 次锁 `lockoutMinutes` 分钟。
- 这一轮跑完把会话工作区里**本轮新增/改动**的文件打包回传（`flow.deliver`：`private` / `group:<群号>` / `none`），数量与体积受 `flow.maxFiles` / `flow.maxBytes` 限制；产物上传依赖协议端支持 `upload_private_file` / `upload_group_file`。
- **官方协议（`qq-official`）**：不走 TOTP 那两步，改成 `flowAuth.qqApproval` 的私聊按钮卡 —— 点「允许一次」即签一次性 grant（`approvalSeconds` 内有效），模型重试同一工具放行。dsh 自己的审批同理走 `approval.enabled` 的审批卡；两条通道的边界见 `docs/SECURITY.md`。
- **手机丢了**：`node lib/valve/security/totp-cli.mjs recovery` 打印盐、8 条一次性恢复码与哈希；把哈希与盐填进设置页，明文抄纸上。之后私聊发 `/auth XXXXX-XXXXX`（字母+数字，靠格式与 6 位动态码区分）。

`/flow` 指令（只认拥有者私聊）：

| 指令 | 作用 |
| --- | --- |
| `/flow ls` | 列出 `<QQ_msg>/flows/` 里的流程脚本（名字 / 标题 / 脚本 sha 前 8 位） |
| `/flow use <名字>` | 设为活动流程（下次授权带上这个名字） |
| `/flow off` | 取消活动流程 |
| `/flow rm <名字>` | 删除流程脚本与元数据 |
| `/flow auth [用途]` | 手动发起一次授权请求 |
| `/flow reset` | 清空待授权请求与未用授权 |
| `/flow unbind <6位动态码>` | 解绑（必须交一码，光发 `/flow unbind` 不解绑） |

流程脚本是"下次跑什么"的任务书，**插件不执行它**：执行仍由模型用 `workflow` / `spawn_teammate` 完成。

## 7. 跨对话检索

- **QQ 层：`qq_history`** —— 只读，权限见工具细节。
- **会话层：DSH 的 `session_search` 系列**（`@deepseek-ai/dsh-tool-session-query` 的 5 个只读工具）。授权规则是「目标会话的 cwd 与调用方完全一致」，QQ 的每个会话都落在同一个 `QQ_msg` 工作区，所以彼此可检索。在专属 preset 里挂一行即可：

```yaml
- id: preset-qq
  name: "@deepseek-ai/dsh-agent-preset"
  config:
    id: qq
    plugins:
      - id: tool-session-query
        name: "@deepseek-ai/dsh-tool-session-query"
        # 可选：maxSearchResults / searchTimeoutMs
```

  不挂就没有这 5 个工具，`qq_history` 的跨群读取不受影响。

## 8. 文件清单

目录按关注点分层，阀门独立成模块、由组装根按优先级装起来（详见 `ARCHITECTURE.md`）。

| 文件 | 作用 |
| --- | --- |
| `lib/index.js` | 包入口**薄壳**：只转发到 `lib/gateway/plugin.js`（导出 `name` / `inject` / `Config` / `apply`） |
| `lib/assemble.js` | **组装根**：按 `STAGE` 表把三道阀门依次成型；`describeAssembly()` 给启动日志 |
| `lib/config.js` + `lib/config/*.js` | `Config` schema、`DEFAULTS`、深合并、volatile 还原、废弃键识别；`-conf.json` / `-set.json` 自动发现与三道护栏（P1-5 起 config.js 为门面，实现在 config/{constants,discover,templates,schema,merge}.js） |
| `lib/settings-page-set.json` | 设置页骨架：四个标签页与各自的二级标签（标签、提示语） |
| 各 `*-set.json` 的 `priority` / `tab` / `subtab` | 前者定同一标签页内的先后（升序，同值按文件路径，不写默认 500）；后两者是这份模板的字段默认落在哪个标签页，单条字段写了就覆盖 |
| `lib/settings-core-set.json` | 不属于任何工具/阀门的设置页字段（与 `lib/core-conf.json` 对称） |
| `tsconfig.json` / `lib/externals.d.ts` | 类型检查配置（`checkJs` + `noEmit`）与可选外部依赖的 ambient 声明 |
| **阀门层** | |
| `lib/valve/index.js` | 阀门注册表：有哪几道阀门、成型顺序、依赖关系（**调优先级只改这里**） |
| `lib/valve/network/` | 网络阀门：`index.js` 门面（能不能出站 / 代理语义）、`policy.js` 纯判定（公网/内网/钉地址）、`guard-proxy.js` 本地校验代理 |
| `lib/valve/security/` | 安全阀：`index.js` 门面 + `totp.js` `flow-auth.js` `flow-store.js` `history-auth.js` `owner-settings.js` `totp-cli.mjs` |
| `lib/valve/tool/` | 工具阀：`index.js` 门面（名单 / 拦截 / 改闸门要码）+ `gate-guard.js` |
| **网关层** | |
| `lib/gateway/plugin.js` | Cordis 插件主体（composition root）：P1-5 起拆出 runtime/context、host-services、workspace-service、gate-edit、adapter-events、valve-wiring、messaging-stack 等装配件；R6 再抽 composition.js，apply ≤300 行、只做装配与生命周期 |
| `lib/gateway/composition.js` / `reply-context.js` / `quote-context.js` / `observability.js` | 组合根基础装配（state/uid/transportKey/adapterPath/stickerGate/清理调度/node 路径）/ 引用上下文统一 API（探针缓存、并帧、引用块、图片附加段）/ 引用正文 agent/pre-step 动态上下文注入 / status 可观测快照（outbox·通知·队列计数，白名单投影） |
| `lib/gateway/turn-text.js` | 无状态回合文本工具（人格段 / 配置脱敏 / 昵称清洗 / 失败原因 / id 归一），P3 2.4 第一阶段搬出 |
| `lib/gateway/model-pick.js` | 模型选择：构建 `modelRouter` + `/model` 指令，依赖由插件注入 |
| `lib/gateway/proactive-surface.js` | 主动发言排程与确定性闸门：不再直调 LLM/拼 trigger，到点经 NoticeService 投递 active notice（P1-2 重写） |
| `lib/gateway/adapter-supervision.js` | 适配器监管：启动参数、子进程、写帧调度（小帧优先 / 大帧整帧不切分）、动作超时、重启退避（P3 2.4 第二阶段搬出） |
| `lib/gateway/routes-glue.js` | 扫码绑定 / 路由挂载接线（P3 2.4 第二阶段搬出） |
| `lib/gateway/flow-delivery.js` | 流程产物打包与投递（P3 2.4 第二阶段搬出） |
| `lib/gateway/inbound-limits.js` | 入站限制：限流窗口 / 队列深度 / 长度 / 提示去重（P3 2.4 第三阶段搬出） |
| `lib/gateway/auth-flow.js` | 授权与流程：私聊提示、动态码、`/auth` `/flow`、授权续跑（P3 2.4 第三阶段搬出） |
| `lib/gateway/artifact-collect.js` | 产物收集与打包：按 mtime 收新文件、异步 zip/tar（P3 2.4 第三阶段搬出） |
| `lib/gateway/vision.js` | 本条消息图片自动识图两条路径（provider/model 都留空 → 附件直传会话；至少填一项 → 下载后由视觉模型描述再并入）+ `qq_history` 按需识图（被回复消息图片不自动抓取，由引用上下文提示消息 id 走 `qq_history`）（P3 2.4 第三阶段搬出） |
| `lib/gateway/turn-runtime.js` | 回合运行时：acceptMessage（经 InboundPipeline）/ 提示词 / 中间发言 / runTurn / 行内占位符与 `[/br/]` 出站 / 图片清扫；extractReply 在 turn-runner |
| `lib/gateway/outbound.js` / `target.js` / `turn-runner.js` | 统一出站门面 / 目标与会话路由纯函数 / 常规回合执行器（用户回合 + 通知回合共用队列、guest 作用域、notice 投递） |
| `lib/gateway/admission/*.js` / `commands-registry.js` / `reply-media.js` / `reply-hints.js` / `image-hint-context.js` / `quote-context.js` | 入站准入 stage 管线 / 指令注册表 / 行内媒体登记 / 回复格式提示段 / 图片提示与引用正文 agent/pre-step 按需动态注入 |
| `lib/gateway/route-kit.js` / `adapter-client.js` / `runtime/context.js` / `host-services.js` 等 | HttpRouteRegistry（guard fail-closed）/ AdapterClient 语义动作 / RuntimeContext / P1-5 拆出的装配件 |
| `lib/gateway/index.js` | HTTP 路由统一挂载（`ROUTE_MOUNTS` 表 + webServer 就绪 + 逆序注销） |
| `lib/gateway/routes-bind.js` | 扫码绑定的两条具名路由 |
| `lib/gateway/routes-sticker.js` | 表情包图库：`GET /dsh-qq-bot/sticker`（状态）与 `POST /dsh-qq-bot/sticker/rebuild`（后台重建），响应不含配置值 |
| `lib/gateway/routes-defaults.js` / `routes-settings.js` | `GET /dsh-qq-bot/defaults`（默认值）与 `GET /dsh-qq-bot/settings`（设置页模板：标签页 + 字段）。都只回模板/常量，不含任何配置值 |
| `lib/gateway/commands.js` | `/auth` `/flow` 解析、拦截判定、产物输入归一 |
| **消息组装层** | |
| `lib/message/` | 纯函数与小工厂：`chunk.js` 分条、`stream.js` 流式桥、`interim.js` 中间发言、`segments.mjs` 统一段（冻结，`segmentsToText` 转发 codec）、`msgid-cache.js` 入站去重、`codec.js` 入站编解码（P0-2，R3 已接生产：turn-runtime 占位符标注、tools/runtime 历史摘要、proactive 摘要、segments `segmentsToText` 转发）、`outbound/`（信封 envelope / 行内占位符 placeholders / 能力表 capabilities / 翻译器 translator / 投递 outbox） |
| **工具层** | |
| `lib/tools/index.js` / `registry.js` / `runtime.js` / `defs/*.js` | 工具门面 / ToolRegistry（`TOOL_SPECS` 声明式表 + disposer）/ 公共前置（回合快照、registerToolManaged、Moli 闸等）/ 11 个工具定义（qqbot、qqconfig、qqgroup、qq_websearch、qq_webfetch、qq_imgsearch、qq_history、qq_draw、qq_sticker、qqauth、qq_send_file） |
| `lib/tools/` | `websearch.js` 组合搜索、`imgsearch.js` 反搜 + 图床、`imagegen.js` 生图、`moli.js` 引擎封装、`qr.js` 二维码编码器、`sticker.js` 表情包图库（扫描 / 哈希索引 / 自动打标）、`sticker-gate.js` 发送闸门、`send-file.js` 文件发送判定；同目录的 `*-conf.json`（默认值）/ `*-set.json`（设置页字段）归各自工具所有 |
| **会话层** | |
| `lib/session/session-service.js` / `manager.js` | SessionService（convos/entry 唯一 owner：路由/查找/回合作用域/flow 记账/引用收集——委托 gateway/reply-context.js——/访客闸）与兼容门面 manager.js |
| `lib/session/` | `turn-queue.js` 回合队列、`notice-service.js` + `notice-kinds.js` 会话通知与种类、`model-router.js` 模型选择、`workspace.js` 工作区门面（委托 StorageService）、`proactive.js` 主动发言纯逻辑、`session-archive.js` 归档召回 |
| **平台接口层** | |
| `lib/api/group-admin.js` | 群管理指令、三路权限、动态授权 |
| `lib/api/authority.js` | AuthorityService：owners/superAdmins、speakerOf、owner 私聊/调用判据与历史鉴权辅助唯一实现（P1-4） |
| `lib/api/group-actions.js` | 群管理动作表（动作 → 权限 + OneBot 请求构造），工具与指令共用 |
| `lib/api/qq-bind.js` | 官方 Bot 扫码绑定状态机 |
| **传输层** | |
| `lib/transport/index.js` | 协议名 -> 适配器路径注册表（新增协议只改这里） |
| `lib/transport/adapters/` | 协议适配器：onebot11 / onebot12 / satori / milky / qq-official / acid-uds（冻结区，零改动） |
| `lib/transport/bridge/` | 适配器共享层：手写 WebSocket、stdio 契约（`CONTRACT.md` 是写新适配器的入口） |
| `lib/transport/onebot-adapter.mjs` | 兼容入口（一行 import 到 `adapters/onebot11.mjs`） |
| **公共层** | |
| `lib/shared/http.js` | HTTP 传输机制：直连 / CONNECT 代理隧道 / 超时 / 体积上限（判定在 `valve/network/policy.js`） |
| `lib/shared/storage.js` | StorageService：QQ_msg 根路径与安全边界唯一归属、原子读写 / 追加 / 目录 / 删除（withinRoot 越界拒绝） |
| `lib/shared/errors.js` / `logger.js` | 唯一 `describeError` / 统一 `createLogger` 注入（默认 `[dsh-qq-bot]`） |
| `lib/shared/compat.js` | DSH 版本兼容自检（只维护两个常量；只面向 DSH 0.4+，timer 服务固定 `std:timer`） |
| `lib/shared/imagemeta.js` | 图像元信息：扩展名 ↔ mediaType、按真实内容嗅探格式（不信扩展名） |
| `lib/shared/gif.js` | GIF 解码（纯 JS）：调色板 / 透明索引 / 隔行 / 局部帧合成，第 N 帧 → RGBA，首帧 → PNG |
| `lib/shared/png.js` | 手写 PNG 编码器（RGBA / 8bit / 无滤波，只用 `zlib.deflateRawSync`） |
| `lib/shared/whitelist.js` | **白名单目录判定**（`resolveInsideDir` 同步 / `resolveInsideDirAsync` 异步）：realpath 后按路径分隔符比边界，**返回 real 路径供调用方读盘**（判定与读取必须是同一个串）。四处历史实现现已全部改用它，别再写第二份 |
| `lib/shared/protocol-capabilities.js` | **ProtocolCapabilities（P2-1）**：由 `protocol + config` 派生能力描述符，复用 `message/outbound/capabilities.js` 的 `capabilitiesFor` 事实表；统一 official-markdown / shouldStream / 按钮卡 / qq_send_file / 流式开关等协议判断（旧函数保留薄包装） |
| **浏览器侧** | |
| `lib/client/settings.js` | 客户端半边（手写 bundle）：插件面板里的设置区，**纯渲染器**——字段与标签页由 `GET /dsh-qq-bot/settings` 下发。**模块 id 与插槽 key 必须等于 npm 包名**，设置命名空间仍是条目 id |
| **其他** | |
| `cordis.patch.yml` | bundle 补丁：把插件插入 profile 组合树（`id` 固定，`name` 跟包名走） |
| `test/` | 80 个测试套件 + `mock-onebot.mjs`（零依赖 OneBot 11 模拟器）+ `dsh-tools-link.mjs`（给宿主编译期服务建临时链接） |
| `examples/dynamic-package-host.js` | 动态 Cordis Package 版（不装包也能在当前进程里试） |

## 9. 设计说明（踩过的坑）

### 权限边界里刻意不收紧的两处（2026-10-27 复审结论）

- **拥有者全权，不受 `admin.manageGroups` 约束**：`manageGroups` 是给「群管理员 / 动态授权」
  划范围的，拥有者本来就该能管任何群。要收紧得先定义「拥有者也不能越界的群范围」，
  那属于产品决策，不是漏洞——所以这里只记录，不改代码。
- **`qqbot status` 会回 `wsUrl` / `workspace` / 会话列表**：这不是 QQ 路径上的越权——QQ 会话里
  status 要求拥有者，非 QQ 会话（Web UI / 任务板 / 子代理）只放行这个只读动作，而能看到它的
  本来就是能操作这台机器的人。脱敏会直接降低排障效率，因此保持原样；`send` / `interrupt`
  这类外发动作仍然单独要 `admin.allowConsole`。

- **为什么中间要子进程？** 动态插件沙箱没有 `fetch` / `WebSocket` / `require`；用 `ctx.subprocess` 拉真 Node 进程、换行分隔 JSON 通信，协议层可独立测试，换 QQ 框架不影响插件。
- **为什么用 `sessionController` 建会话？** 直接 `agentLoop.create()` 建的 Agent 没装模型路由（首次请求必败）；`sessionController.create()` + `resolveAgent()` 才是官方组装路径。
- **为什么用 `whenIdle()` + `deriveMessages()` 取回复？** 回合串行排队，回合后会话日志最新一条有文本的 assistant 消息就是回复，比订阅流式事件简单稳。
- **访客工具闸为什么用 guard？** 拆会话破坏对话一致性；`restrict` 是静态过滤器需反复增删（工具面抖动还会多记 `request/header`）。`tools.guard` 注册一次、每次执行才求值：0 额外 token、单会话单历史；标志位必须在**串行回合内部**设置。
- **设置契约为什么跟 DSH 0.1.7 改？** 0.1.7 删了 `settings.register()`，改为读插件导出的 schemastery `Config`（可编辑字段必须 `.volatile()`）；volatile 变更不重挂插件，需监听 `loader/volatile-update` 自己刷新配置。
- **为什么动态 `import('@deepseek-ai/dsh-tools')`？** 它是 peerDependency，由 DSH 提供；动态 import + try/catch，包不在时桥接照样工作。
- **客户端为什么有两个 id？** DSH 的 client-modules 按 **npm 包名**索引模块行、插件面板也按包名派发配置区，而设置命名空间是**条目 id**。0.12.1 改名后前两个没跟着改，就出现「整块插件加载失败 / 配置区空白」——0.12.2 修的就是这个，别再写死旧名字。

## 10. 不想重启 DSH 也能先跑起来

`examples/dynamic-package-host.js` 是同一套桥接的「动态 Cordis Package」版本：交给 `cordis_define`（`code.host`）再 `cordis_run`，与常驻插件共用同一份磁盘源码。
优点：立刻生效、不用重启；限制：**DSH 一重启就没了**，长期在线还得装包。动态沙箱里没有 `require` / `fetch` / `setTimeout`，传输层必须靠 `ctx.subprocess` 拉子进程。

## 11. 发布流程

1. **先做「上一个 tag → HEAD」的完整对照**：`git diff --stat v上一个版本..HEAD` 看范围，再逐文件读改动，
   最后用 `git log v上一个版本..HEAD --oneline` 只做「有没有漏记」的核对。按实际改动重写这一版的 CHANGELOG 条目，
   不要从提交日志或开发草稿里拼——同一版本只写最终形态，中间态（先改 A 又改回 B、上线后又补一版）不进发布说明。
2. 改 `package.json` 的 `version`（**不要手动打 tag**），同时更新 `CHANGELOG.md` 与文档里的版本号。
3. 推 `main`。`.github/workflows/release.yml`（Auto Release）在 push 触达 `package.json` 时启动：
   checkout（含全部历史与 tag）→ `actions/setup-node@v4`（node 24）→ 读版本 →
   **按产物是否已存在分别判定幂等**（npm 上已有该版本 → 跳过发布；release 已存在 → 跳过创建；两者互不牵连）→
   `npm install && npm test`（仅在需要发布时）→ `npm publish --provenance --access public` →
   用「首次引入当前版本号的那个提交」的提交信息做正文 `gh release create`（tag 由它创建或复用）。
   曾经只看 tag：tag 先于 workflow 存在时整条流水线被跳过，npm 与 release 都不补，而 skipped 不算失败、run 照样绿（0.12.6 就这么漏过一次），所以改成了现在的写法。
4. 发布走 **Trusted Publishing（OIDC）**：`permissions: id-token: write`，runner 的 npm 必须 ≥ 11.5.1（所以有 setup-node 那一步；npm 10 会在 OIDC 之前就报 `ENEEDAUTH`）。
5. tag 与 Release 由工作流创建；版本号一经发布不可复用（unpublish 过的版本也不行）。
6. 发版后抽查一次 tarball（`npm pack` 或直接下载）确认关键文件在包里。

## 12. 兼容性

- **DSH 版本**：要求 `>= 0.4.0-0 < 0.5.0-0`（0.4.0-rc.1 / rc.2 实测通过；只面向 0.4+，不维护 0.2 / 0.3 兼容分支）。插件启动时读实际版本并判定，日志形如
  `[dsh-qq-bot] 运行于 DSH 0.4.0-rc.1（在声明支持范围 0.4.0-0 <= v < 0.5.0-0 内）`；`qqbot status` 的 `runtime` 字段给同一结论。
  支持范围只维护 `lib/shared/compat.js` 的 `SUPPORT_FLOOR` / `SUPPORT_CEILING`；DSH 0.4 的 timer 服务名固定为 `std:timer`（插件 `inject` 静态声明，不再按版本切换）。识别失败或超范围只提示，不影响收发消息。
- **Web 路由鉴权（DSH 0.4+）**：具名路由默认 `auth: 'required'`，WebServer 准入后把 Peer 作为 handler 第三参传入；插件路由识别 Peer 即放行并保留 Origin/Referer 同源校验，拿不到 Peer 一律 401（fail-closed，不再回退已移除的 `connection.browserAuth`）。
- **工具注册与闸门（0.8.0 起）**：注册先 `ctx.get('tools')`，未就绪用 `ctx.inject(['tools'], …)` 动态挂载；闸门统一走 `agent.ctx.get('tools').guard(…)`（不再读 `agent.ctx.tools` 属性回退）。`tools` 仍是可选服务：没有它插件照常收发消息，只是少几个模型工具。
- **旧会话不会被删**：旧版本建的 QQ 会话可能绑在别的工作区。插件检测到 `belongs to "…"` 时**不动旧会话**（历史完整保留），改用工作区限定的 id（`qqbot-group-<群号>-ws<6位哈希>`）新建一条，重试一次即成功，日志写明。

## 13. 部署备注

- **ARM / 手机容器跑协议端**：容器里再跑容器通常需要 privileged，直接在同容器里跑协议端更省事。同容器用 `forward` 连 `127.0.0.1:3001`；跨容器用 `reverse`，让协议端连 `ws://<DSH主机IP>:6199/`——但**必须先配 `onebot.accessToken`**：没配 token 时反向端口会被强制收回 `127.0.0.1`（那个口上的帧能直接冒充任意 QQ 号）。**协议端的 WebUI/管理口不要暴露到公网**。
- **重启 DSH**：插件是常驻 Cordis 插件，装/升级/改连接方式后都要重启 Host；桌面版重启应用，CLI 重启 `dsh web`。
- **日志**：插件前缀 `[dsh-qq-bot]`，适配器前缀 `[dsh-qq-bot]/adapter`，都打到 Host 的 stdout（systemd 部署看 `journalctl -u dsh-web`）。
- **与 AstrBot 互斥**：AstrBot 也是 OneBot 消费方，两边同时接会让同一条消息被回两次。

## 14. 维护状态

本仓库就是主干：0.8.0 并入下游分支（模块化重构 + 联网/抓取/反搜/历史工具），0.10.0 把协议层拆成 `lib/transport/bridge/` + `lib/transport/adapters/`（一套插件接五种协议），0.11.0 把设置面板搬进插件详情页，0.12 加入流程授权与中间发言。

- 安装跟随 `main`，不再锁 tag；每次合并后在 `main` 打 tag 发 Release。
- 提 issue / PR / Discussions 都欢迎，活跃贡献者会被邀请为协作者。
- 0.6.x 及更早（兼容 DSH ≤ 0.1.6）保留为历史 tag。

**联系**：仓库 [arrow1031-dev/dsh-qq-bot](https://github.com/arrow1031-dev/dsh-qq-bot) · QQ 群 1091766276 · 贡献流程 [CONTRIBUTING.md](CONTRIBUTING.md) · 行为准则 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) · 安全 [SECURITY.md](SECURITY.md)。
