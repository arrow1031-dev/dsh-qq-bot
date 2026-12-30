# 架构（0.15.0）

把 QQ 消息桥给 DSH Agent：六种聊天协议各有一个**独立子进程适配器**，插件内核只认一套 stdio 帧和一套统一消息段（OneBot 11 风格）。帧的权威定义只有一处：[lib/transport/bridge/CONTRACT.md](../lib/transport/bridge/CONTRACT.md)。

> **DSH 基线**：只支持 DSH 0.4.x（建议范围 `>=0.4.0-0 <0.5.0-0`），不保留 0.2/0.3 的兼容分支；timer 固定注入 `std:timer`，具名 HTTP 路由按 0.4 约定由 WebServer 准入后把 Peer 作为 handler 第三参传入（见 2.3 `route-auth.js`）。
>
> **路线图状态**：REPORT.md 的 P0→P2 路线图已全部落地——DSH 0.4-only 收窄；消息层纯新增（信封 / 行内占位符 / 能力表 / 翻译器）；统一出站 OutboundService + outbox；主动发言改会话通知（`form:'notice'`）触发常规回合；入站准入 stage 管线；Authority / Vision 服务收口；工具 / 配置 / plugin 拆分；ProtocolCapabilities；StorageService / AdapterClient / ToolRegistry / HttpRouteRegistry；图片提示改为 agent/pre-step 按需动态注入。实际行为见 §3.1 / §3.2 / §3.9 / §3.10 / §3.11 与各模块表。
> **清理阶段（2026-12-30 完成）**：REPORT §9 R1–R6 与 §9.1 D1 已全部落地——provider 热更新与 section order 60/70/80（避开宿主 100）、MessageCodec 生产接线、引用上下文统一（`gateway/reply-context.js`）、`qqbot status` 可观测投影（`gateway/observability.js`）、组合根拆分与死代码清理；**探测新版本（update-check）功能已整体删除**（`api/update-check.js`、设置页横幅与 `updateCheck` 配置项均不再存在）。原 P2-3 time-context preset 调参不做（非本插件产生的 preset 注入由主人明确不管）。详见 REPORT §9 / §7.5。

## 1. 分层

目录按「关注点」分层，概念上每层只依赖它下面那层；实际存在 13 类跨层边，全部登记在 §5.5（含既有保留项与 P1/P2 新引入的耦合）。阀门（valve）是三道独立的判定关口，
由组装根按优先级装起来。改一处不用翻两千行闭包。

```
QQ 用户
   │
   ▼
QQ 客户端 / 平台（QQ NT、QQ 开放平台、Discord/飞书…）
   │ 各家原生协议
   ▼
协议端（不在本仓库，qq-official / acid-uds 例外：适配器直连腾讯 API 2）：OneBot 11 实现端 · OneBot 12 实现端 · Koishi(Satori) · Milky 协议端
   │ 6 种协议之一：onebot11 / onebot12 / satori / milky / qq-official / acid-uds
   ▼
lib/transport/            传输层：独立子进程适配器，零 npm 依赖 —— 只懂协议
   ├─ adapters/*.mjs      六种协议各一个（共用 bridge/ 的 WS/stdio/段工具）
   ├─ bridge/             WS 传输 · stdio 帧工具 · 帧契约（CONTRACT.md）
   └─ index.js            协议名 -> 适配器路径的注册表
   │ stdin/stdout，换行分隔 JSON
   ▼
lib/gateway/              网关层：路由与分发 —— 入站帧 → 会话 → 出站
   ├─ plugin.js           Cordis 插件主体（composition root：装配 / 生命周期）
   ├─ outbound.js         统一出站（OutboundService：信封 → outbox）
   ├─ target.js           目标与会话路由纯函数（targetOfFrame/targetOfEntry/routeOf）
   ├─ turn-runner.js      常规回合执行器（用户回合 / 通知回合共用队列）
   ├─ index.js            HTTP 路由统一挂载（ROUTE_MOUNTS 表 + HttpRouteRegistry）
   ├─ route-auth.js       路由鉴权闸门（DSH 0.4 Peer + 同源校验，fail-closed）
   ├─ routes-*.js         各具名路由声明表（bind / defaults / settings / sticker）
   └─ commands.js         /auth · /flow 指令解析
   │
   ├─ lib/valve/          ★ 阀门层（独立、可单测、无插件内部依赖）
   │   ├─ network/        网络阀门：能不能出站（公网判定 / 内网黑名单 / 钉地址 / 代理语义 / 本地校验代理）
   │   ├─ security/       安全阀：你是谁、这张授权卡真不真（TOTP / 流程授权 / 历史鉴权 / 拥有者通道）
   │   └─ tool/           工具阀：这个工具要不要卡、这张卡能不能用（名单 / 拦截 / 改闸门要码）
   │
   ├─ lib/message/        消息组装 + 编解码 + 出站模型（信封/占位符/能力表/翻译器/outbox）
   ├─ lib/tools/          11 个 Agent 工具（defs/）+ ToolRegistry + 联网与媒体实现
   ├─ lib/session/        会话服务/回合队列/通知服务、模型选择、工作区、主动发言
   ├─ lib/api/            AuthorityService、群管理指令、官方 Bot 扫码绑定
   └─ lib/shared/         公共基础设施（HTTP、存储、日志、错误、协议能力、兼容自检）
   │ ctx.sessionController（官方组装路径）
   ▼
DSH Agent（默认每个 QQ 会话一个）
```

浏览器侧是另一条独立的边：`lib/client/settings.js` 是插件详情页里的配置区（`plugins.bundle.config` 插槽），只经 DSH 设置服务读写配置，不参与消息链路。

### 组装优先级（谁先成型）

阀门之间**顺序不能乱**：工具阀消费安全阀发出的授权，安全阀的判定又必须在任何出网之前成立。
顺序写在一张表里（[lib/valve/index.js](../lib/valve/index.js) 的 `STAGE`），组装根
（[lib/assemble.js](../lib/assemble.js)）照着执行；调整优先级只改那张表，不用翻调用方。

**这张表分两段，别混着读**：stage 10/20/30 由 `assembleValves()` 真正装配（依赖没成型就抛错）；
40/50/60 只登记在 `ASSEMBLY_ORDER` 里、用于启动日志说明调用次序，**实际由 `gateway/plugin.js`
在 `apply()` 内部按同一顺序创建**（静态 import，不走装配根）。要让后三层也受装配根管控，
得把它们改造成阀门同款工厂——目前没做，别按「六层都由 assemble.js 装配」去理解代码。

| stage | 层 | 职责 | 依赖 |
| --- | --- | --- | --- |
| 10 | `valve/network` | 出网策略：公网判定 / 内网黑名单 / 钉地址 / 代理语义 | — |
| 20 | `valve/security` | 身份授权：动态码 / 流程授权 / 历史鉴权 / 拥有者通道 | — |
| 30 | `valve/tool` | 工具闸门：名单判定 / 调用拦截 / 改闸门要码 | `security` |
| 40 | `message` | 消息组装：分条 / 流式 / 中间发言 / 段构造 / 去重 | — |
| 50 | `gateway` | 网关路由：入站分发 / 出站投递 / 路由挂载 / 指令解析 | 上面全部 |
| 60 | `transport` | 协议适配：OneBot 11/12 / Satori / Milky / 官方 Bot / acid-uds（6 种） | — |

数值越小越先成型，也越靠近请求入口（越早拦）。启动日志会打一行 `装配顺序 10:valve/network → …`，
排障时先看它。依赖没成型就装配会直接抛错（不会静默降级成「没有阀门」）。

### 身份契约（改包名时别踩）

同一个插件在 DSH 里有**三个身份**，各按各的 key 派发，混用会出现"面板打不开 / 配置区空白"：

| 身份 | 由谁决定 | 当前值 | 用错的表现 |
| --- | --- | --- | --- |
| 客户端模块 id（`__ModuleLoader__.load({ id })`） | **npm 包名** | `@sputnikzaychik/dsh-qq-bot` | 整个客户端插件不加载：`loaded without registering …` |
| 配置区插槽 key（`slots.register({ key })`） | **npm 包名**（插件页按 `pkg.name` 派发） | 同上 | 插件在、配置区空白 |
| 设置命名空间 `ns`（读写配置） | **profile 条目 id** | `dsh-qq-bot` | 读不到 / 写不进配置（改了这个，老配置也会丢） |

包名以 `package.json` 的 `name` 为准，`cordis.patch.yml` 的 `name` 必须与之一致（`id` 保持不变）。0.12.1 就是只改了包名、前两个 key 还写死旧名字，所以整版客户端不可用——0.12.2 修的就是这三者的关系。

两条贯穿全局的约束：

1. **适配器只管协议，插件只管业务。** 换协议 = 加一个 `lib/transport/adapters/<协议>.mjs` 并在 `lib/transport/index.js` 注册；插件内核零改动。
2. **越权 fail-closed。** 权限判不出来就按低权限；访客工具闸装不上就拒绝驱动非拥有者，没有「默认放行」分支。

## 2. 模块清单

按层列出。**改哪层就只动哪层**：阀门层不知道插件内部结构，网关层不直接发网络请求。

### 2.1 入口与组装

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `lib/index.js` | 包入口**薄壳**：只转发，不放逻辑（包入口路径是对外契约，重构内部目录时它不该变） | `Config` `name` `inject` `apply` `cleanupStaleConfig` `pluginDiagnostics` |
| `lib/assemble.js` | **组装根**：按 STAGE 表把阀门依次成型，返回装配结果与顺序；`describeAssembly()` 给启动日志 | `assembleValves` `describeAssembly` `ASSEMBLY_ORDER` `STAGE` |
| `lib/config.js` | 配置契约门面（P1-5 拆分后只做 re-export，旧导入不变）；实现分在 `lib/config/*`（见下一行）：自动发现 JSON → 设置页模板/骨架归一 → schemastery schema 与加载期护栏 → 合并/volatile 还原/废弃键识别 | `Config` `DEFAULTS` `DEFAULTS_SOURCES` `plainConfig` `mergeConfig` `staleConfigPaths` `CONF_SUFFIX` `SET_SUFFIX` `SETTINGS_SOURCES` `SETTINGS_FIELDS` `CORE_DEFAULT_FIELDS` `SETTINGS_TABS` `SETTINGS_SEARCH_ORDER` `describeError` |
| `lib/config/{index,constants,discover,templates,schema,merge}.js` | P1-5 从 `config.js` 拆出的实现：`index.js` 门面 re-export；`constants.js` 后缀与 `LIB_ROOT`；`discover.js` 扫描 `*-conf.json` / `*-set.json`；`templates.js` 设置页字段模板与骨架归一/排序；`schema.js` schemastery `Config` + 默认值组装 + 加载期护栏；`merge.js` volatile 还原 / 深合并 / 废弃键清理（`describeError` 来自 `shared/errors.js`） | 各模块对应导出（门面在 `config/index.js` 聚合） |

#### 2.1.1 默认值住在哪：各目录的 JSON，路径不写死

默认值不再全写在 `config.js` 里，而是**谁拥有这组配置，默认值就放在谁的目录**：

| 位置 | 归谁 | 例子 |
| --- | --- | --- |
| `lib/tools/*-conf.json` | 工具自己的参数 | `websearch.js` ↔ `websearch-conf.json`（管 `webSearch`） |
| `lib/valve/<阀门>/*-conf.json` | 阀门自己的参数 | `valve/security/auth-conf.json`（管 `auth`） |
| `lib/core-conf.json` | 不属于任何工具/阀门的（`"group": "core"`） | 传输、消息、网关、会话、产物投递 |

`config.js` 在加载时**遍历**这两个目录，逐个读取，每个 JSON 自己声明管哪个配置组：

```json
{ "group": "webSearch", "defaults": { "perQuery": 0 } }
```

于是加新工具只需要往对应目录丢一个 JSON，不用回来改 `config.js`。文件名只用于报错定位，
不参与映射——`websearch-conf.json` 管 `webSearch`，不用逼文件名迁就驼峰。组装链是一条：

```
lib/**/*-conf.json  →  JSON_DEFAULTS  →  DEFAULTS(+CORE)  →  Config 的 .default()  →  staleConfigPaths 判定
```

schema 的默认值直接引用组装结果，所以「默认值」只有一处来源，改 JSON 就是改默认值。
两道加载期护栏：**group 重复**、**group 不在 schema 里**都直接抛错——后者尤其要紧，
因为废弃键清理正是拿 schema 判断哪些键该删，一个笔误就会把用户配置当垃圾清掉。

#### 2.1.2 设置页字段也住在同一个目录，靠后缀区分

默认值解决的是「值是多少」，设置页还要回答「怎么编辑它」。这部分以前写死在客户端 bundle
（`lib/client/settings.js` 里一个上百条的 `FIELDS` 数组），于是加一个字段就要改前端、重新打包。
现在它和默认值用**同一套归属、同一个目录、不同后缀**：

| 后缀 | 管什么 | 组装成 |
| --- | --- | --- |
| `*-conf.json` | 默认值 | `DEFAULTS` |
| `*-set.json` | 设置页字段（怎么显示） | `SETTINGS_FIELDS` + `SETTINGS_TABS` |

```json
{ "priority": 50,
  "group": "webSearch",
  "tab": "capability",
  "subtab": "retrieval",
  "fields": [{ "path": ["webSearch", "perQuery"], "label": "每查询返回条数",
               "kind": "number" }] }
```

