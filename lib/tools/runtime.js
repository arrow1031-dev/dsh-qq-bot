// 工具公共前置：回合快照、目标/发送帧纯函数、registerTool、Moli 闸、历史摘要等。
// 从 lib/tools/index.js 拆出；createTools 门面与各 defs/*.js 共用这一份实现。
import { describeError } from '../shared/errors.js';
import { resolveInsideDir } from '../shared/whitelist.js';
import { checkOwnerPrivate, speakerOf } from '../api/authority.js';
import { sessionWorkdir } from '../session/workspace.js';
import { createGuardProxy } from '../valve/network/guard-proxy.js';

// ---------------------------------------------------------------- 回合身份与纯函数
/**
 * 本回合固化的发言人。entry.speaker 是「最近一条被接受的消息」，排队期间会被后到的消息覆盖；
 * 工具执行时读它，等于让晚到的访客改判已有回合的权限（0.12 之前就有的老问题）。
 * 有 turnSpeaker 就用它，没有再退回 speaker（控制台/边界场景）。
 * P1-4：与 owner-settings / target / sticker / turn-runtime 共用 api/authority.js 的同一口径。
 */
export function currentSpeaker(entry) {
  return speakerOf(entry);
}

/**
 * qq_draw 的发送目标：显式参数优先，其次本回合快照（turnSpeaker）。
 * 绝不读 entry.groupId —— 共享会话下它会被后到的消息改写，群 A 的回合可能把图发进群 B。
 * 群/私聊判据与 qq_sticker 的 resolveStickerTarget 同口径（快照优先，会话键兜底）。
 */
export function resolveDrawTarget(entry, messageTypeArg, targetIdArg) {
  const explicitType = (messageTypeArg === 'group' || messageTypeArg === 'private') ? messageTypeArg : '';
  const explicitId = (typeof targetIdArg === 'string') ? targetIdArg : '';
  if (explicitType !== '' && explicitId !== '') return { messageType: explicitType, targetId: explicitId };
  const who = entry === null || entry === undefined ? null : currentSpeaker(entry);
  const snapGroup = (who !== null && who !== undefined && who.groupId !== undefined && who.groupId !== null)
    ? String(who.groupId) : '';
  const snapUser = (who !== null && who !== undefined && who.userId !== undefined && who.userId !== null)
    ? String(who.userId) : '';
  // 会话键可能带分流后缀（private-88888@guest / group-123@owner）：@tier 不是 id 的一部分。
  const key = (entry === null || entry === undefined)
    ? '' : String(entry.key === undefined || entry.key === null ? '' : entry.key).replace(/@[a-z]+$/i, '');
  const keyGroup = key.startsWith('group-') === true ? key.slice(6) : '';
  const keyPrivate = key.startsWith('private-') === true ? key.slice(8) : '';
  let messageType = explicitType;
  if (messageType === '') {
    if (snapGroup !== '') messageType = 'group';
    else if (keyPrivate !== '') messageType = 'private';
    else if (keyGroup !== '') messageType = 'group';
    else if (snapUser !== '') messageType = 'private';
    else return null;
  }
  let targetId = explicitId;
  if (targetId === '') {
    if (messageType === 'group') targetId = snapGroup !== '' ? snapGroup : keyGroup;
    else targetId = snapUser !== '' ? snapUser : keyPrivate;
  }
  return targetId === '' ? null : { messageType, targetId };
}

/**
 * qq_sticker 的发送帧。
 * together = 同一条消息里的有序段数组 [text?, image]：适配器优先读 message，顶层 text 会被忽略，
 * caption 必须进段数组才不会被吃掉；separate = 先图后字两条独立消息（保持原语义）。
 */
export function buildStickerSendFrames(target, image, caption, style) {
  const base = { type: 'send', message_type: target.messageType, target_id: target.targetId };
  if (style === 'separate') {
    return [
      Object.assign({}, base, { message: [image] }),
      Object.assign({}, base, { text: caption }),
    ];
  }
  const segments = [];
  if (typeof caption === 'string' && caption !== '') segments.push({ type: 'text', data: { text: caption } });
  segments.push(image);
  return [Object.assign({}, base, { message: segments })];
}

// ---------------------------------------------------------------- 工具注册与输出清洗
/**
 * DSH 0.2 起 Cordis 的 Guard 规定：读写 ctx.tools 必须先声明 inject: ['tools']，
 * 直接 ctx.tools 会抛 "cannot get property 'tools' without inject"。
 * 本插件的 inject 里已声明 'tools'（见 gateway/plugin.js），所以它是**硬依赖**：拿不到就不会挂载。
 * 下面先 get('tools') 再退回 ctx.inject / 属性形态，只是兼容不同的挂载时序，不是「tools 可选」。
 */
