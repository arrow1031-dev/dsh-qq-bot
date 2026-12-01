# 本 fork 相对上游的改动（桃妹自用补丁集）

基线：`@sputnikzaychik/dsh-qq-bot` **v0.14.3**（= 上游 `main`）。三处改动互不耦合，可单独回退。

## 1. QQ 官方协议：群内「@ 机器人」判定失效（bug）

**现象**：`protocol: qq-official` + `group.requireAt: true` 时，群里 @ 了机器人也不回，且日志里没有一行提示。

**根因**：三套 ID 空间被当成一套用。

| 概念 | 值来源 | 例 |
| --- | --- | --- |
| `mentions[]` | 平台给的 **openid** | `610BD018FD305EE5DB736B1FF2267B43` |
| `frame.self_id` | `READY` 里的 `d.user.id` | `4712387813980311919` |
| `config.selfId` | 用户填的 **QQ 号**（webhook 兜底用） | `4015425743` |

`turn-runtime.js` 的闸门是 `mentions.includes(String(frame.self_id))`，而 `mentions` 装的是 openid，恒为 `false`，直接静默 `return`。按钮回调（`INTERACTION_CREATE`）硬编码 `mentions: []`，撞同一个闸门。

**修法**（`lib/transport/adapters/qq-official.mjs`）：

- `GROUP_AT_MESSAGE_CREATE` 事件语义即「被 @ 了」→ 直接标 `selfMentioned: true`；
- `GROUP_MESSAGE_CREATE` 保持原判据，改用 **openid 对 openid** 比对 `SELF_OPENIDS`（默认值可由 `QQ_BOT_SELF_OPENID` 覆盖，逗号分隔）；
- 命中后把 `String(selfId)` 并进 `mentions`，让下游 `includes(selfId)` 自然过关。

刻意**不放松** `GROUP_MESSAGE_CREATE`：否则会退化成「群里 @ 谁都回」，白烧 token。

## 2. QQ 官方协议：markdown 不渲染（三处叠加）

1. 插件侧 `sendReply` 只发 `text` → 适配器走 `msg_type=0`（纯文本）；
2. 适配器本来就支持 `msg_type=2`（可带 keyboard），但没人调用；
3. `stylePrompt` 默认提示词明确要求模型「不要用 Markdown」。

修法：`lib/gateway/official-markdown.js` 统一判定，`reply.officialMarkdown`（默认开，只对 qq-official 生效）开启后走 markdown，同时给提示词加渲染许可；**markdown 发失败自动回退纯文本重发**（机器人没开通 markdown 权限时不丢消息）。

## 3. 审批与流程授权：改成 QQ 私聊「按钮 + 倒计时」

dsh 的沙箱审批（`danger-full-access` 那类）默认弹在网页，人不在电脑前就卡住。现在两条通道都支持在私聊点按钮（参考 `@tencent-connect/dsh-qqbot` 的 ApprovalChannel 思路）：

| 通道 | 事件 | 语义 |
| --- | --- | --- |
| A · dsh 审批 | `approval/request` 瀑布 | 可 await，真等用户点；结果回 `allowed-once` / `rejected` / `cancelled` |
| B · 流程授权阀 | `flowAuth` + `tools.guard` | **同步**返回，不能 await → 拦下即发卡，点允许签发一次性 grant，模型重试放行 |

开关：`approval.enabled`（默认开）、`approval.seconds`（默认 120）、`flowAuth.qqApproval`、`flowAuth.approvalSeconds`（默认 90），均在设置页「高级」里可改。

安全边界：卡片只发主人私聊；点击者必须与登记 qq 一致；button_data 里 nonce 绑定，旧卡/别人的卡点不动；超时即作废（A 通道按 `cancelled` fail-closed）；**卡发不出去就不接管**，网页弹窗照旧，绝不把审批卡死。

## 4. 设置页：按协议分流（官方 bot 与 OneBot 各显示自己那套）

README 级的开关藏在设置页里，但两者的授权机制根本不同，混着显示会误导：

| 设置页字段 | 出现条件 | 归属 |
| --- | --- | --- |
| `reply.officialMarkdown` | 仅 `protocol=qq-official` | 官方原生 markdown |
| `approval.enabled` / `approval.seconds` | 仅 `protocol=qq-official` | dsh 审批卡 |
| `flowAuth.qqApproval` / `flowAuth.approvalSeconds` | 仅 `protocol=qq-official` | 按钮卡授权 |
| `flowAuth.totpSecret` / `grantTtlSeconds` / `maxAttempts` / `lockoutMinutes` / `recoveryHashes` / `recoverySalt` | 仅**非**官方协议 | 动态码（TOTP）授权 |

实现方式就是模板里的 `when` 条件（设置页原生支持，无需改客户端代码）：

```json
{ "path": ["flowAuth", "qqApproval"], "label": "…", "kind": "bool",
  "when": { "protocol": "qq-official" } }
```

`flowAuth.enabled` 保持两种协议都显示（label 沿用上游原文，hint 里说明「官方 → 按钮卡 / 其它 → 动态码」）；`enrolledAt`（绑定二维码）、`gatedTools`、`gateEditCode` 也不按协议隐藏——一个管绑定，一个管名单，都与授权方式无关。

### 界面之外还有一层硬判定（重要）

`when` 只影响渲染；开关残留 true 时也不能外溢到别的协议，所以在代码里再挡一次：

- `officialMarkdownEnabled(config)`：`config.protocol !== 'qq-official'` 直接 false。发送侧（`sendReply`）与提示词侧（`turn-runtime`）共用这一个判定，OneBot 连提示词都不会变。
- `createQqApproval().protocolIsOfficial()`：卡片两条通道 + `sendCard` 内部共三处判定。非官方协议下 A 通道返回 `null`（`next()` 交回宿主审批界面），B 通道 `offer()` 返回 `{ok:false}`，闸门回落原生 TOTP 文案。
- 多协议适配器（onebot11/12、satori、milky）完全不认 `msg_type=2` / `keyboard`，真发过去就是「一张点不动的卡 + 审批空等到超时」，所以这层挡板是必须的，不是可选的。

出站帧的 `self_id` 取自适配器内部的 `selfId`（`qq-official.mjs:391`），而 `READY` 会无条件用 `d.user.id` 覆盖它（`:1078-1082`）——所以**把 `selfId` 填成机器人自己的 openid 是无效的**，只有 webhook 模式（没有 READY）才保留该值。

## 验证

```bash
npm install && node test/run-all.mjs   # 50/50 套件通过
npx tsc --noEmit                       # 无错误
```

新增字段全部进了设置页（`settings-core-set.json` / `flow-auth-set.json`），否则仓库自带的「schema 字段必须全部出现在设置页」闸门会拦下。