文件头的 `tab` / `subtab` 是这份模板的字段**默认**落在哪个标签页，单条字段再写就覆盖它
（`auth-set.json` 横跨「基础·准入」和「高级·会话」，所以它不写文件头，逐条声明）。
一份模板通常只管一个工具，整份都在同一页——写一遍比每条重复一遍不容易写错；
字段想显式表示「这个标签页没有二级标签」，写 `"subtab": null`。

`priority` 决定这份模板的字段在**同一个标签页/二级标签内**排第几，升序，同值时按文件路径
兜底（保证确定性）。以前顺序是「按文件路径排序」的副产品：`imgsearch` 排在 `moli` 前面，
moli 卡片就卡在「能力 → 检索」分区中间，而它本该收尾——改个文件名就换一次版面，没人知道
顺序是谁定的。现在顺序由模板自己声明：

| 模板 | priority | 落在哪个分区 |
| --- | --- | --- |
| `settings-core-set.json` | 100 | 连接 / 基础 / 会话 / 对话 |
| `valve/security/auth-set.json` | 200 | 基础·准入、会话·会话 |
| `valve/security/flow-auth-set.json` | 200 | 高级·流程、高级·闸门 |
| `tools/vision-set.json` | 100 | 能力·视觉 |
| `tools/websearch-set.json` | 100 | 能力·检索 |
| `tools/imgsearch-set.json` | 200 | 能力·检索 |
| `tools/history-set.json` | 200 | 能力·视觉 |
| `tools/imagegen-set.json` | 300 | 能力·视觉 |
| `tools/moli-set.json` | 300 | 能力·检索（收尾） |
| `tools/sticker-set.json` | 400 | 能力·表情包 |

不写 `priority` 时默认 **500**：内置的都写了 100~400，将来第三方或临时加的文件落在这之后，
既不插队到连接页前面，也不会莫名掉到最后。写了但不是有限数字 → 加载期直接炸。

`path` 一律写绝对路径，不做「相对 group」的隐式约定。`when` 是**声明式**的
（`{ "protocol": "onebot12", "protocols.onebot12.mode": { "$ne": "reverse" } }`），
不是函数——JSON 里放不了函数，这也是它必须可声明的原因。

不属于任何工具/阀门的字段放在 `lib/settings-core-set.json`（与 `lib/core-conf.json` 对称，
这份不写 `group`，每条靠 `path[0]` 归组）；标签页骨架单独在 `lib/settings-page-set.json`。

组装链：

```
lib/**/*-set.json  →  SETTINGS_FIELDS  →  GET /dsh-qq-bot/settings  →  客户端渲染
```

客户端因此变成**纯渲染器**：`FIELDS` 只剩空数组，加载时用 `applyTemplate()` 填。
加一个字段 = 改对应 `-set.json`，`settings.js` 一行都不用动。

三道加载期护栏（和 group 护栏同一套思路：写错就炸，别等运行期）：

| 写错什么 | 后果（不拦的话） | 护栏 |
| --- | --- | --- |
| `path` 指向不存在的配置项 | 字段永远编辑不到真实配置；更糟的是 `staleConfigPaths` 会把用户存进去的值当废弃键删掉 | `schemaHasPath()` 逐段走 `Config.dict` |
| `tab` / `subtab` 写错 | 字段掉进谁也点不到的页 | 与 `settings-page-set.json` 的骨架比对 |
| `group` 重复 | 两份模板抢同一组，渲染顺序不确定 | 按 group 去重 |
| `priority` 不是有限数字 | 排序变成 `NaN` 比较，整页顺序不可预期 | 加载期校验 |
| 文件头和字段都没写 `tab` | 字段不知道去哪个标签页 | 加载期报错（带字段序号与文件名） |

两个例外标记：`virtual: true`（纯界面锚点，例如扫码绑定、卡片里的控件锚点，不对应任何配置项，
跳过路径校验）、`in: "<组名>"`（渲染在某张卡片/某个控件内部，不占外层位置，但保存/还原仍按普通字段处理）。
客户端把所有 `in` 相同的字段归到一个组（`IN_GROUPS[in]`），所以「有几张卡、卡里有什么」
不需要在客户端写死任何一支 if。

### 卡片是声明式的（`kind: "card"`）

卡的**外壳**（标题 / 副标题 / 徽标 / 启用开关 / 高级设置折叠 / 条件提示 / 动作按钮 / 折叠态）
全部由模板的 `card` 对象描述，客户端只有一份通用 `renderCard`：

两种形态（`card.headerToggle`）**内容区规则完全一致**，只是「内容什么时候可见」不同：

| `card.headerToggle` | 头部 | 内容区 |
| --- | --- | --- |
| `true`（默认） | 按钮，点击折叠整卡 | 只在卡片展开时渲染 |
| `false` | 静态标题行（不折叠整卡） | 常驻渲染；`advanced` 区跟着「高级设置」按钮展开收起 |

| 模板字段 | 作用 |
| --- | --- |
| `label` / `sub` | 卡片标题与展开时的副标题 |
| `card.id` | **必填**。折叠状态按它存（`cardOpen`），也是 `body` 省略时的默认字段组名 |
| `card.defaultOpen` | 初始是否展开（默认收起） |
| `card.badge` | `"auto"`（交给控件）或 `{ path, on, off, toneOn, toneOff }`（由某个配置值驱动）；`path` 必须能取到值，写错不报错只会让徽标恒为关闭 |
| `card.summary` | `"auto"`（交给控件算，收起时那行摘要）或字面量 |
| `card.toggle` | 卡片自带的启用开关（`label` / `attr`）；可用性总由控件判定，`disabledByWidget` **当前无实现**，别写 |
| `card.body` / `card.advanced` | 槽位数组，两种写法：`{ "in": "<组名>", "title"? }` 渲染一组字段；`{ "actions": "open"\|"idle"\|"always" }` 就地插入按钮 |
| `card.advancedLabel` / `advancedAttr` | 「高级设置」按钮的文案与 DOM 标记（`advancedAttr` 缺失时按钮无标记，测试抓不到） |
| `card.actions` | 按钮 `[{ id, label, attr?, onlyWhenOpen?, onlyWhenAlways? }]`；**常驻卡（`headerToggle:false`）必须写 `onlyWhenAlways:true`**，否则按钮不出现 |
| `card.notices` | 条件提示行（`when` 原样透传给 `whenMatches`，不走字段那套 `normalizeWhen` 校验，写错静默不显示） |
| `card.forcedOffNotice` | 开关值仍为 true 但控件判定不可用时的一行提示。**「保存时写回关闭」目前是 moli 专用的硬编码逻辑**，新卡声明它只多一行文字 |
| `card.dataAttr` / `toggleAttr` | 这些 DOM 标记由模板给，客户端不硬编码 |

**控件**（`WIDGET_KINDS`：`searchorder` / `sticker-status` / `moli-status`）是卡片里的一块
自定义 UI，在客户端 `WIDGETS` 表里实现：`render`（**必填**，缺了会在渲染期 TypeError 打挂整页）、
可选的 `summary` / `badge` / `enabled`（给卡片头部与开关提供状态）、`actions`（按 id 提供按钮
实现，返回值可以是 `{ label, disabled, run }`，以便现场决定文案与禁用态）。

于是：**新加一张「只有字段、没有按钮」的卡片 = 只改 JSON**；带按钮的卡片还需要有控件提供
对应 `actions` 实现（找不到实现时按钮静默不渲染）；引入全新控件才动前端。

> 控件的锚点字段建议写 `virtual: true` + `in: "<组名>"`。**漏写 `in` 的控件会掉进外层
> 字段列表，变成一个可编辑文本框，改动会被写进配置**（`FIELD_KINDS` 不校验这一点）。

### 数字字段也是声明式的（`kind: "number"` 的 `num`）

数字的显示信息归一成一份 `num`（`normalizeNumSpec` 校验），不再散在 `slider/min/max/step/unit`
这几个平铺键上；客户端只认 `num`，老的平铺写法由服务端推导成同一份（读旧模板时仍然有效）。

| 键 | 作用 |
| --- | --- |
| `num.mode` | `slider`（数值框 + 滑条）/ `plain`（只数值框）/ `digits`（只收纯数字、整数非负） |
| `num.min` / `max` / `step` | 范围与步长；`slider` 必须给 min+max，`step` 缺省 1 |
| `num.unit` | 单位文案（跟在输入框后面） |
| `num.display` | `{ scale, suffix, decimals }`：**显示缩放**。内部 0.3 在界面上显示成 30%；回写按 scale 反算 |

`num.display` 是这次新加的：概率这类 0–1 的值以前只能靠 0.01 步长的滑条，输入框里显示
`0.3` 而不是 `30%`；现在写 `{"scale":100,"suffix":"%","decimals":0}` 就能以百分比呈现，
存储值仍是 0 到 1。

**文本字段的 `digitsOnly` 是另一回事**：它说的是「这个文本框只许敲数字」（6 位动态码这类），
与数值范围无关，所以仍然作为独立键透传。
排序表要的目录（默认顺序 / 上限 / 展示名 / 已注册的 provider 列表）随模板一起下发（`searchOrder`），
客户端不硬编码第二份对照表。

`schemaHasPath` 有个坑值得记：schemastery 的 `schema.dict[key]` 存的是 **Schema 构造器本身**
（`typeof` 是 `'function'`），只判 `typeof === 'object'` 会把每一层都判成不存在。

### 2.2 阀门层 `lib/valve/`

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `valve/index.js` | 阀门注册表：有哪几道阀门、成型顺序、依赖关系（**调优先级只改这里**） | `STAGE` `VALVES` `orderedValves` |
| `valve/network/index.js` | **网络阀门门面**，对外只有两个接口（见 2.2.1）：**流量管控** `traffic` 与**代理状态** `proxyStatus`。成型时用 `__setProxyResolver` 接管传输层的代理策略——**工具层拿不到代理串**，只能声明意图（`useProxy`） | `createNetworkValve` → `traffic` `proxyStatus`（另有策略判定与测试注入：`isAllowedTarget` `isLoopback` `assertHost` `resolve` `canonicalHost` `proxy` `uninstall`） |
| `valve/network/policy.js` | 网络阀门**策略层**（纯判定，不发请求）：地址先过 WHATWG URL 归一，再按 8 组/4 段整数判段；`pinnedLookup` 钉死已校验地址（防 DNS rebinding） | `canonicalHost` `isNonPublicIp` `resolvePublicAddresses` `assertPublicHost` `pinnedLookup` `__setNetworkHooks` |
| `valve/network/guard-proxy.js` | 本地校验代理：给无头浏览器兜底，逐条请求先过策略层，内网目标 403（重定向/子资源/DNS rebinding 都在这层拦） | `createGuardProxy` |
| `valve/security/index.js` | **安全阀门面**：身份、动态码、授权与审计的集中判定处；红线集中写在文件头。注意生产代码目前直接用门面暴露的 `flowAuth`/`flowStore` 对象（见 5.5） | `createSecurityValve` → `flowAuth` `flowStore` `enabled` `gatedTools` |
| `valve/security/totp.js` | 零依赖 TOTP/HOTP 与恢复码（RFC 4226/6238、base32 容错、scrypt 哈希、弱密钥拒绝） | `generateSecret` `hotp` `totp` `totpVerify` `generateBackupCodes` `hashBackupCode` `verifyBackupCode` `otpauthUri` |
| `valve/security/totp-cli.mjs` | 终端绑定：打印 base32 secret / otpauth URI / 终端二维码 / 恢复码（密钥不经 QQ） | —（命令行入口） |
| `valve/security/flow-auth.js` | 授权状态机 + 闸门：申请 / 验码 / grant / 一次性消费 / 连错锁定 / 审计 | `createFlowAuth` `createFlowGate` |
| `valve/security/flow-store.js` | 流程脚本只读视图：名字白名单、sha256、路径穿越防护 | `createFlowStore` `isValidFlowName` `sha256` |
| `valve/security/history-auth.js` | 历史消息的会话定向与鉴权（纯逻辑，三档权限） | `resolveHistoryTarget` `judgeHistoryAccess` `buildHistoryRequest` |
| `valve/security/owner-settings.js` | 拥有者设置通道：白名单、确认码、限流、审计 | `createOwnerSettings` `SPECS` `checkCaller` |
| `valve/tool/index.js` | **工具阀门面**：名单判定 + 调用拦截（一次授权只能用一次）+ 改闸门要码；消费安全阀的 grant，不持有密钥。生产代码取门面暴露的 `gate` 对象（见 5.5） | `createToolValve` → `isGated` `check` `remember` `forget` `names` `blockedText` `sameToolList` |
| `valve/tool/gate-guard.js` | 闸门区改动的判定：改名单 / 关开关都要码（关掉闸门不能比改名单更容易） | `decideGateEdit` `sameToolList` |

#### 2.2.1 网络阀门只暴露两个接口

门面刻意拆成两组，别再把它们揉回一个大对象——两组职责不同，用法也不同：

| 接口 | 成员 | 用途 |
| --- | --- | --- |
| **`traffic`**（流量管控） | `fetchText`（在用的入口）、`request`/`post`（**当前零生产调用**）、`createGuardProxy` | 走 valve 的出网动作都从这里过：调用方只声明**意图**（`useProxy` / `timeoutMs` / `binary`），代理怎么取、超时多少、体积怎么截断由阀门决定；**调用方拿不到代理串**。<br>**但不是「所有出网动作」都走这里**：`lib/tools/{imgsearch,moli,sticker,websearch}.js`、`lib/tools/defs/qq_draw.js` 与 `gateway/vision.js` 共 6 个内部模块直接 import `lib/shared/http.js`（那层复用同一套上限与代理语义，但不经 `valve.traffic`）；`lib/transport/` 的适配器更是独立进程、完全不受阀门约束（见 `docs/SECURITY.md` 的说明）。`traffic.fetchText` 生产 1 处（`tools/defs/qq_webfetch.js`），`traffic.request`/`post` 现在没有任何生产调用点。 |
| **`proxyStatus`**（代理状态，只读） | `hasProxy` | 只回答「有没有配 HTTP 代理」，不含任何判定或出网能力。插件/工具读它来决定自己的行为（例如某些搜索/反搜引擎只在走代理时可用），**而不是自己去嗅探配置或代理串**。 |