/** 递归去掉 undefined：工具返回值要过宿主的 lossless JSON 检查，带 undefined 字段会被判 invalid。 */
export function sanitizeToolValue(value) {
  if (Array.isArray(value)) return value.map(sanitizeToolValue).filter((v) => v !== undefined);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (child === undefined) continue;
      out[key] = sanitizeToolValue(child);
    }
    return out;
  }
  return value;
}

/** 注册前包一层：无论哪个 tool 漏了 undefined，都不会把 invalid output 交给宿主。 */
function withSanitizedOutput(def) {
  if (def === null || def === undefined || typeof def !== 'object' || typeof def.execute !== 'function') return def;
  const run = def.execute;
  const execute = async function (...args) { return sanitizeToolValue(await run.apply(this, args)); };
  try { def.execute = execute; return def; } catch { return { ...def, execute }; }
}

export function registerTool(ctx, make) {
  return registerToolManaged(ctx, make).immediate;
}

/**
 * 注册工具并返回 { immediate, dispose }（ToolRegistry 用）：dispose 可主动注销。
 * immediate=true 表示 tools 服务已就绪、本次就挂上；false 表示等 ctx.inject 就绪后挂。
 */
export function registerToolManaged(ctx, make) {
  const ready = (typeof ctx.get === 'function') ? ctx.get('tools') : undefined;
  if (ready !== undefined && ready !== null && typeof ready.register === 'function') {
    let unregister = null;
    ctx.effect(() => { unregister = ready.register(withSanitizedOutput(make())); return unregister; });
    let disposed = false;
    return {
      immediate: true,
      dispose: () => {
        if (disposed === true) return;
        disposed = true;
        if (typeof unregister === 'function') { try { unregister(); } catch { /* 已卸 */ } }
      },
    };
  }
  if (typeof ctx.inject === 'function') {
    let unregister = null;
    ctx.inject(['tools'], (child) => {
      child.effect(() => { unregister = child.get('tools').register(withSanitizedOutput(make())); return unregister; });
    });
    let disposed = false;
    return {
      immediate: false,
      dispose: () => {
        if (disposed === true) return;
        disposed = true;
        if (typeof unregister === 'function') { try { unregister(); } catch { /* 已卸 */ } }
      },
    };
  }
  let unregister = null;
  ctx.effect(() => { unregister = ctx.tools.register(withSanitizedOutput(make())); return unregister; });
  let disposed = false;
  return {
    immediate: true,
    dispose: () => {
      if (disposed === true) return;
      disposed = true;
      if (typeof unregister === 'function') { try { unregister(); } catch { /* 已卸 */ } }
    },
  };
}

// ---------------------------------------------------------------- Moli 渲染闸与失败归一
/**
 * Moli 渲染的两道闸（只在 moli 分支生效，普通抓取不受影响）：
 *   1. 本地校验代理：moli 的全部流量先过内网 IP 黑名单，重定向 / 子资源 / 页面 JS 都算；
 *   2. 频率闸：每个会话每分钟最多渲染几次。
 */
let guardProxyInstance = null;
let guardProxyUpstream = null;
let guardProxyPending = null;

export async function ensureGuardProxy(upstreamProxy, log) {
  const wanted = String(upstreamProxy === undefined || upstreamProxy === null ? '' : upstreamProxy);
  if (guardProxyInstance !== null && guardProxyUpstream === wanted) return guardProxyInstance.port();
  // 同一上游已经有实例在启动中：共享那一个 Promise。
  // 不共享的话，两个会话同时首渲染都会看到 guardProxyInstance === null，
  // 各起一个 server，后落定的覆盖模块变量，前一个连同监听端口一起泄漏（P1-3）。
  const pending = guardProxyPending;
  if (pending !== null && pending.upstream === wanted) return pending.promise;
  const task = (async () => {
    if (guardProxyInstance !== null) {
      try { await guardProxyInstance.stop(); } catch { /* 关不掉就算了 */ }
      guardProxyInstance = null;
    }
    const instance = createGuardProxy({ upstreamProxy: wanted, log });
    await instance.start();
    guardProxyInstance = instance;
    guardProxyUpstream = wanted;
    return instance.port();
  })();
  guardProxyPending = { upstream: wanted, promise: task };
  try {
    return await task;
  } finally {
    if (guardProxyPending !== null && guardProxyPending.promise === task) guardProxyPending = null;
  }
}

const RENDER_WINDOW_MS = 60 * 1000;
const renderHits = new Map();

// 全局并发闸（跨会话）：每会话的频率闸挡不住"10 个群各来一次"，
// 而一次渲染就是几十 MB 的无头浏览器进程（实测峰值约 47 MB）。
let renderActive = 0;