其余成员（`isAllowedTarget` `assertHost` `resolve` `canonicalHost` `proxy` 等策略判定，以及 `uninstall` 卸载钩子）不属于这两个接口，是阀门内部与排障用的。

### 2.3 网关层 `lib/gateway/`

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `gateway/plugin.js` | Cordis 插件主体（composition root）：装配 runtime/host/messaging/业务服务与生命周期（P1-5 起 apply 只做装配；R6 后 ≤300 行） | `apply` `name` `inject` `cleanupStaleConfig` `pluginDiagnostics` |
| `gateway/runtime/context.js` | **RuntimeContext**（P1-5）：`CONFIG` 单一 owner + 热更新 `refresh/set/subscribe` + 统一 logger/describeError（收敛 14 份 getConfig/日志闭包） | `createRuntimeContext` |
| `gateway/host-services.js` | **HostServices**（P1-5）：唯一接触宿主 `ctx` 的适配层（`ctx.get`→`ctx.reflect.get` 读服务、设置面板声明、审批通道挂载、废弃配置清理调度） | `createHostServices` `readHostService` `attachApprovalChannel` `createStaleCleanupScheduler` |
| `gateway/{workspace-service,gate-edit,reply-probe,adapter-events,valve-wiring,startup-report,notice-wiring,hot-reload,media-services,messaging-stack}.js` | P1-5 从 plugin.js 抽出的装配件：工作区注册 / 闸门编辑回滚 / 回复探针 / 入站帧分发 / 阀门装配 / 启动日志 / 通知回合接线 / 配置热更新 / 媒体与模型服务 / 适配器+outbox 出站栈 | 各 `create*` / `attach*` 工厂 |
| `gateway/composition.js` | **组合根基础装配（R6）**：插件内存 state 初始形状、uid、transportKey（只认影响连接方式的字段）、currentAdapterPath、stickerGate、废弃配置清理调度与 node 路径解析；从 plugin.js 抽出，只搬不改 | `createPluginBootstrap` `resolveNodePath` |
| `gateway/reply-context.js` | **引用上下文统一内部 API（R4 / 原 D13）**：被引用消息链路唯一读写入口——探针参数与结果缓存（`frame.__replyProbe`）、同会话归属校验与并帧（`replyText`/`reply_sender_*`）；被回复图片只记录 `reply_message_id` 与 `reply_image_count`（不抓取 URL/不自动识别），`buildQuotedReplyBlock` 生成引用块+隐藏看图提示（消息 id + `from/to_message_id` 引导）；`composeQuotedReply` 保留给无 pre-step 能力的内联回退；`buildReplyImageSections` 只拼本条消息的图片文件/描述段 | `replyProbeParams` `readCachedReplyProbe` `cacheReplyProbe` `sameConversationOf` `applyFetchedReply` `readReplyContext` `buildQuotedReplyBlock` `composeQuotedReply` `buildReplyImageSections` |
| `gateway/quote-context.js` | **引用（回复）正文按需动态注入**：引用块不再拼进用户消息正文；由 `agent/pre-step`（prepend:true）在当前步领取到对应消息时追加一条 snapshot 用户消息（`<system-reminder>` 包裹，`source:{kind:'qq-quote-context', form:'snapshot', sections:[{name:'qq:quote-context', text}]}`）；按消息 id 登记/一次注入/去重并清理未消费登记；转义闭合标签防注入；宿主缺 `agent.ctx.on` 时返回 false 由 turn-runtime 回退内联 | `createQuoteContextInjector` `buildQuoteContextMessage` `QUOTE_CONTEXT_SOURCE_KIND` `QUOTE_CONTEXT_SECTION_NAME` `QUOTE_CONTEXT_SEEN_LIMIT` `QUOTE_CONTEXT_PENDING_LIMIT` |
| `gateway/observability.js` | **可观测状态快照（R5）**：outbox 回执/在途、会话通知计数与在途、回合队列计数的白名单投影（只留计数与短标识，不含正文/dedupeKey/token），供 `qqbot status` 顶层 `outbox` / `notices` / `queue` 字段 | `collectObservability` |
| `gateway/route-kit.js` | HTTP 路由公共工具（P1-5；P2-2 扩展为 **HttpRouteRegistry**）：统一 `json()`、`resolveGuard/requireGuard`（guard 缺失 fail-closed）、`guardedRouteHandler`（统一 guard 包装 + 声明式方法校验）、声明式路由注册与 disposer（失败回滚已注册路由）、`readJsonBody` | `json` `resolveGuard` `requireGuard` `MISSING_GUARD_ERROR` `guardedRouteHandler` `readJsonBody` `createHttpRouteRegistry` `mountRouteGroup` |
| `gateway/adapter-client.js` | **AdapterClient**（P2-2）：封装 write/writeAsync/call/onFrame；语义化动作名（getMessage/getLoginInfo/getGroupMessageHistory/getMessageHistory/getGroupMemberInfo/sendPrivateMessage/sendGroupMessage/deleteMessage/uploadPrivateFile/uploadGroupFile/uploadFile）；帧契约与超时/回执语义不变，协议适配器零改动；旧裸函数注入经 `resolveAdapterClient` 自动包装 | `createAdapterClient` `resolveAdapterClient` `ADAPTER_ACTIONS` |
| `gateway/turn-text.js` | 无状态回合文本工具：人格段、配置脱敏、昵称清洗、turn 失败原因归一、协议 id 归一（P3 2.4 第一阶段搬出） | `buildPersonaHint` `dropConfigPaths` `sanitizeDisplayName` `summarizeTurnReason` `idValue` |
| `gateway/model-pick.js` | 模型选择：构建 `modelRouter` + `/model` 指令；依赖（ctx.get / 前缀 / 日志）由插件注入 | `createModelPicker` |
| `gateway/proactive-surface.js` | 主动发言排程与确定性闸门（P1-2 重写）：配置读取、定时 tick、群级状态（免打扰 / 新消息数 / 事件闸 / 频率 / 话题冷却 / dryRun）；到点只经通知服务投递主动发言通知（不再直调 LLM、不再拼 trigger/伪 user） | `createProactiveSurface` → `scheduleProactive` `stopProactive` `runProactiveTickFor` |
| `gateway/adapter-supervision.js` | 适配器监管：启动参数、子进程生命周期、stdin 写帧、动作请求/超时、重启退避；每 30s 主动 ping，两次无 pong 发 `reconnect`（不重启进程）；状态仍在插件 `state` | `createAdapterSupervision` |
| `gateway/routes-glue.js` | 扫码绑定 / 路由挂载的接线层 | `createRouteGlue` |
| `gateway/flow-delivery.js` | 流程产物投递：按 `flow.deliver` 打包并上传（私聊 / 群 / none） | `createFlowDelivery` |
| `gateway/inbound-limits.js` | 入站限制：滑动窗口限流、队列深度、单条长度、限流提示去重 | `createInboundLimits` |
| `gateway/auth-flow.js` | 授权与流程：主人私聊提示、动态码校验、`/auth` `/flow` 指令、授权后续跑 | `createAuthFlow` |
| `gateway/artifact-collect.js` | 产物收集与打包：按 mtime 收会话目录新文件，异步 zip/tar | `createArtifactCollect` |
| `gateway/vision.js` | **VisionService**（P1-4）：自动识图只处理**本条消息自己的图片**（显式识图模型 = 下载后描述并拼进上下文；两项留空 = 附件直传会话模型，不支持则报错不回退）；**被回复消息的图片不再自动抓取/识别**，由引用隐藏上下文给消息 id/图片数并引导 `qq_history`；统一模型路由（显式优先 → 会话当前模型 `model.current()` → `options`）与 `qq_history` 窗口/指定范围识图同源；历史图片写入本会话 `qq-images` 缓存，随回合结算删除 | `createVision` → `describeImages` `askVision` `downloadImage` `resolveVisionRoute` `describeHistoryImages` |
| `gateway/admission/*.js` | **入站准入管线（InboundPipeline，P1-4）**：`acceptMessage` 前半段拆成有序 stage —— `dedupe`（去重）→ `policy`（开关/无主 fail-closed/白名单/偷表情包）→ `commands`（指令注册表）→ `mention`（前缀/回复 bot/@ 判定）→ `reply-context`（抓取被引用消息并并帧；正文改由 turn-runtime 动态上下文注入，不再塞进用户正文）→ `compose`（空正文占位/长度截断）；任一 stage 可 skip/handled 短路 | `createAdmissionPipeline` → `run` |
| `gateway/commands-registry.js` | **CommandRegistry（P1-4）**：`/model`（拥有者）、`/auth`、`/flow` 与群管理指令统一注册为有序处理器（admin → model → auth → flow），解析/错误文案沿用既有实现 | `createCommandRegistry` → `dispatch` |
| `gateway/reply-media.js` | 行内媒体占位符登记表（P1-4）：工具按会话目标登记本回合图片/表情包并拿 HTML 风格 token（图片与表情包统一 `[/img/]`，同回合多张按登记下标 `[/img#2/]` 等区分，绘图与表情包混用不顶号），最终回复发送时取出交给 outbox（用完即清） | `createReplyMediaRegistry` → `add` `peek` `take` `clear`；`conversationKeyOf` |
| `gateway/reply-hints.js` | 模型可见的回复格式提示（P1-4）：`[/br/]` 任意位置拆气泡/多条消息、同气泡普通换行不做占位符处理、HTML 风格行内占位符 `[/img/]`/`[/img#n/]` 用法与 `\[/br/]`/`\[/img/]` 转义；按协议能力与 `reply.inlineSequence` 动态派生、配置不变时逐字稳定（挂成 `qq:reply-hints` provider section，不破坏 prompt 缓存） | `buildReplyHints` |
| `gateway/turn-runtime.js` | 回合运行时：入站准入（经 InboundPipeline）、路由/顺序锁/鉴权/限流/队列、回合执行（识图/模型回合/流式与中间发言/行内占位符与 `[/br/]` 出站）与图片缓存清扫；P1-2 已删除旧 `runProactiveTurn`（改由 TurnRunner 走通知回合）；`qq:persona`/`qq:output-style`/`qq:reply-hints` 均为 provider section（order 60/70/80，避开宿主 100） | `createTurnRuntime` → `acceptMessage` `runTurn` `ensurePersonaSection` `ensureStyleSection` `ensureImageHintHook` `ensureReplyHintsSection` `scheduleImageSweep`；常量 `QQ_SECTION_ORDERS` |
| `gateway/target.js` | **目标与会话路由纯函数**（P0-2）：`targetOfFrame`（回合目标）、`targetOfEntry`（回合快照目标，不读会被后到消息覆盖的 `entry.groupId`）、`routeOf`（`sessionRoute` + `safeSessionId` + `perChatSession` 归并）；取代重复目标判断与合成伪 frame | `targetOfFrame` `targetOfEntry` `routeOf` |
| `gateway/outbound.js` | **OutboundService 门面**（P1-1）：业务调用点收口为「构造 OutboundEnvelope → outbox 投递」；只做目标解析与信封组装，不直接写帧；纯文本快路径帧字段与旧 `sendReply` 逐字段一致；覆盖回合回复、私聊文本（actionFirst 回退）、上传、流式、同步发卡/发帧 | `createOutboundService` → `deliver` `deliverSync` `translate` `sendReply` `send` `upload` `sendPrivateText` `stream` `capabilities` `handleFrame` `adapterDown` `pendingReceipts` `stats` `outbox` |
| `gateway/turn-runner.js` | **TurnRunner**（P1-2）：常规回合统一执行入口——`runUserTurn`（入 TurnQueue 串行 + pendingTurns + `runTurn` + 产物 after）与 `runNoticeTurn`（系统通知回合：同一队列 + guest 身份作用域 + NoticeService 投递 + `extractReply` + 空回复/静默标记丢弃 + 超时 `cancel({kind:'disposed'})` + OutboundService 按显式 MessageTarget 发送）；主动发言静态策略 `qq:proactive` section（order 210，provider 函数读配置）；通知回合正常结算时清理会话图片缓存（超时残留交由定期 sweep） | `createTurnRunner` → `runUserTurn` `runNoticeTurn` `ensureProactiveSection` `extractReply` `lastTurnReason` `timeoutFor` `turnQueue`；常量 `PROACTIVE_IDLE_TIMEOUT_DEFAULT_MS` `proactiveIdleTimeoutMs` |
| `gateway/image-hint-context.js` | **图片提示按需动态注入**（P2-3）：不再静态挂 `qq:image-hint` 系统提示；用 DSH 0.4 `agent/pre-step`（prepend:true）在当前步领取消息带图（image 块或图片占位符标记）时注入一条 snapshot 用户消息（`<system-reminder>` 包裹，`source:{kind:'qq-image-hint', form:'snapshot', sections:[{name,text}]}`）；按消息 id 去重；每次读当前 `reply.imageHint`（热更新生效）；注册失败返回 false 由 turn-runtime 回退内联 | `createImageHintInjector` `messageNeedsImageHint` `buildImageHintText` `buildImageHintMessage` `IMAGE_HINT_SOURCE_KIND` `IMAGE_HINT_SECTION_NAME` `IMAGE_HINT_SEEN_LIMIT` |
| `gateway/index.js` | **HTTP 路由统一挂载**：ROUTE_MOUNTS 表（4 组 6 条路由：bind×2 / defaults / settings / sticker×2）+ 等 webServer 就绪 + 逆序注销 + 失败降级 | `ROUTE_MOUNTS` `mountHttpRoutes` `mountRoutesWhenReady` |
| `gateway/route-auth.js` | **路由鉴权闸门（DSH 0.4-only）**：具名路由默认 `auth: 'required'`，WebServer 准入后把 Peer 作为 handler 第三参传入，插件拿到 Peer 即放行并保留 Origin/Referer 同源校验；拿不到 Peer 一律 401（fail-closed），不再回退已移除的 `connection.browserAuth` | `createRouteGuard` |
| `gateway/routes-bind.js` | 扫码绑定的两条具名路由（P2-2 声明式 `BIND_ROUTE_DEFS` 经 `mountRouteGroup` 统一挂载）：只回状态与脱敏 appId，不碰密钥；`waiting` 期会给登录 URL，必须先过 `guard` | `registerBindRoutes` `BIND_STATE_PATH` `BIND_REFRESH_PATH` `BIND_ROUTE_DEFS` |
| `gateway/routes-defaults.js` | 设置页「一键还原默认」的数据源：`GET /dsh-qq-bot/defaults`，只回默认值（编译期常量）不回当前配置，响应里没有真实密钥 | `DEFAULTS_PATH` `registerDefaultsRoutes` `DEFAULTS_ROUTE_DEFS` |
| `gateway/routes-settings.js` | 设置页模板的数据源：`GET /dsh-qq-bot/settings`，下发标签页/字段/来源、搜索后端目录与闸门保护面字段名 | `SETTINGS_PATH` `registerSettingsRoutes` `SETTINGS_ROUTE_DEFS` |
| `gateway/routes-sticker.js` | 表情包图库路由：`GET /dsh-qq-bot/sticker` 读状态 + `POST /dsh-qq-bot/sticker/rebuild` 后台重建索引/打标（root 由 StorageService 注入） | `STICKER_STATE_PATH` `STICKER_REBUILD_PATH` `registerStickerRoutes` `STICKER_ROUTE_DEFS` |
| `gateway/commands.js` | `/auth` `/flow` 文本解析、拦截判定、打包输入归一化、帮助文案 | `parseAuthCommand` `parseFlowCommand` `flowInterceptKind` `FLOW_HELP` |
| `gateway/official-markdown.js` | 官方协议原生 markdown 的判定（P2-1 起为薄包装，协议能力由 `shared/protocol-capabilities.js` 派生）；发送侧（`plugin.js`）与提示词侧（`turn-runtime.js`）共用同一个判据；附解除「一律纯文本」约束的提示段 | `officialMarkdownEnabled` `MARKDOWN_STYLE_HINT` |
| `gateway/qq-approval.js` | QQ 审批卡：dsh 的 `approval/request` 瀑布与流程授权阀共用一条「私聊按钮 + 倒计时」通道；nonce 绑定、只认主人点击、超时 fail-closed、按钮卡能力由 ProtocolCapabilities 判定（非官方协议不接管） | `createQqApproval` |