/**
 * 取一个渲染名额：成功返回 release 函数，满了返回 null。
 * limit 非正数/非数字 = 不限（与「0 = 不限」的配置语义一致）。
 */
export function renderSlot(max) {
  const limit = Number(max);
  const cap = (Number.isFinite(limit) === true && limit > 0) ? Math.trunc(limit) : 0;
  if (cap === 0) return function () {};
  if (renderActive >= cap) return null;
  renderActive += 1;
  let released = false;
  return function () {
    if (released === true) return;
    released = true;
    renderActive -= 1;
  };
}

export function renderQuota(entryKey, perMinute) {
  const limit = Number(perMinute);
  if (Number.isFinite(limit) !== true || limit <= 0) return { ok: true };
  const key = String(entryKey);
  const now = Date.now();
  const hits = (renderHits.get(key) || []).filter((t) => now - t < RENDER_WINDOW_MS);
  if (hits.length >= limit) {
    const waitSec = Math.max(1, Math.ceil((RENDER_WINDOW_MS - (now - hits[0])) / 1000));
    renderHits.set(key, hits);
    return { ok: false, waitSec };
  }
  hits.push(now);
  renderHits.set(key, hits);
  return { ok: true };
}

/**
 * moli 失败归一：把四种完全不同的失败分开，别让"守卫代理拦下"冒充页面正文。
 *
 * moli 带 --fail-with-body 跑：最终主文档状态码 >= 400 时退出码 22，响应体留在 stdout。
 * 守卫代理已经把语义拆开了（403 = 策略拒绝，502 = 上游/目标连不上），所以这里按状态码分流。
 * **为什么还要看 stderr**：https 走 CONNECT，隧道被拒时拿不到响应体（实测 stdout 为空），
 * 只有 moli 的 stderr 里那行 "returned HTTP status 502" 能说明是谁的问题。
 */
export function classifyMoliFailure(url, error) {
  const exitCode = (error !== null && error !== undefined && typeof error.exitCode === 'number') ? error.exitCode : null;
  const stdout = (error !== null && error !== undefined && typeof error.stdout === 'string') ? error.stdout : '';
  const detail = describeError(error);
  const statusMatch = /HTTP status (\d{3})/.exec(detail);
  const status = statusMatch === null ? null : Number(statusMatch[1]);
  if (exitCode === 22) {
    if (status === 502 || /upstream unreachable/i.test(stdout) === true || /upstream unreachable/i.test(detail) === true) {
      return { ok: false, url, upstreamDown: true, via: 'moli 渲染', error: 'moli 渲染失败：上游代理不可达（守卫代理回 502）。到设置页卡片「高级设置」检查代理地址，或先关掉内网防护改用普通抓取（原因：' + detail + '）' };
    }
    if (status === 403 || /guard-proxy:\s*403/i.test(stdout) === true) {
      return { ok: false, url, blocked: true, via: 'moli 渲染', error: 'moli 渲染被内网防护拦下：目标不是公网地址（守卫代理 403）。要抓公网页面请换个地址；确实需要抓这台机器上的服务，只能在设置页卡片里关掉内网防护，但那会把访客渲染一并关掉' };
    }
    return { ok: false, url, httpError: true, via: 'moli 渲染', error: 'moli 渲染失败：目标返回 ' + String(status === null ? '4xx/5xx' : 'HTTP ' + String(status)) + '（' + detail + '）。要错误页正文的话，用普通抓取再看' };
  }
  if (stdout.trim() === '' && /timeout|timed out/i.test(detail) === false) {
    return { ok: false, url, emptyRender: true, via: 'moli 渲染', error: 'moli 渲染没有拿到任何内容：可能是上游代理不可达、页面要登录、或页面本身为空。可先试普通抓取，或到卡片里检查代理设置（原因：' + detail + '）' };
  }
  return { ok: false, url, via: 'moli 渲染', error: 'moli 渲染抓取失败：' + detail };
}

/** 抓取结果的统一截断：moli 渲染与普通抓取两条路径用同一份尾巴，别各写一遍。 */
export function clipFetchedText(text, cap) {
  if (text.length <= cap) return text;
  return text.slice(0, cap) + '\n…（内容过长已截断）';
}

// ---------------------------------------------------------------- 本地图片白名单 / 可信调用方
/**
 * qqbot send 的本地图片白名单：返回**可安全读取的真实路径**，不在白名单内返回 ''。
 *
 * 必须先 realpath 再比前缀——纯字符串比较挡不住符号链接：`qq-images/x.png -> /etc/passwd`
 * 的路径字符串完全在白名单里，readFileSync 却会读到目标，再把内容 base64 发进 QQ 会话。
 * 与 qq_imgsearch 的 meIsAllowedImageFile 同一口径（2026-10-29 注释审查补漏）。
 * 单独导出是为了能脱离工具上下文单测（见 test-imagegen.mjs 的符号链接段落）。
 */