### 2.4 消息组装层 `lib/message/`

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| （无 `index.js`） | 这里**没有**入口聚合文件：`assembleReply()` 曾是「固定顺序 中间发言 → 正文分条 → 流式合并」的纯函数，但生产代码从不调用它（发送侧在 `gateway/plugin.js` 里自己按这个顺序拼），2026-10-28 审计后删除。要改顺序就改发送侧那一处，别再养一份影子实现。 | — |
| `message/chunk.js` | 回复分条：Markdown 感知切分（代码块/表格整块搬，超长才硬切） | `chunkMarkdown` |
| `message/stream.js` | 官方 v2 私聊流式桥（增量合并 / 节流 / done 收尾 / 失败停用），**特有能力**；`shouldStream` 是 `shared/protocol-capabilities.js` 的薄包装 | `createStreamBridge` `shouldStream` |
| `message/interim.js` | 中间发言：把「已经说完、后面还有内容」的 assistant 文本挑出来先发 | `pickInterim` |
| `message/segments.mjs` | 统一消息段（text/at/image/reply/face/…）与归一（适配器冻结依赖，既有导出保持兼容）；`segmentsToText` 转发 `message/codec.js` 的 `renderParts(model)` | `segmentsToText` `countImages` `imageUrlsOf` `imageMetaOf` `isStickerLike` `summarizeSegments` |
| `message/bubbles.js` | 回复气泡拆分：按空行切 2–3 段；代码块 / 表格 / 列表 / 标题 / 引用块整条不拆 | `splitBubbles` |
| `message/msgid-cache.js` | 入站去重：按 message_id 记最近见过的消息（有界 + TTL） | `createMsgIdCache` |
| `message/codec.js` | **内部消息编解码（入站侧，唯一实现；P0-2 建立、R3 完成生产接线）**：段/parts 统一渲染（`renderParts` 四种 style 内联保序）、图片占位符标注（`labelImagePlaceholders`，只消费 min(图片数,出现次数)、剩余字面转义、转义不消费、剩余文件名补尾）、字面占位符转义、摘要统一入口（`summarizeSegments` / `summarizeHistoryMessage`）。生产调用方：`gateway/turn-runtime.js`（图片占位符标注）、`tools/runtime.js`（历史摘要转发）、`session/proactive.js`（主动发言摘要转发）、`message/segments.mjs`（`segmentsToText` 转发 `renderParts(model)`，适配器导出兼容）。与出站 `outbound/placeholders.js` 共享标签词汇但语义相反，两模块禁止互 import | `renderParts` `labelImagePlaceholders` `escapeLiteralPlaceholders` `summarizeSegments` `summarizeHistoryMessage` |
| `message/outbound/envelope.js` | **OutboundEnvelope**（P0-2）：出站内部值对象（`MessageTarget`、`to` / `text` / `content` 块 / `placeholders` 行内条目 / `reply` / `meta`）；程序化发送用 `content` 块，文本用 `text` + 行内占位符，二者同时给出以 content 为准 | `createOutboundMessage` `addPlaceholder` `addPlaceholderBlocks` `DEFAULT_LABELS` |
| `message/outbound/placeholders.js` | **行内占位符**（P0-2 纯函数）：只解析 HTML 风格 `[/.../]` 语法——`[/img/]` / `[/img#n/]` 媒体、`[/br/]` 分气泡（任意位置生效；同气泡普通换行不做占位符处理）、`[/文件:…/]` / `[/@qq/]` / `[/引用:id/]` / `[/卡片:…/]`、复合别名与 `#n` 显式绑定；反斜杠转义、FIFO 绑定、可识别占位符未绑定（被闸门拦/无对应条目）直接丢弃不原样输出、能力降级（expandEntry / flattenBlocks）、保序切块；`SPLIT_SLASH_LABELS` 定义 `[/br/]` 分气泡标签 | `parseInline` `expandEntry` `escapeBoundLabels` `unescapeBoundLabels` `chunkProtected` `flattenBlocks` `containsInlineMediaPlaceholder` `SPLIT_SLASH_LABELS` `SPLIT_BLOCK_TYPE` |
| `message/outbound/capabilities.js` | **协议能力事实表**（P0-2，纯函数）：逐项对照冻结适配器实现 6 协议能力（markdown / stream / 按钮卡 / 文件上传 / 行内媒体策略 inlineSequence / openid 等）；唯一能力事实来源，供翻译器与 `shared/protocol-capabilities.js` 复用 | `capabilitiesFor` `knownProtocols` |
| `message/outbound/translator.js` | **出站翻译器**（P0-2 纯函数）：`compileOutbound(envelope, ctx) → Plan`，只产出适配器既有 `send`/`stream`/`action` 帧（契约不变）；行内占位符按出现顺序还原为文本/媒体交错、显式 `[/br/]` 拆多条独立消息（引用只放首条、不套自动气泡、stream 关闭、延迟元数据 `scheduledDelayMs`）、纯文本快路径逐字段等价、qq-official 默认标签降级/可选有序多帧并标 `degraded`、超长切条不切开媒体 | `compileOutbound` |
| `message/outbound/outbox.js` | **Outbox 投递层**（P1-1）：同 conversation 串行 Promise 队列、按 `scheduledDelayMs` 累积延迟调度（含气泡间隔）、只写既有 send/stream/action 帧（大帧走 async 写）、每帧唯一 `echo` 等待 `send_result`（`delivered`/`failed`；超时或适配器退出标 `accepted`，不假装 delivered）、action 帧走 callAdapterAction、actionFirst 私聊回退 | `createOutbox` `DEFAULT_RECEIPT_TIMEOUT_MS` `DEFAULT_WRITE_TIMEOUT_MS` `DEFAULT_ACTION_TIMEOUT_MS` |

### 2.5 工具层 `lib/tools/`

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `tools/index.js` | 工具模块门面（P1-5 起只做 re-export）：`createTools` / `createToolRegistry` / `TOOL_SPECS` 与公共纯函数统一从拆分后的模块导出 | `createTools` `createToolRegistry` `TOOL_SPECS` `resolveDrawTarget` `buildStickerSendFrames` `sanitizeToolValue` `resolveSendImagePath` |
| `tools/registry.js` | **ToolRegistry**（P2-2）：声明式 `TOOL_SPECS`（名字/工厂/when/skipLog/成功日志）+ `createToolRegistry` 统一挂载与逆序 disposer 幂等注销；`createTools` 仍返回旧 `registerTools()` 并新增 `disposeTools()` | `TOOL_SPECS` `createToolRegistry` `createTools` |
| `tools/runtime.js` | 工具公共前置（P1-5）：回合快照（`currentSpeaker` / `resolveDrawTarget`）、发送帧纯函数（`buildStickerSendFrames`）、`sanitizeToolValue`、`registerTool` / `registerToolManaged`（ready/inject/fallback 三路）、`ownerPrivateGateFor` / `sessionRootOf`、Moli 守卫代理闸（`ensureGuardProxy` / `renderSlot` / `renderQuota` / `classifyMoliFailure` / `clipFetchedText`）、历史摘要 `summarizeHistoryMessage`（转发 `message/codec.js`） | 见左列同名导出 |
| `tools/defs/*.js` | 11 个 Agent 工具定义工厂（P1-5 从 index.js 拆出）：`qqbot` / `qqconfig` / `qqgroup` / `qq_websearch` / `qq_webfetch` / `qq_imgsearch` / `qq_history` / `qq_draw` / `qq_sticker` / `qqauth` / `qq_send_file`（qq_draw/qq_sticker send:false 可返回行内占位符） | 各 `create*Tool` 工厂 |
| `tools/send-file.js` | 文件发送的判定层：默认目标（群里要的也只私发拥有者）、允许根与 realpath 边界、内容闸策略（按魔数认媒体、大文件 fail-closed）、审批卡文案清洗；纯函数、可单测 | `checkFilePath` `contentScanPlan` `resolveSendFileTarget` `sanitizeCardText` `mediaKindOfHead` |
| `tools/websearch.js` | 联网搜索：按可排序的后端优先级依次尝试（内置免 Key 多引擎 + web seam 里注册的 provider，全部经网络阀门）；解析器对病态输入保持线性 | `runWebSearch` `meLooksRelevant` `classifySearchError` |
| `tools/imgsearch.js` | 图片反搜：TraceMoe / IQDB 等 + 图床上传 | `runImageSearch` `uploadToHost` |
| `tools/moli.js` | Moli 引擎封装：探测可执行文件 + 按 dsh-moli 1.1.20 同一套参数调 `moli fetch` | `meFindMoli` `meMoliFetchText` |
| `tools/imagegen.js` | 生图：OpenAI 兼容 `/images/generations`，含重试与任务轮询 | `generateImage` `parseImagePayload` |
| `tools/sticker.js` | 表情包图库（最大的工具模块）：目录即库 + 内容哈希索引 + AI 自动打标 + 按标签挑图；增量重建（size+mtime → sha1 变更才重打标）；并 re-export 图像元信息函数 | `createStickerLibrary` `loadIndexAt` `writeIndexAt` `listImageFiles` `seriesSummary` `visionPayload` `resolveStickerTarget` `parseTagReply` |
| `tools/sticker-gate.js` | 表情包发送闸门：概率 + 每群每小时上限 + 同图去重（内存态观感节流，不落盘） | `createStickerGate` `STICKER_GATE_DEFAULTS` `pickStickerSendStyle` |
| `tools/qr.js` | 自研二维码编码器（字节模式、纠错等级 M、版本 1..9），零依赖 | `encode` `chooseVersion` `toTerminal` |