export function resolveSendImagePath(imageArg, rootDir) {
  // 判据只有一份（见 lib/shared/whitelist.js）：realpath 后按路径分隔符比边界，
  // 任何一步解不出（不存在 / 断链）一律拒绝。函数名与签名保持不变（调用点与单测依赖它）。
  return resolveInsideDir(imageArg, rootDir);
}

/**
 * 这次 qq_websearch 调用是否来自「可信调用方」。
 *
 * 判据只在能确定身份时才放行：拥有者的 QQ 号、或私聊会话本身（对话方就是调用者）。
 * 群里非拥有者一律不放行 —— 他们能搜（免 Key 引擎），但不该动用主人配的付费 key。
 */
export function isTrustedSearchCaller(exec, entryForAgentFn) {
  try {
    const entry = entryForAgentFn(exec !== null && exec !== undefined ? exec.agent : null);
    if (entry === null || entry === undefined) return false;
    // 私聊：对话方就是调用者本人，用主人的 key 合情合理。
    if (String(entry.messageType === undefined ? '' : entry.messageType) === 'private') return true;
    // 群聊：只认拥有者本人（speaker.owner 由 manager.js 的 isOwner 判定填上）。
    const who = currentSpeaker(entry);
    return who !== null && who !== undefined && who.owner === true;
  } catch { return false; }
}

// ---------------------------------------------------------------- 从 createTools 闭包搬出的共用辅助
/** 拥有者 + 私聊判据：qqauth 工具与 moli 渲染抓取共用（错误文案与拆分前一致）。 */
export function ownerPrivateGateFor(cfg, entry) {
  const verdict = checkOwnerPrivate(cfg, entry, { checkDisabled: false });
  if (verdict.ok === true) return '';
  const messages = {
    'no-conversation': '只能在 QQ 会话里做授权',
    'no-speaker': '拿不到当前消息的发言人',
    'not-owner': '只有拥有者能授权',
    'not-private': '授权只能在和拥有者的私聊里做',
  };
  return messages[verdict.code] || '当前会话不允许';
}

/**
 * 本次会话的真实工作区：DSH 的 agent.cwd 优先。默认配置（flowAuth 关）下会话 cwd 就是
 * 共享的 QQ_msg 根，而按 sessionId 拼出来的 QQ_msg/<id> 根本不存在 —— 以前拿它当允许根，
 * 结果是「工作区内也要审批」。取不到再退回 flowAuth 的独立工作区 / 会话目录 / QQ_msg 根。
 */
export function sessionRootOf(agent, entry, qqMsgRootSync) {
  const cwd = (agent !== null && agent !== undefined && typeof agent.cwd === 'string') ? agent.cwd : '';
  if (cwd !== '') return cwd;
  const recorded = (entry !== null && entry !== undefined) ? entry.flowWorkdir : undefined;
  if (recorded !== undefined && recorded !== null && String(recorded) !== '') return String(recorded);
  const sid = (entry !== null && entry !== undefined) ? entry.sessionId : undefined;
  if (sid !== undefined && sid !== null && String(sid) !== '') {
    try { return sessionWorkdir(String(sid)); } catch { /* 落到 QQ_msg 根 */ }
  }
  try { return qqMsgRootSync(); } catch { return ''; }
}

/** unix 秒 → 'HH:MM'（尽力而为，失败返回空串）。 */
export function fmtTime(unix) {
  if (typeof unix !== 'number' || !Number.isFinite(unix)) return '';
  try { return new Date(unix * 1000).toTimeString().slice(0, 5); } catch { return ''; }
}

/** 一条历史消息转文本（文本/图片/表情/语音/@ 摘要）。 */
export function summarizeHistoryMessage(m) {
  const segs = Array.isArray(m.message) ? m.message : null;
  if (segs !== null) {
    let text = '';
    for (const seg of segs) {
      if (seg === null || typeof seg !== 'object') continue;
      const type = String(seg.type ?? '').toLowerCase();
      const data = seg.data ?? {};
      if (type === 'text') text += String(data.text ?? '');
      else if (type === 'image') text += '[图片]';
      else if (type === 'at') text += '@' + String(data.qq ?? '') + ' ';
      else if (type === 'face') text += '[表情]';
      else if (type === 'record') text += '[语音]';
      else if (type === 'reply') text += '[回复]';
    }
    return text;
  }
  return typeof m.raw_message === 'string' ? m.raw_message : '';
}