### 2.6 会话层 `lib/session/`

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `session/session-service.js` | **SessionService**：`convos`/entry 唯一 owner——会话路由（`routeOf` 复用 `gateway/target.js` + `safeSessionId` + 分流/共享）、entry 生命周期（`getEntry`/LRU 忙会话保护）、回合作用域身份（`withTurnScope` / guest fail-closed）、entry 字段写入（入站上下文 / flow 记账 / turns / interrupt / cancelAll）、访客工具闸、**被引用消息收集**（`collectReplyContext` 拉取被引用消息并委托 `gateway/reply-context.js` 并帧）；被删除会话用 `revivedSessionId` 派生确定性 id 重建 | `createSessionService` → `routeOf` `sessionRoute` `getEntry` `entryForAgent` `collectReplyContext` `withTurnScope` `enterGuestTurnScope` `enqueue` `interrupt` `cancelAll` `scopedSessionId` `revivedSessionId` |
| `session/manager.js` | **兼容门面**：保留旧导出与 `createSession(deps)`，转发放到 `session-service.js` 的实现（P1-3 拆分） | `createSession` `scopedSessionId` `revivedSessionId`（其余 re-export 自 `session-service.js`） |
| `session/turn-queue.js` | **TurnQueue**：同会话串行队列、`pendingTurns` 统一记账（用户回合/授权续跑/主动回合）、`generation` 作废、到达顺序锁（同键串行 + 120s 超时兜底）；`entry.queue` 永远落成已决 promise | `createTurnQueue` → `acquireOrder` `enqueue` `pendingOf` `isBusy` `canEnqueue` `generationOf` `advanceGeneration` `isCurrentGeneration` |
| `session/notice-service.js` | **SessionNoticeService**（P1-2）：把系统通知投递到 QQ 会话对应的 DSH 会话 inbox——通知走 user 角色但 `source:{kind:<NoticeKind>, form:'notice', summary(≤120)}`（绝不冒充 `kind:'user'`）；delivery 支持 `wake`（followup）/ `steer` / `next-step`（send next-step false）/ `silent`（inject）；按 `dedupeKey` 去重、支持 `cancel` / `cancelEntry`；不直发 QQ、不调 LLM | `createSessionNoticeService` → `deliver` `cancel` `cancelEntry` `markConsumed` `inboxOf` `pendingNotices` `stats` `kinds` |
| `session/notice-kinds.js` | **NoticeKind 注册表**（P1-2）：通知种类（proactive 等）的 sourceKind / summary 模板 / 正文模板 / 唤醒语义 / 开关判定；summary 截断到 120（`boundNoticeSummary`）、静默标记归一（`normalizeNoticeReply` / `SILENCE_MARKERS`）、主动发言静态策略文本 `buildProactiveStrategyText`（挂 `qq:proactive` section provider 函数）；纯逻辑无 IO | `createNoticeKinds` `boundNoticeSummary` `normalizeNoticeReply` `buildProactiveStrategyText` `NOTICE_SUMMARY_MAX_CHARS` `NOTICE_DELIVERIES` `SILENCE_MARKERS` |
| `session/session-archive.js` | **归档召回 + 删除探测**：宿主「归档」集合里的 QQ 会话在被消息触发时拉回可见（`ArchivedSessionGate` 会 reject 归档会话的每一步、`create` 的 `reusable` 也排除它，不召回就是石沉大海）；`isDetached` 用「不在任何工作区账本」认出被**真正删除**的会话（dsh-session-manager 与 zh_pro 两种删除器都摘账本、但归档集合留不留 id 不同，所以判据取账本侧）。全 fail-soft | `createSessionArchive` → `recall` `isArchived` `isDetached` `stats` |
| `session/model-router.js` | 模型选择自动检测：DSH `agentDefaultModel`（可写）→ `llm`（只读）→ 本地 per-chat 偏好 | `createModelRouter` `createPrefsFile` |
| `session/workspace.js` | **StorageService 兼容门面**（P2-2）：保留旧导出，实现委托 `shared/storage.js`；`sessionWorkdir` 仍按 `safeSessionId` 拼会话目录 | `qqMsgRootSync` `safeSessionId` `isInside` `imageCacheDir` `resolveDocumentsDir` `sessionWorkdir` |
| `session/proactive.js` | 主动发言纯逻辑：时间窗、消息清洗、摘要（`summarizeSegments` 转发 `message/codec.js`）、事件/频率闸/话题归一、策略模型解析（P1-2 后不再承担直调 LLM；旧 `buildPrompt`/`parseDecision` 已在 R6 标注 `@deprecated legacy`，仅旧单测引用，不参与发送路径） | `parseClock` `buildDigest` `parseDecision` `allowSend` `topicKey` `topicRepeated` `analyzeEvent` `resolvePersonaText` `resolveStageModels` `summarizeSegments` |

### 2.7 平台接口层 `lib/api/`

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `api/group-admin.js` | 三路权限判定（静态名单/动态授权/本群身份）+ 群管理指令（拥有者/超管名单比较统一走 `api/authority.js`） | `createAdmin` → `resolveAuthority` `hasPerm` `handleAdminCommand` |
| `api/authority.js` | **AuthorityService（P1-4）**：拥有者/私聊/权限判据与 `turnSpeaker ?? speaker` 发言人快照的唯一实现——`isOwner` / `firstOwner` / `speakerOf` / `checkOwnerPrivate`（code 化）/ `checkOwnerCaller`（owner-settings 文案）/ `ownerPrivateGate`（qqauth/moli 文案）/ 历史鉴权权限辅助；各模块保留自己的错误文案 | `createAuthorityService` `isOwnerId` `firstOwnerId` `speakerOf` `checkOwnerPrivate` `isOwnerAuthority` `authorityHasAnyPerm` |
| `api/group-actions.js` | 群管理动作表：动作 → 权限名（必填）+ OneBot 请求构造；工具与指令共用 | `GROUP_ACTIONS` `GROUP_ACTION_NAMES` `PERMISSION_LIST` `assertGroupActions` |
| `api/qq-bind.js` | 官方 Bot 扫码绑定状态机：二维码回调、凭据回调、刷新/取消（SDK 动态 import） | `createQqBind` `loadOfficialConnect` |

### 2.8 传输层 `lib/transport/`

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `transport/index.js` | 协议名 -> 适配器路径的注册表（新增协议只改这里） | `resolveAdapterPath` `ADAPTER_ENTRIES` `supportedProtocols` |
| `transport/adapters/onebot11.mjs` | OneBot 11：正向/反向 WS + HTTP API | 脚本本体（默认协议） |
| `transport/adapters/onebot12.mjs` | OneBot 12：WS + `POST /`；字符串 id，`mention`/`reply` 段 | 脚本本体 |
| `transport/adapters/satori.mjs` | Satori：`WS /v1/events` + `POST /v1/{resource}.{method}` | 脚本本体 |
| `transport/adapters/milky.mjs` | Milky 1.3：`WS /event` + `POST /api/:api` | 脚本本体 |
| `transport/adapters/qq-official / acid-uds.mjs` | QQ 开放平台 API v2：WS 网关或 Webhook（Ed25519 签名） | 脚本本体 |
| `transport/onebot-adapter.mjs` | 兼容入口，仅一行 `import './adapters/onebot11.mjs'` | — |
| `transport/bridge/CONTRACT.md` | **写新适配器的权威指南**：stdio 帧定义、消息段归一、骨架代码 | —（文档） |
| `transport/bridge/ws.mjs` | 手写 RFC 6455：帧编解码、正向/反向 WS、链路集合、指数退避重连；握手超时 + open 后才算链路 + 任意失败都重试 | `connectForward` `startReverseServer` `createLinkSet` `decodeFrames` |
| `transport/bridge/stdio.mjs` | stdio 帧工具：发射器、发送队列（限速）、stdin 命令循环 | `createEmitter` `createSendQueue` `installStdin` `postJson` |

### 2.9 公共层 `lib/shared/`

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `shared/errors.js` | 全仓唯一 `describeError`（Error / 字符串 / null 的文本口径只有一处；`config.js` 门面继续 re-export 兼容旧导入） | `describeError` |
| `shared/logger.js` | 统一日志出口（P1-5）：`createLogger({tag,sink})` → `{log,error,raw,append,child}`；默认输出 `[dsh-qq-bot] <line>`，生产模块注入 logger、测试可换 sink（不再到处 `console.*` / `__setSearchLogger` 生产用法） | `createLogger` `DEFAULT_LOG_TAG` |
| `shared/http.js` | HTTP **传输机制**：直连 / CONNECT 隧道、超时、体积上限、截断语义。判定在 `valve/network/policy.js`，用哪个代理由阀门安装的解析器决定（`__setProxyResolver`），这里只负责「怎么出站」 | `multiEngineRequest` `fetchUrlViaProxy` `webSearchPost` `publicFetch` `currentProxy` `__setProxyResolver` |
| `shared/compat.js` | DSH 版本兼容自检（0.4-only 基线：`SUPPORT_FLOOR='0.4.0-0'`、`SUPPORT_CEILING='0.5.0-0'`；timer 固定注入 `std:timer`，不再维护 0.2/0.3 兼容分支；保留版本比较供状态展示） | `SUPPORT_FLOOR` `SUPPORT_CEILING` `compatibilityInfo` `detectDshVersion` `compareVersions` `describeCompatibility` |
| `shared/imagemeta.js` | 图像元信息：扩展名 ↔ mediaType、按真实内容嗅探格式。与业务无关，凡判断/描述图片格式的地方都可复用 | `IMAGE_EXTS` `MIME_BY_EXT` `isImageExt` `mediaTypeOf` `sniffImage` |
| `shared/gif.js` | GIF 解码（纯 JS）：调色板 / 透明索引 / 隔行 / 局部帧合成；解第 N 帧到 RGBA，或取首帧转 PNG | `decodeGifFrame` `gifFirstFrameToPng` |
| `shared/png.js` | 手写 PNG 编码器（RGBA / 8bit / 无滤波），只用 `zlib.deflateRawSync`，不引图形库 | `encodePng` |
| `shared/secret-scan.js` | 敏感内容识别与脱敏：字段名 / 已知前缀 / 裸长串三类规则；UUID、git 哈希、连字符英文不误报；`masked` 用于拒绝后的脱敏副本 | `scanText` `scanHits` |
| `shared/whitelist.js` | 白名单目录内路径判定：**必须 realpath 后再比边界**（纯字符串前缀挡不住符号链接）；四处本地图片判定共用这一份实现 | `resolveInsideDir` `resolveInsideDirAsync` |
| `shared/storage.js` | **StorageService**（P2-2）：QQ_msg 根路径唯一归属（resolveDocumentsDir / qqMsgRootSync / safeSessionId / isInside / imageCacheDir）；subdir/file 声明相对路径、readJson/writeJson（临时文件 + rename 原子替换）、appendJsonl、ensureDir、writeFile/readFile、listDir/stat、removeTree（withinRoot 越界拒绝）/removeFile；`createStorage({rootSync})` 可注入自定义根；session/workspace.js 保留旧导出 | `createStorage` `storage` `qqMsgRootSync` `safeSessionId` `isInside` `imageCacheDir` `resolveDocumentsDir` |
| `shared/stream-text.js` | 从 DSH `llm.stream` 分块取正文：`text-delta` → `block-end` → `reasoning` 三级互斥兜底（识图 / 表情包打标共用；主动发言已改走常规回合不再使用） | `collectStreamText` |
| `shared/protocol-capabilities.js` | **ProtocolCapabilities（P2-1）**：由 `protocol + config` 派生内部能力描述符（复用 `message/outbound/capabilities.js` 的 `capabilitiesFor` 事实表）；统一 `officialMarkdownEnabled` / `shouldStream` / 按钮卡 / qq_send_file 注册与执行 / 流式开关 / 行内媒体策略等协议判断，旧函数保留薄包装 | `capabilitiesOf` `protocolCapabilitiesFor` `officialMarkdownEnabledFor` `supportsApprovalCards` `supportsSendFileTool` `streamingEnabledFor` `inlineMediaStrategyOf` `shouldStreamFor` |

### 2.10 浏览器侧

| 文件 | 职责 |
| --- | --- |
| `client/settings.js` | 插件详情页配置区（手写 `__ModuleLoader__` bundle，只依赖 react）。**模块 id 与插槽 key 都必须是 npm 包名**，设置命名空间 `NS` 仍是条目 id `dsh-qq-bot`（见「身份契约」）。内嵌一份二维码编码器副本（与 `lib/tools/qr.js` 重复，由 `test-qr-consistency.mjs` 逐位比对防漂移）；`lib/client/**` 被 `tsconfig.json` 排除在 typecheck 外，行为由 `test-client.mjs` / `test-qr-consistency.mjs` 守 |

**扩展点**：加协议 → 新写 `lib/transport/adapters/<协议>.mjs` + 在 `lib/transport/index.js` 与 `lib/config.js` 各加一项；加 Agent 工具 → 在 `lib/tools/registry.js` 的 `TOOL_SPECS` 声明表加一条（名字/工厂/条件/日志）+ 新建 `tools/defs/<tool>.js`，要在设置页露出参数就再往 `lib/tools/` 丢一个 `{group, defaults}` 的 JSON（**不用改 `config.js`**，它会自己扫到）；加 HTTP 路由 → 在对应 `gateway/routes-*.js` 的声明表加一条（id/path/method/handler）并经 `gateway/index.js` 的 `ROUTE_MOUNTS` 挂载（guard 由 `route-kit.js` 的 `HttpRouteRegistry` 强制包装，缺 guard 拒绝挂载）；调阀门优先级 → 只改 `lib/valve/index.js` 的 `STAGE`。

**测试与发布**：`test/run-all.mjs` 汇总 **84 个套件 / 3694 项**（0.15.0 审计基线 52 个；P0 新增 13 个（`test-message-codec` / `test-outbound-placeholders` / `test-outbound-translator` / `test-target` / `test-safety-fixes` 与 P0-5 的 8 个薄弱模块套件）；P1 新增 10 个（`test-outbox` / `test-outbound-wiring` / `test-session-service` / `test-turn-queue` / `test-notice-service` / `test-admission-pipeline` / `test-authority` / `test-vision-service` / `test-inline-placeholders` / `test-services-split`）；P2 新增 6 个（`test-protocol-capabilities` / `test-storage` / `test-adapter-client` / `test-tool-registry` / `test-route-registry` / `test-image-hint-context`）；R4-R6 新增 4 个（`test-reply-context` / `test-hot-reload` / `test-observability` / `test-composition`）；含 6 个协议适配器套件：onebot11 / onebot12 / satori / milky / qq-official / acid-uds，以及阀门/组装/权限/设置/搜索/生图/历史/授权链路/表情包/主动发言/客户端等）。每个协议都自带零依赖假协议端（OneBot 11 的是 `test/mock-onebot.mjs`，其余在各自 `test-adapter-*.mjs` 内）；`npm test` 即跑全部，且按 `SUITE_BASELINE` / `SUITE_BASELINE_SKIPPED` 双表校验断言项数（有意增删断言时同步维护；`test-security.mjs` 另校验文档里的总数与基线求和一致）。逐套件清单见 [DEVELOPMENT.md](DEVELOPMENT.md) 的套件表。进 npm 包的只有 `lib/`、`cordis.patch.yml` 与根目录文档（见 `package.json` 的 `files`），`test/`、`examples/` 只在仓库里。

## 3. 关键数据流

### 3.1 入站消息（以群消息为例）

| # | 位置 | 做什么 |
| --- | --- | --- |
| 1 | `lib/transport/adapters/*` | 收协议事件，归一成 CONTRACT 的 `message` 帧写 stdout（文本、图片数/URL、`reply_to`、段数组、`self_id`、`channel_id`） |
| 2 | `gateway/adapter-events.js`（plugin 接线） | 按行切 JSON、按帧分发；`message` 交给 `acceptMessage` |
| 3 | `gateway/admission/*.js`（InboundPipeline） | 有序 stage：`dedupe`（入站去重）→ `policy`（自过滤/开关/无主 fail-closed/白名单/偷表情包）→ `commands`（**CommandRegistry**：群管理指令 → `/model` → `/auth` → `/flow`，命中即结束不进模型）→ `mention`（commandPrefix / 回复 bot / @ 判定与剥离）→ `reply-context`（抓取被引用消息图片与正文并并帧）→ `compose`（空正文占位 / 长度截断；引用正文由 turn-runtime 经 `quote-context.js` 动态注入） |
| 4 | `session/session-service.js routeOf/getEntry` | 按拥有者/访客取或建会话（`sessionController.create` + `resolveAgent`，只建一次）；**取或建之前先做归档召回**（`session-archive.js`，否则宿主的归档闸门会 reject 整回合）；entry 索引/字段写入唯一 owner（`speaker`、`currentFrame`、`withTurnScope` 回合作用域身份） |
| 5 | `session/turn-queue.js` + `gateway/turn-runner.js` | `enqueue` 串行 + `pendingTurns` 记账 + `generation` 作废；`TurnRunner.runUserTurn` → `turn-runtime.runTurn`：设回合作用域 `dshAllowed` → `describeImages`（provider/model 都留空 → 图片作附件直传会话；至少填一项 → 视觉服务描述后并入）→ `agent.followup` → `agent.whenIdle` |
| 6 | `turn-runner.extractReply` + **OutboundService**（`outbound/outbox/translator`） | 只取本条用户消息之后的新 assistant 文本；按行内占位符 / `[/br/]` 分条 / 流式能力编译成既有 `send` 帧经 outbox 发送；回合结束清理图片缓存 |

回合必须走 TurnQueue / `entry.queue`（`SessionService.enqueue`）：同会话并发会让 `whenIdle` 等错回合、`dshAllowed` 互相覆盖；排队期间身份由 `withTurnScope` 回合快照固化。

### 3.2 出站发送

| 步骤 | 位置 | 形态 |
| --- | --- | --- |
| 1 | 业务调用点（turn-runner / tools defs / qq-approval / auth-flow / flow-delivery / stream） | 构造 `OutboundEnvelope`（显式 `MessageTarget`、`content` 块或 `text` + 行内 `placeholders`、`reply`、`meta`）交 OutboundService（`gateway/outbound.js`） |
| 2 | `message/outbound/translator.js` `compileOutbound` | 纯函数：占位符展开成文本/媒体交错块；`[/br/]` 拆多条独立消息（引用只放首条、不套自动气泡）；能力表决定降级（qq-official 默认标签降级/可 `inlineSequence` 有序多帧并标 degraded）；超长切条不切开媒体；纯文本快路径逐字段等于旧 `sendReply` 帧；只产出既有 `send`/`stream`/`action` 帧 |
| 3 | `message/outbound/outbox.js` | 同会话串行队列；按 `scheduledDelayMs` 累积延迟调度（气泡间隔）；每帧带唯一 `echo` 写适配器；等 `send_result`（ok→`delivered` / 失败→`failed`；超时或适配器退出→`accepted`）；action 帧走 `callAdapterAction`（actionFirst 私聊回退） |
| 4 | 适配器 | 进 `createSendQueue`（`gapMs` 节流，默认 350ms；Milky 规范频控默认 900ms）；翻译成协议 API；回 `send_result{ok, echo, message_id, error}`，发送失败也回帧、不抛到顶层 |

引用回复只在群聊且 bot 被点名时附加（`reply_to`）：自动分片每片都带，显式 `[/br/]` 拆出的多条消息只首条带。流式只在能力允许（qq-official 私聊 + `msg_id`）且无媒体占位符 / `[/br/]` 时使用；遇媒体占位符或 `[/br/]` 自动关闭 stream 回退普通发送。

### 3.3 动作调用（群管理、查历史、查被回复消息）

`AdapterClient.call(action, params, timeoutMs)`（默认 12s；动作名收在 `gateway/adapter-client.js` 的 `ADAPTER_ACTIONS` 语义映射：`getMessage` / `getLoginInfo` / `getGroupMessageHistory` / `getGroupMemberInfo` / `sendPrivateMessage` / `deleteMessage` / `uploadPrivateFile` / `uploadGroupFile` 等，其它模块不再各自手写动作字符串）写一行 `{type:'action', action, params, echo}` → 适配器**映射成该协议的 API**（映射不了就回 `ok:false`）→ `action_result{action, echo, ok, data, error}` 按 `echo` 兑现 pending Promise；超时 resolve 成 `ok:false` 而不是挂死。

调用方：群管理指令与 `qqgroup` 工具、`qq_history` 工具、主动发言取历史、`isReplyToSelf` 查 `get_msg`、产物上传、授权私聊回退等。

### 3.4 拥有者改设置（qqconfig 工具）

1. `checkCaller`：身份只取自当前会话的 `entry.speaker`，**只允许拥有者私聊**；工具参数里的 QQ 号一律不作数。
2. `show / propose / apply / cancel`：`propose` 只校验不写盘，返回一次性确认码（TTL 5 分钟，绑定 owner + path + value + revision）。
3. 白名单 `SPECS`（群/私聊开关、白名单、回复长度、主动发言…）；密钥、连接参数、`auth.owners` 等按 `DENY_PREFIXES` 整段前缀硬拒。**没列进 `SPECS` 的一律拒绝**（白名单是唯一来源，不是黑名单的补充）。
4. `apply` 前复核 `revision`（期间被别人改过就作废），再 `ctx.settings.update(ns, patch, revision)` —— schema 校验 + 原子写 + 热重载，本模块不写任何 YAML。
5. 限流（每小时 6 次 / 每天 30 次）+ 审计行追加到 `<QQ_msg>/qqbot-config-audit.jsonl`。

### 3.5 废弃配置自动清理（升级删字段之后）

1. 起点：DSH 写设置是**合并**语义（`settings.write()` 最后一步 `mergeLayers(strip(raw, form), next)`）——只替换 schema 认识的字段。
   版本升级删掉的键不会进入 `next`，于是永远留在 `cordis.patch.yml` 里；Schemastery 对未知键也不报错，它们既不生效也不会自己消失。
2. 触发：插件启动后（延时 1.2 秒）与每次保存设置（`loader/volatile-update`，延时 0.3 秒）各跑一次 `cleanupStaleConfig()`。
3. 识别：`configEditor.configuration()` 里按 id / name **精确匹配**本插件那一行，取 `override`（profile 层）交给
   `staleConfigPaths()`；它沿 schema 的 `dict` 下钻，schema 里没有的键按**最浅的一层**报出来（整段未知只报父键）。
   路径用键名数组表示，键名本身带点（`a.b`）也不会被拆成嵌套路径。
4. 写回：`configEditor.edit()` 是唯一能真正删键的入口（`settings.update / mutate` 都是合并，删不掉）。
   基座用 profile 层的 `override`，不用回调给的 `current`——`current` 是各层同 id 后行整段替换后的最终配置，
   拿它当基座会把上层 patch 抄进 profile 行。
5. 收尾：没有废弃键时一次盘都不写；删掉的键连同旧值打进日志。写回对 loader 属于非 volatile 变更，
   会重挂一次插件（适配器断连重连），一次性，不会自激。


### 3.6 编排工具闸门与产物投递（`flowAuth`，默认关）

| # | 位置 | 做什么 |
| --- | --- | --- |
| 1 | `session/session-service.js` 接管块 | 开关打开时，在**本 agent 的 tools 作用域**里给 `subagent` / `subagent_fork` / `spawn_teammate` / `workflow` / `moli_fetch` 各注册一个同名遮蔽层（名单以 `flowAuth.gatedTools` 为准）：先问闸门，放行才把参数原样转给被遮蔽的实现；单个工具注册失败就退回 `tools.restrict({deny})` 收掉它 |
| 2 | `valve/security/flow-auth.js` | `requestAuth` 记一条待授权；私聊里 `/auth <6位码>` 命中即 `consumeToken`（30 秒窗口、同窗口不可重放、连错 5 次锁 15 分钟），落成一条 **grant** |
| 3 | `session/session-service.js` guard | 工具真正执行前查闸门：一次 grant 只够一次消费；放行时记一笔账，同一回合里遮蔽层不再二次消费 |
| 4 | `entry.turnSpeaker` | 身份按**回合快照**固化——排队期间别人插话，不会把访客的调用判成拥有者的 |
| 5 | `session/workspace.js sessionWorkdir` / StorageService | 开关打开时给会话独占 `QQ_msg/<会话id>`；这一轮跑完只扫这个目录里新增/改动的文件（隐藏文件跳过、符号链接不跟、`flow.maxBytes` / `flow.maxFiles` 截断） |
| 6 | `gateway/flow-delivery.js`（经 OutboundService） | 按 `flow.deliver` 回传（默认私聊，`group:<群号>` 丢群，`none` 只回文字）：打包经 `artifact-collect.js`，上传走 `outbound.upload`，摘要走 `outbound.sendReply`；打包输入经 `artifactInputLines` 归一化，防 `zip -@` 把文件名当参数 |

中间发言（interim）走同一条发送队列：先发一条无引用的短句，本轮结束后的结论才带 `reply_to`，用户不必等整轮跑完才收到第一声。

### 3.7 审批与授权卡（`qq-official`）

| # | 位置 | 做什么 |
| --- | --- | --- |
| 1 | `gateway/host-services.js`（plugin 接线） | 用 `{ global: true, prepend: true }` 挂 `approval/request` 瀑布，抢在宿主默认回答者之前；`entryForAgent` 命不中（网页会话 / 子代理）就 `next()` 交回 |
| 2 | `gateway/qq-approval.js parkDsh` | 发卡并挂一条 pending，返回 Promise：点击 → `allowed-once` / `rejected`，超时或 abort → `cancelled`；卡发不出去返回 `null`，调用方 `next()` |
| 3 | `session/session-service.js` guard | 流程授权闸拦下后调 `offer()`：同步发卡并改提示文案，模型重试同一工具时闸门再判 |
| 4 | `transport/adapters/qq-official.mjs` | `INTERACTION_CREATE` 翻成 `sub_type='interaction'` 的 message 帧，带 `button_data` / `clicker_id` 与 `selfId` 点名 |
| 5 | `gateway/qq-approval.js handleInteraction`（发卡/回执经 OutboundService `deliverSync`） | 解 nonce → 校验点击者 → 结掉 pending：A 通道回审批结果，B 通道签一次性 grant（`flowAuth.grantByApproval`） |

两条通道都只对 `qq-official` 成立：按钮卡依赖 `msg_type=2` + `keyboard`，其它适配器不认，
发过去就是「一张点不动的卡 + 审批空等到超时」。所以设置页的 `when` 之外，代码里还有一层协议硬挡。

### 3.8 文件发送（`qq_send_file`，仅 `qq-official`）

| # | 位置 | 做什么 |
| --- | --- | --- |
| 1 | `tools/defs/qq_send_file.js` + `tools/registry.js` | 只在官方协议下注册（ProtocolCapabilities `supportsSendFileTool`）；`execute` 里再判一次协议（切换协议后没重注册也挡住） |
| 2 | `tools/defs/qq_send_file.js` | 拥有者闸：读本回合快照的发言人，非拥有者直接拒（连审批都碰不到）；Web 会话要显式开 `admin.allowConsole` |
| 3 | `tools/send-file.js resolveSendFileTarget` | 默认目标 = 拥有者私聊（群里要的也不落群）；显式 `target: group:<id>` 才往群发 |
| 4 | `tools/send-file.js checkFilePath` | 路径闸：允许根 = 会话 cwd（`agent.cwd`，默认配置下就是 `QQ_msg` 根）+ `sendFile.extraRoots`；两侧 realpath 后比边界，软链绕不过去 |
| 5 | `tools/send-file.js contentScanPlan` + `shared/secret-scan.js` | 内容闸：≤2MB 的非媒体文件读出来扫凭证/私钥/卡密；媒体按魔数放行；超限的非媒体不扫内容但强制审批（fail-closed） |
| 6 | `tools/defs/qq_send_file.js` → `approval.request` | 需要审批时走 dsh 的审批服务（QQ 协议下由 `gateway/qq-approval.js` 转成私聊按钮卡）；拒绝/超时都不发 |
| 7 | `transport/adapters/qq-official.mjs` | 发送：图片走图片通道，其余走 `upload_group_file` / `upload_private_file` → `/files` 换 `file_info` → `msg_type=7` |

已知边界（媒体不扫内容、2MB 扫描上限、脱敏只是正则打码）见 `docs/SECURITY.md` 的「文件发送」一节。

### 3.9 主动发言与系统回合（会话通知驱动常规回合，P1-2 已落地）

**链路（当前实现）**：

```
ProactiveScheduler（proactive-surface.js：定时 + 确定性闸门：免打扰/新消息数/事件闸/频率/话题冷却/dryRun）
  └─ 到点只决定「要不要问一次」→ NoticeKind('proactive')（notice-kinds.js：summary/正文模板/唤醒语义）
       └─ SessionNoticeService.deliver({ entry/route, kind, cue, summary, content, delivery:'wake'|'steer'|'next-step'|'silent', dedupeKey })
            └─ createUserMessage({ content, source:{ kind:'qq-proactive', form:'notice', summary: boundNoticeSummary(summary ≤ 120) } })
               （宿主 @deepseek-ai/dsh-llm 可用就用宿主的；缺失时用 notice-service 本地等价实现）
                 └─ wake: agent.followup(msg) / steer: agent.steer(msg) / next-step: agent.send(msg,'next-step',false) / silent: agent.inject(msg)
                      └─ DSH 常规会话回合（同一 agent / 同一 session；主动发言静态策略 qq:proactive section，order 210，provider 函数读配置）
                           └─ TurnRunner.runNoticeTurn（gateway/turn-runner.js）
                                · 入 TurnQueue 串行 + pendingTurns 记账 + guest 身份作用域 enterGuestTurnScope（拿不到 owner/群管理权限）
                                · 可选发言模型在该回合内切换并恢复；超时 cancel({kind:'disposed'}) 且保留 guest 快照 fail-closed
                                · extractReply 只取该通知消息之后的 assistant 文本；normalizeNoticeReply 空回复/[静默] 静默丢弃
                                └─ OutboundService.send(显式 MessageTarget, reply, { source })（gateway/outbound.js → outbox → 适配器 send 帧，冻结契约不变）
                                     └─ 仅在真实出站后记录 sentTimes / topics / lastSentAt / lastSentText
```

要点与约束：

- **不再有独立直调 LLM 的旁路**：`proactive-surface.js` 已删除 `ctx.llm.stream` 判断模型与 3 次重试，也不再拼伪 user trigger 或合成 frame 调 `sendReply`；旧 `turn-runtime.runProactiveTurn` / `runProactiveTurnBody` 与 7 个旧辅助已删除。
- **notice 语义**：`source.form === 'notice'`、`source.kind !== 'user'`、summary ≤ 120 字（`CONTEXT_SUMMARY_MAX_CHARS`）；`delivery` 支持 `wake` / `steer` / `next-step` / `silent`；按 `dedupeKey` 去重，可 `cancel`/`cancelEntry`，`markConsumed` 收尾；通知服务本身不直发 QQ、不调 LLM。
- **身份隔离**：通知回合固定 guest 身份；不能继承或改写上一条真实消息的 `turnSpeaker`（`withTurnScope` / `enterGuestTurnScope`）；超时/取消不残留 `pendingTurns` / inbox 孤儿。
- **路由一致**：群 → 会话解析复用 `SessionService.routeOf`（`target.js routeOf` + `safeSessionId` + 分流/共享）；分流模式无法确定时显式降级记日志，不留孤儿会话。
- **系统续跑**：`auth-flow.resumeAfterAuth` 同样经 `TurnRunner` / `TurnQueue` 入队记账（与用户回合、通知回合共用同一串行队列）。
- 对应测试：`test-notice-service.mjs`、`test-proactive-round.mjs`、`test-proactive-wiring.mjs`、`test-session-service.mjs`、`test-turn-queue.mjs`。

### 3.10 统一出站、行内占位符与 `[/br/]` 分气泡（P0-2 模型 + P1-1 / P1-4 已落地）

**链路（当前实现）**：

```
业务调用点（TurnRunner 回复 / tools defs 的 qqbot send·qq_draw·qq_sticker·qq_send_file / qq-approval 卡片与回执 /
            auth-flow 私聊提示 / flow-delivery 产物上传 / 流式桥 / 中间发言）
  └─ OutboundService（gateway/outbound.js）：目标解析（targetOfFrame / targetOfEntry 显式 MessageTarget）+ 组装 OutboundEnvelope
       └─ translator.compileOutbound(envelope, ctx)（message/outbound/translator.js，纯函数）
            · 行内占位符 → 文本/媒体交错块；[/br/] 拆多条独立消息；能力表决定降级；超长切条不切开媒体
            · 纯文本快路径逐字段等于旧 sendReply 帧；只产出既有 send / stream / action 帧
       └─ Outbox.deliver（message/outbound/outbox.js）
            · 同会话串行队列；scheduledDelayMs 累积延迟调度（气泡间隔 bubbleGapMinMs/MaxMs）
            · 每帧唯一 echo 等 send_result：ok→delivered / 失败→failed / 超时或适配器退出→accepted
            · action 帧继续走 AdapterClient.call（actionFirst 私聊回退、上传文件）
                 └─ 适配器（冻结契约不变）
```

**行内占位符语义（强制口径）**：

- 一条消息正文里特殊内容用**行内占位符**与文本混排——参照 HTML 命名（`br`/`img`）：`这是一条消息a[/img/]后半[/br/]下一条气泡`；同一气泡内的普通换行直接写换行，不做占位符处理；
- 同一个 `send` 帧内按出现顺序还原成文本/媒体段（如 `[text, image, text]`），**绝不拆成单独一条只有图片/表情包的消息**；
- 语法：只认 `[/.../]`。`[/img/]`（图片/表情包，统一 `img` 标签；同回合多张用 `[/img/]`、`[/img#2/]` 等编号，绘图与表情包混用时各用各自返回的 token，不串图）/ `[/br/]`（断开成多条 QQ 消息/气泡，任意位置生效，后续换行被吃掉）/ `[/img#n/]` 显式绑定（1-based，优先于 FIFO）/ `[/文件:…/]` / `[/@123456/]` / `[/引用:123/]` / `[/卡片:…/]` / 复合别名 `[/img&sticker/]`；反斜杠转义 `\[/img/]` / `\[/br/]` 按字面输出；可识别占位符未绑定（被闸门拦截或没有对应条目）直接丢弃 token，**绝不原样发到 QQ**；普通方括号文本（如 `[图片]`、`[1/2]`）按字面保留；alt 降级；
- 分片（chunk）不切开占位符（`chunkProtected`）；引用（`reply_to`）只挂首帧；显式 `[/br/]` 把回复拆成多条独立 send 帧（每条内仍保序保留文本/媒体；引用只放首条；不套自动气泡拆分；`\[/br/]` 转义为字面）；
- 协议能力表（`message/outbound/capabilities.js`，逐项对照冻结适配器）：onebot11 / onebot12 / satori / milky / acid-uds 在同一 `send` 帧内按序混排文本与媒体；qq-official 单帧无法交错，默认原地降级为单条标签文本（保持既有文本/媒体顺序），配置 `reply.inlineSequence` 时可选有序多帧并标 `degraded`；
- 流式：只有能力允许（qq-official 私聊 + `msg_id`）且纯文本无占位符、无 `[/br/]` 才走 stream；遇媒体占位符或 `[/br/]` 自动关闭 stream 回退普通发送；
- 模型侧提示：`gateway/reply-hints.js` 生成 `qq:reply-hints` provider section（order 80，按协议能力与 `reply.inlineSequence` 动态派生、配置不变时逐字稳定，不破坏 prompt 缓存）；`gateway/reply-media.js` 登记本回合工具产生的图片/表情包 token（`qq_draw` / `qq_sticker` 的 `send:false` 返回 `[/img/]` / `[/img#n/]`，表情包行内同样过闸门），最终回复发送时取出交 outbox（用完即清）。

### 3.11 系统提示段与动态上下文按需注入（P2-3 已落地）

- **系统提示段**（`systemPrompt.section`，agent 作用域）：`qq:persona`（60）、`qq:output-style`（70）、`qq:reply-hints`（80）、`qq:proactive`（210，主动发言策略）。四段全部是 provider 函数：每个 agent 只注册一次 `.section()`，每次组装现读当前配置（人格 / `reply.stylePrompt` + 官方 markdown 追加提示 / 协议能力与 `reply.inlineSequence` / 主动发言策略），配置变化时由 DSH 自动追加替换型 system/message，不变零开销；当前配置为空时人格/风格段暂不注册，仍由首轮消息回退提示兜底。order 取 60/70/80，排在宿主 `DEPLOYMENT_PERSONA_PREFIX`(0) 与 `BEHAVIOR_PROGRESS_UPDATES`(100) 之间，避开 100 撞号（同 order 按段名码点排序会让相对次序不稳定）。`reply.imageHint` **不再**作为静态段常驻。
- **图片提示按需注入**（`gateway/image-hint-context.js`）：注册 DSH 0.4 `agent/pre-step` 瀑布（`prepend:true`，agent 作用域）。只有当本步领取的 user 消息真的带图（image 内容块或 `[图片<name>]` / `[图片描述]` / `[被回复消息的图片]` / `[图片文件]` 标记；裸字面 `[图片]` 不算）才插入一条带 source 的 snapshot 用户消息（`<system-reminder>` 包裹，`source:{kind:'qq-image-hint', form:'snapshot', sections:[{name:'qq:image-hint', text}]}`），按消息 id 去重（同 step/同回合不重复累积；新图消息或压缩后再次注入）；每次注入读当前 `reply.imageHint`（热更新即时生效），留空不注入。
- **为什么不用 `systemPrompt.context()`**：context() 会贡献进整份 runtime-context 快照（含工作目录/文件策略等，实测 ~825 字符 ≈ 271 token），按 sections 整体去重；图片提示随步骤开/关会让整份快照反复重发。pre-step snapshot 只带这一小段（~73 token + 包装），纯文字回合零注入。
- **引用（回复）正文按需注入**（`gateway/quote-context.js`）：被引用消息正文不再拼进用户消息正文（`admission/compose` 只处理空正文占位与用户正文长度截断）。`turn-runtime` 用 `buildQuotedReplyBlock` 生成安全引用块（单行化 / 方括号折全角 / 控制符清洗 / 超长截断），按本条消息 id 登记；`agent/pre-step` 领取到该消息时追加一条 snapshot 用户消息（`source:{kind:'qq-quote-context', form:'snapshot', sections:[{name:'qq:quote-context', text}]}`，`</system-reminder>` 闭合标签已转义），按消息 id 只注入一次，回合收尾清理未消费登记。引用块 cap 与用户正文互不挤占。
- **降级**：宿主缺 `agent.ctx.on` 或注册抛错时 `createImageHintInjector` / `createQuoteContextInjector` 返回 false，`turn-runtime` 走旧的回退路径：图片提示内联进带图消息、引用块内联回用户消息正文。对应测试：`test-image-hint-context.mjs`、`test-reply-context.mjs`、`test-flow-resume.mjs`、`test-plugin.mjs`。

## 4. 设计取舍

| 决策 | 为什么 |
| --- | --- |
| 适配器跑独立子进程 | DSH 动态插件沙箱不提供 `fetch`/`WebSocket`；子进程能用完整 `node:*`，适配器崩溃也不带垮插件（由 `scheduleRestart` 退避重启） |
| 零依赖手写 WS | 插件以单文件/包分发，不引 `ws`；`lib/transport/bridge/ws.mjs` 一处实现，六个适配器与测试共用 |
| 中间表示沿用 OneBot 11 风格段 | 0.9 及以前的插件内核已按它写；新协议只做双向翻译，内核零改动即可接六种协议 |
| 段数组优先、`text` 兜底 | 保留 `at`/`image`/`reply` 结构（引用回复、识图、群指令都要）；`text` 只给模型看，图片用 `[图片]` 占位 |
| 适配器与插件走 stdio 换行 JSON | 跨平台、不占端口、可以单独手跑适配器调试（手打一行 JSON）、`echo` 天然关联请求与响应 |
| 适配器只回结果不回异常 | 发送/动作失败统一回 `ok:false` + 可读 `error`，插件不感知协议细节 |
| 权限三路并行取并集 + fail-closed | 静态名单、群维度动态授权、本群身份互补；查不到就按最低权限 |
| 访客工具闸用白名单 + 每次执行求值 | 黑名单易漏（如 PTC 的 `run_code`）；按消息增删工具会让工具面抖动、多耗 token，故用可变标志位 |
| 发送走队列限速 | 平台有频控；每适配器自带 `--send-gap-ms`，默认 350ms（Milky 900ms） |
| `reply` 段不写进正文 | 写 `[回复]` 会让「引用 + `/mute`」的正文以 `[回复]` 开头，斜杠不在首位，群指令永远匹配不上 |
| 同名接管而非替换 | 高危工具本来就不该展示给一般对话 bot；在本 agent 的 tools 作用域里同名覆盖，DSH 正常会话的工具面完全不受影响，插件卸载后原样恢复 |
| 授权一次性消费 + 30 秒窗口 | 动态码会被截图/转发，所以只放行一次调用、只认当前 30 秒窗口（要求 NTP 对齐）；代价是每轮都要有人在私聊里回一条 |
| 回合身份快照 | 守卫读的是回合开始时的发言人；若读实时发言人，排队期间插话的访客就能被当成拥有者 |
| 产物只扫会话自己的目录 | 共用 `QQ_msg` 根时「谁写的新文件」分不出来，共用必然串会话，所以开关打开就独占一个会话目录 |
| 代理由阀门持有、工具只声明意图 | 工具能自己决定「不走代理」等于留了一条绕过出口管控的通道；代理串收到阀门一处，`webSearch.proxy` 改一次全局生效，也杜绝了「某个工具忘了传 proxy」的漂移（历史上三处调用方漂移成三种语义） |
| 中间发言先出声、结论再引用 | 长任务里用户先收到「在做」，最终答案才带引用；两者走同一发送队列，顺序不会乱 |
| 主动发言/系统回合走会话通知（P1-2 已落地） | 旧旁路直调 LLM 会绕过系统提示/人格/工具/权限；现由 proactive-surface 只做确定性闸门，投 notice 进常规回合：`source.form='notice'`、summary≤120、非 `kind:'user'`，与用户回合共用 TurnQueue 与 OutboundService（见 3.9） |
| 行内占位符与分气泡 `[/br/]`（P0-2 模型 / P1-1·P1-4 已落地） | 一条消息正文里文本与媒体按序混排（如 `a[/img/]b`），同一 `send` 帧内还原为文本/媒体段，绝不拆成只含媒体的独立消息；绘图与表情包同回合同用 `img` 标签时按 `[/img/]`、`[/img#2/]` 唯一编号绑定；`[/br/]` 任意位置拆多条独立消息、每条内仍保序（同气泡普通换行不做占位符处理）；被闸门拦截/未登记的媒体 token 丢弃不泄漏且文字仍发；不能交错的协议（qq-official）默认原地降级，`inlineSequence` 可配置有序多帧并标 `degraded`（见 3.10） |
| 统一出站走信封 + outbox（P1-1） | 9 条业务发送路径收口为一处：发送顺序、延迟气泡、echo 回执、超时 accepted、文件上传都由 outbox 管；纯文本快路径保留旧帧字段逐字一致，适配器契约零改动 |
| 图片提示按 agent/pre-step 按需注入（P2-3） | imageHint 只在真带图的步才注入小 snapshot；纯文字回合零注入、不随图片开关重发整份 runtime-context 快照（见 3.11） |
| 协议能力只维护一张事实表（P2-1） | 6 协议差异集中在 `message/outbound/capabilities.js`，由 `shared/protocol-capabilities.js` 派生给业务；旧判据函数变薄包装，模块里不再散写协议字符串比较 |
| 内部服务工厂注入 + 旧门面转发（P1-3 / P1-5 / P2-2） | SessionService / TurnQueue / NoticeService / OutboundService / StorageService / AdapterClient / ToolRegistry / HttpRouteRegistry 都是单插件内的普通工厂（不拆独立 Cordis 插件、不引 DI 容器）；旧导出与路径保留转发，拆分不改行为 |

## 5. 已知边界

### 5.1 协议差异

| 协议 | 技术形态 | 消息体 | 主要缺口 |
| --- | --- | --- | --- |
| onebot11 | 正向/反向 WS + HTTP；`Bearer` / `?access_token=` | CQ 码字符串或段数组 | 动作集取决于实现端，参差不齐 |
| onebot12 | WS + `POST /`（永远 HTTP 200，看 `retcode`）；`Bearer` + `Sec-WebSocket-Protocol` | 段数组（`mention`/`reply`，图片只有 `file_id`） | 段类型少，未映射段降级成 `[暂不支持的消息段]` |
| satori | **应用连 SDK**（SDK 是服务端，与 OneBot 相反）：`WS /v1/events`（opcode 握手 + 心跳）+ `POST /v1/{resource}.{method}`；`Bearer` + `Satori-Platform`/`Satori-User-ID` | `content` 元素串（如 `hi<at id="1"/>`） | 无群名片/管理员/戳一戳；`channel_id` 靠事件缓存或约定重建；`upload.create`（multipart）未实现 |
| milky | `WS /event` + `POST /api/:api`；`Bearer` 或 `?access_token=` | 段数组（`mention`/`mention_all`） | 响应没有 `echo`，只能看 `retcode`；临时会话撤回受限 |
| qq-official / acid-uds | WS 网关或 Webhook 回调（Ed25519 签名）；`QQBot` token 2 小时刷新 | 上行 `content` + `attachments` + `ark`；下发可 `msg_type=2`（markdown + keyboard）与 `msg_type=7`（文件，需先 `/files` 换 `file_info`） | 无 `at` 段、无 ARK 发送；ID 是 OpenID 不能反查；发图/发文件要先换 `file_info`；主动消息强频控；「@机器人」在正文里被剥离，只能靠 `GROUP_AT_MESSAGE_CREATE` 或 `QQ_BOT_SELF_OPENID` 认 |

### 5.2 插件实际消费的帧

插件只处理 `hello`、`listening`、`status`、`message`、`action_result`、`notice`（仅计数，无业务分支）、`send_result`、`log`、`error`。适配器还可以发 `request`、`heartbeat`、`pong`（CONTRACT 允许），但插件当前不消费——要加消费方，两边一起改。

### 5.3 不支持的能力怎么回答

- 动作：`action_result{ok:false, error:'…不支持…（原因）'}`，绝不静默成功；插件把 `error` 原样交给模型/用户。
- 消息段：目标协议表达不了的段（合并转发、卡片、`at` 等）降级成可读文本占位，不丢整条消息。
- 信息：拿不到就填 `null`（群名片、群角色、昵称），不编造。

### 5.4 其他

- 本仓库不含协议端（OneBot / Koishi / Milky 服务端 / QQ 开放平台）和 QQ 客户端。
- 一个适配器进程对应一份连接配置（OneBot 11 反向模式可接多条链路，取第一条就绪的）；多账号未内建。
- 消息帧与发送帧的形状是插件与适配器的唯一耦合点，改动必须同步六个适配器与 `test/`。
- 配置改动分两类：连接方式（`protocol`/`mode`/各协议连接参数）变化会重启适配器；其余 volatile 字段就地生效，下一轮消息即生效。

### 5.5 已知的分层倒置与跨层边（**共 13 类，全部登记，不是待修的 bug**）

第 1 节那张分层图是「概念方向」，不是 import 方向的硬约束。实际有下面 13 类跨层边（P0 基线为 9 类；P1/P2 引入 AdapterClient / AuthorityService / ProtocolCapabilities 等模块后重新盘点增补），都跑得通，写在这里免得下一个人以为是漏改：

| # | 跨层边 | 位置 | 为什么保留 / 现状 |
| --- | --- | --- | --- |
| 1 | **shared → valve** | `shared/http.js` import `valve/network/policy.js`（`canonicalHost` / `isNonPublicIp` / `assertPublicHost` / `pinnedLookup` / `__setNetworkHooks`） | 传输层每次发请求前都要过一遍「能不能出站」，这些判定函数是**纯函数**、无状态、不反向依赖 shared，拿过来直接用比复制一份或再抽一层更省。真要理顺，得把 `policy.js` 下沉到 `shared/`，同时 `valve/network/index.js` 再 import 回来——换来的是更纯的层次图，代价是一次大范围改动。**暂不划算。** |
| 2 | **valve → shared** | `valve/network/index.js` import `shared/http.js`（`fetchUrlViaProxy` / `publicFetch` / `multiEngineRequest` / `webSearchPost` / `__setProxyResolver`） | 这一条是**设计本身**：阀门管策略，传输层管怎么发，方向就是「阀门调传输」。它和第 1 条合起来构成 `shared/http.js` ↔ `valve/network/` 的**双向依赖**——单向看都合理，合起来不成环（`policy.js` 不回指 `http.js`），所以运行时不会出问题。 |
| 3 | **transport → message** | `transport/adapters/{onebot11,onebot12,milky,satori,qq-official / acid-uds}.mjs` 都 import `message/segments.mjs` | 适配器要把平台消息归一成**统一段**（`{type,data}`），归一逻辑只有一份、放在 `message/`。按 STAGE 顺序 transport(60) 在 message(40) 之后，方向确实反了；但 `segments.mjs` 是**无依赖的纯函数**，谁 import 都不产生状态耦合。真要理顺就把它下沉到 `shared/segments.mjs`。**暂不划算。**（该文件属冻结区，既有导出必须保持兼容。） |
| 4 | **tools → valve 内部实现** | `tools/runtime.js` → `valve/network/guard-proxy.js`（moli 兜底校验代理）；`tools/defs/qq_history.js` → `valve/security/history-auth.js`；`tools/defs/qqconfig.js` → `valve/security/owner-settings.js` | guard-proxy 是「moli 语义不归阀门管」的既定例外（见 §4）；history-auth / owner-settings 是工具执行时直接复用的纯判定函数（历史鉴权、拥有者调用检查），不持有阀门状态，收进门面反而多一层转发。 |
| 5 | **tools → gateway / api / session / message** | `tools/defs/*.js` 与 `tools/runtime.js` / `tools/registry.js` → `gateway/adapter-client.js`、`gateway/commands.js`；`api/authority.js`、`api/group-actions.js`、`api/group-admin.js`；`session/workspace.js`、`session/proactive.js`；`message/outbound/envelope.js` | P1-4 / P2-2 收口后的样子：工具层复用上层/同级的**纯函数与统一服务**（权威判据、群动作唯一表、AdapterClient 语义动作、信封构造、工作区路径），只读或经接口调用，不持有状态；方向虽反，但没有状态环。 |
| 6 | **session → gateway / api** | `session/session-service.js` → `gateway/target.js`、`gateway/turn-text.js`、`gateway/adapter-client.js`、`gateway/reply-context.js`、`api/authority.js` | SessionService 是会话路由/身份/引用的唯一 owner：路由复用 `target.routeOf`、协议 id 归一借无状态 `idValue`、引用抓取与并帧委托 `reply-context`、查找/清理走 AdapterClient 语义动作、owner 判据走 AuthorityService。都是纯函数或明确单向调用。 |
| 7 | **api → gateway** | `api/group-admin.js` → `gateway/adapter-client.js` | 群管理动作经 AdapterClient 发动作帧（不再手写动作字符串）；客户端只是帧写入/动作调用的薄封装，不反向依赖 api。 |
| 8 | **config → tools** | `config/schema.js` → `tools/websearch.js`（`SEARCH_DEFAULT_ORDER` / `SEARCH_ORDER_MAX` / `SEARCH_PER_QUERY_MAX` / `BACKEND_LABELS`） | 搜索排序常量住在搜索实现里，配置 schema 只是引用它们；要理顺就把常量移到 `config/constants.js` 或 `tools/websearch-constants.js`（P1-5 只搬不改，未强行拆）。 |
| 9 | **valve/security → tools** | `valve/security/totp-cli.mjs` → `tools/qr.js`（借用二维码编码器打印终端二维码） | CLI 只读借用零依赖二维码编码器（`qr.js` 无状态、不依赖插件内部），复制一份反而要维护两份编码器。 |
| 10 | **valve/security → api** | `valve/security/history-auth.js`、`valve/security/owner-settings.js` → `api/authority.js` | P1-4 收口权限判据后的新边：安全阀模块用 AuthorityService 统一 owner/私聊/历史鉴权辅助；authority.js 无状态纯判据，不回指 valve。 |
| 11 | **message → gateway** | `message/outbound/outbox.js`、`message/outbound/translator.js` → `gateway/adapter-client.js` | P1-1/P2-2 的 AdapterClient 位于 gateway，outbox 要经它发帧/调动作；client 只是注入的薄封装，不反向依赖 message/outbox。若要消除，可把 AdapterClient 下沉到 shared/ 或 message/outbound/ 同级；当前保留以免大幅搬动接口。 |
| 12 | **shared → message** | `shared/protocol-capabilities.js` → `message/outbound/capabilities.js`（复用 6 协议能力事实表） | P2-1 让协议能力有唯一事实来源（capabilities.js 对照冻结适配器）；shared 层直接引用它比复制一份安全。反向的 `message/stream.js → shared/protocol-capabilities.js` 是正常向下调用，两者不成环（capabilities.js 无依赖）。 |
| 13 | **gateway → tools 实现回注** | `gateway/plugin.js` import `tools/{websearch,imgsearch,moli,index,sticker-gate}.js`、`gateway/media-services.js` import `tools/sticker.js`，实现函数作为 deps 传给 `createTools` | P1-5 已把 tool 定义拆进 `tools/defs/*` 并由 `tools/registry.js` 声明表管理，但 composition root 仍需注入搜索/反搜/moli/表情包实现函数。后续如继续收口，可由各 defs 自取服务依赖，plugin 只传服务包。 |

判断标准：**这些跨层边都只跨「无状态纯函数」或「明确的单向调用」，没有形成状态环**。哪天其中一条开始持有状态或回指上层，就必须当场拆开，别再往这张表里加。

### 5.6 门面的「薄包装」现状

`valve/security` 与 `valve/tool` 的门面里有一批便捷方法（`verifyToken` `verifyRecovery` `judgeHistory` `checkOwnerCaller` / `isGated` `check` `remember` `forget` `blockedText` `noteBlocked`），它们是对门面已暴露的 `flowAuth` / `gate` 同名方法的**薄包装**，目前只有测试在调；生产代码直接用底层对象。闸门本身的判定（`decideGateEdit`）不在这些包装里：`gateway/plugin.js` 直接从 `gate-guard.js` import 它。

所以这两个阀门的定位是「**判定与状态集中在这一层**」，不是「所有调用都必须穿过这些包装方法」。要真正收成单一入口，得把 `tools/` 与 `gateway/` 里的直接 import 一并改过来——那是另一次重构，不是补丁。
