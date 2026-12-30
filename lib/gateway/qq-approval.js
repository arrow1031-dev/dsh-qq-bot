/**
 * QQ 端「按钮 + 倒计时」授权通道（两类授权共用同一条点击路径）。
 *
 * 这里覆盖的是**两条完全不同的授权通道**，别混：
 *
 *  A) **dsh 自己的审批**（`approval/request` 瀑布）——网页上那个
 *     「等待审批 · danger-full-access · 允许一次/拒绝」弹窗就是它。
 *     参考 @tencent-connect/dsh-qqbot 的 ApprovalChannel：prepend 抢答、
 *     发卡片、await 用户点击，返回 closed 集合里的 allowed-once / rejected /
 *     cancelled / unavailable。这条**可以 async**（瀑布本身就是 Promise 链）。
 *
 *  B) **本插件的流程授权阀**（flowAuth + tools.guard）——同步返回，
 *     不能在里面 await。做法：拦下的同时推一张卡，点「允许一次」后签一张
 *     一次性 grant，模型重试同一工具即放行。
 *
 * 两条通道共用一份 pending 表（按 nonce），点击入口也只有一个
 * （适配器把 INTERACTION_CREATE 翻成 sub_type='interaction' 的帧）。
 *
 * 安全边界（一条不放松）：
 *   1) 卡片只发到**拥有者私聊**，群里不弹；
 *   2) 只接受主人点击（clicker 必须等于登记 qq，或通过 isOwner 校验）；
 *   3) button_data 的 nonce 必须与 pending 对得上（旧卡/别人的卡点不动）；
 *   4) 超时即作废：dsh 审批按 cancelled 回（fail-closed），流程授权卡直接丢掉；
 *   5) dsh 审批发不出卡就不接管（返回 null → 调用方 next()，网页弹窗照旧），
 *      绝不因为我们的通道故障把审批卡死。
 */

import { randomBytes } from 'node:crypto';
import { createOutboundMessage } from '../message/outbound/envelope.js';
import { supportsApprovalCards } from '../shared/protocol-capabilities.js';

/** 按钮数据编码：base64url(JSON)，只在 QQ 侧来回，不落盘。 */
function encodeButtonData(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function decodeButtonData(text) {
  const raw = String(text === null || text === undefined ? '' : text).trim();
  if (raw === '') return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (parsed === null || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 从 session log 按 callId 找回被审批的命令原文（拿不到就算了，不影响审批本身）。 */
function commandOf(request) {
  try {
    const session = request?.agent?.session;
    const events = session?.snapshotEvents?.();
    if (!Array.isArray(events)) return '';
    const callId = request?.callId;
    if (callId === undefined || callId === null) return '';
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event === null || event === undefined || event.type !== 'tool/call') continue;
      const data = event.data;
      if (String(data?.callId) !== String(callId)) continue;
      const raw = data?.arguments;
      if (typeof raw !== 'string') return '';
      try {
        const parsed = JSON.parse(raw);
        if (parsed !== null && typeof parsed === 'object' && typeof parsed.command === 'string') {
          return parsed.command.length <= 500 ? parsed.command : parsed.command.slice(0, 500) + '…';
        }
      } catch {
        // 非 JSON：当原文用
      }
      return raw.length <= 500 ? raw : raw.slice(0, 500) + '…';
    }
  } catch {
    // 拿不到命令原文绝不能让审批失败
  }
  return '';
}

/**
 * @param {object} deps
 * @param {() => any} deps.getConfig        插件配置（热更新：每次现取）
 * @param {any} deps.flowGate            工具阀闸门（B 通道用，需要 grantByApproval）
 * @param {(payload: any) => boolean} deps.writeToAdapter 给适配器写一帧（无 outbound 时的旧路径）
 * @param {any} [deps.outbound] OutboundService（统一出站门面；有它就走信封/outbox）
 * @param {() => string} deps.ownerQq       拥有者 qq（审批卡收件人）
 * @param {(qq: string) => boolean} deps.isOwner 点击者是不是主人
 * @param {(msg: string) => void} deps.log  日志
 * @param {(fn: () => void, ms: number) => any} [deps.setTimeout] 计时器（默认全局；测试注入假时钟）
 * @param {(timer: any) => void} [deps.clearTimeout] 清计时器（与上面配对）
 */
export function createQqApproval(deps) {
  const getConfig = deps.getConfig;
  const flowGate = deps.flowGate;
  const writeToAdapter = deps.writeToAdapter;
  const outbound = (deps.outbound !== null && typeof deps.outbound === 'object') ? deps.outbound : null;
  const ownerQq = typeof deps.ownerQq === 'function' ? deps.ownerQq : () => '';
  const isOwner = typeof deps.isOwner === 'function' ? deps.isOwner : () => false;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const setTimer = typeof deps.setTimeout === 'function' ? deps.setTimeout : setTimeout;
  const clearTimer = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : clearTimeout;

  /** nonce -> { kind:'dsh'|'flow', qq, toolName, at, timer, resolve?, onAbort?, signal?, settled? } */
  const pending = new Map();
  /** qq -> nonce（同一个人只留一张有效卡，新卡顶掉旧卡） */
  const byOwner = new Map();

  function cfgOf() {
    const cfg = getConfig();
    return (cfg !== null && cfg !== undefined && typeof cfg === 'object') ? cfg : {};
  }

  function flowAuthConf() {
    const flowAuth = cfgOf().flowAuth;
    return (flowAuth !== null && typeof flowAuth === 'object') ? flowAuth : {};
  }

  function dshApprovalConf() {
    const approval = cfgOf().approval;
    return (approval !== null && typeof approval === 'object') ? approval : {};
  }

  /**
   * 卡片通道只对 QQ 官方机器人成立。
   *
   * 按钮卡依赖官方协议的 msg_type=2（markdown）+ keyboard 结构，OneBot 11/12、Satori、
   * Milky 的适配器都不认这两个字段：真发过去就是「一张点不动的卡 + 审批空等到超时」，
   * 比不发还糟。所以这里按协议硬挡，开关即使残留 true 也不会外溢到其它协议。
   * 非官方协议保持各自原生的授权方式（TOTP 动态码 / 宿主自己的审批界面）。
   */
  function protocolIsOfficial() {
    // P2-1 薄包装：按钮卡能力 = 协议同时支持 markdown + keyboard（仅 qq-official），
    // 由 ProtocolCapabilities 派生，不再在这里比较 protocol 字符串。
    return supportsApprovalCards(cfgOf());
  }

  /** B 通道开关：官方协议 + flowAuth.enabled + qqApproval 没被关掉。 */
  function flowCardEnabled() {
    if (protocolIsOfficial() !== true) return false;
    const conf = flowAuthConf();
    if (conf.enabled !== true) return false;
    return conf.qqApproval !== false;
  }

  /** A 通道开关：官方协议 + approval.enabled 没被关掉（默认开）。 */
  function dshCardEnabled() {
    if (protocolIsOfficial() !== true) return false;
    return dshApprovalConf().enabled !== false;
  }

  /** 卡片有效期（秒）：A 用 approval.seconds（默认 120），B 用 flowAuth.approvalSeconds（默认 90）。 */
  function secondsOf(kind) {
    const raw = kind === 'dsh'
      ? Number(dshApprovalConf().seconds)
      : Number(flowAuthConf().approvalSeconds);
    if (!Number.isFinite(raw)) return kind === 'dsh' ? 120 : 90;
    return Math.min(600, Math.max(30, Math.floor(raw)));
  }

  /**
   * reason 支持两段式：第一行是「做什么」，第二行起是「为什么」。
   * 排版成：斜体正文 → 分隔线 → 粗体原因，读起来才不糊成一坨。
   * 单行 reason（普通的沙箱审批）保持原来的 📝 一行式，不动老行为。
   */
  function reasonBlock(reason) {
    const raw = String(reason === undefined || reason === null ? '' : reason);
    if (raw === '') return [];
    const nl = raw.indexOf('\n');
    if (nl < 0) return ['', `📝 ${raw}`];
    const body = raw.slice(0, nl).trim();
    const rest = raw.slice(nl + 1).trim();
    const out = [];
    if (body !== '') out.push('', `*${body}*`);
    if (rest !== '') out.push('', '--------------', '', `**${rest}**`);
    return out;
  }

  function cardText(kind, toolName, command, reason, seconds) {
    const head = kind === 'dsh' ? '🔐 **操作审批 · dsh 沙箱**' : '🔐 **流程授权 · 高危工具**';
    const lines = [head, '', `🔧 工具：\`${toolName || '未知'}\``];
    if (command !== '') lines.push('', '```', command, '```');
    for (const line of reasonBlock(reason)) lines.push(line);
    lines.push('',
      '> 点「允许一次」我就执行一次；点「拒绝」直接不执行。',
      `> ⏱ 这张卡 **${seconds} 秒**内有效，超时按取消处理（fail-closed）。`);
    return lines.join('\n');
  }

  function cardPlainText(kind, toolName, command, reason, seconds) {
    const head = kind === 'dsh' ? '操作审批 · dsh 沙箱' : '流程授权 · 高危工具';
    const parts = [head, '', '工具：' + (toolName || '未知')];
    if (command !== '') parts.push('', '命令：', command);
    const rawReason = String(reason === undefined || reason === null ? '' : reason);
    if (rawReason !== '') {
      const nl = rawReason.indexOf('\n');
      if (nl < 0) parts.push('', '原因：' + rawReason);
      else {
        const body = rawReason.slice(0, nl).trim();
        const rest = rawReason.slice(nl + 1).trim();
        if (body !== '') parts.push('', body);
        if (rest !== '') parts.push('', '--------------', '', rest);
      }
    }
    parts.push('', '点「允许一次」执行一次；' + String(seconds) + ' 秒内有效，超时按取消处理。');
    return parts.join('\n');
  }

  function cardKeyboard(nonce) {
    const allow = {
      id: 'approval-allow',
      render_data: { label: '✅ 允许一次', visited_label: '✓ 已允许', style: 1 },
      action: { type: 1, permission: { type: 2 }, click_limit: 1, data: encodeButtonData({ t: 'approval', d: 'allow', n: nonce }) },
      group_id: 'approval',
    };
    const deny = {
      id: 'approval-deny',
      render_data: { label: '❌ 拒绝', visited_label: '✓ 已拒绝', style: 0 },
      action: { type: 1, permission: { type: 2 }, click_limit: 1, data: encodeButtonData({ t: 'approval', d: 'deny', n: nonce }) },
      group_id: 'approval',
    };
    return { content: { rows: [{ buttons: [allow, deny] }] } };
  }

  /** 结掉一条 pending：撤掉计时器与 abort 监听，只让第一个结果生效（Promise 只能 settle 一次）。 */
  function settleEntry(entry, outcome) {
    if (entry === undefined || entry === null || entry.settled === true) return;
    entry.settled = true;
    if (typeof entry.onAbort === 'function' && entry.signal !== undefined && entry.signal !== null) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    if (typeof entry.resolve === 'function') entry.resolve(outcome);
  }

  function drop(nonce) {
    const entry = pending.get(nonce);
    if (entry === undefined) return undefined;
    pending.delete(nonce);
    if (byOwner.get(entry.qq) === nonce) byOwner.delete(entry.qq);
    if (entry.timer !== null && entry.timer !== undefined) clearTimer(entry.timer);
    return entry;
  }

  /** 发一张卡并登记 pending；发不出去返回 null。 */
  function sendCard(kind, qq, toolName, command, reason) {
    // 兜底：调用点已经判过协议，这里再挡一次 —— 万一将来新增调用点忘了判，
    // 也不会把带 keyboard 的卡片发到不认它的协议上去。
    if (protocolIsOfficial() !== true) return null;
    // 同一个人只留一张有效卡：新卡顶掉旧卡时必须把旧的结掉 —— dsh 审批是挂在瀑布上的
    // Promise，只删表不 resolve 会让那个工具调用一直悬着（直到会话被拆）。
    const stale = byOwner.get(qq);
    if (stale !== undefined) {
      const old = drop(stale);
      if (old !== undefined) settleEntry(old, old.kind === 'dsh' ? 'cancelled' : 'timeout');
    }

    const nonce = randomBytes(4).toString('hex');
    const seconds = secondsOf(kind);
    const plainText = cardPlainText(kind, toolName, command, reason, seconds);
    const markdownText = cardText(kind, toolName, command, reason, seconds);
    const keyboard = cardKeyboard(nonce);
    let ok = false;
    if (outbound !== null && typeof outbound.deliverSync === 'function') {
      // 统一出站：卡片 = card 块信封；deliverSync 同步写帧并登记 echo 回执（同步闸门里发卡不能等）。
      const delivered = outbound.deliverSync(createOutboundMessage({
        to: { kind: 'private', id: String(qq) },
        content: [{ type: 'card', data: { markdown: markdownText, plainText, keyboard } }],
        meta: { source: { kind: 'approval' } },
      }));
      ok = delivered !== null && delivered !== undefined && delivered.ok === true;
    } else {
      ok = writeToAdapter({
        type: 'send',
        message_type: 'private',
        target_id: qq,
        text: plainText,
        // 官方协议走 msg_type=2 + keyboard；没开通 markdown 权限时适配器自动回退纯文本。
        markdown: markdownText,
        keyboard,
      });
    }
    if (ok !== true) {
      log('审批卡发送失败（适配器未接受）：kind=' + kind + ' tool=' + toolName);
      return null;
    }
    const entry = { kind, qq, toolName, at: Date.now(), timer: null, resolve: null, onAbort: null, signal: null, settled: false };
    pending.set(nonce, entry);
    byOwner.set(qq, nonce);
    log('已推送' + (kind === 'dsh' ? '审批卡' : '授权卡') + '：tool=' + toolName
      + ' 有效期=' + String(seconds) + 's nonce=' + nonce);
    entry.timer = setTimer(() => {
      const current = pending.get(nonce);
      if (current !== entry) return;
      pending.delete(nonce);
      if (byOwner.get(qq) === nonce) byOwner.delete(qq);
      log('卡片超时：kind=' + kind + ' tool=' + toolName);
      settleEntry(entry, kind === 'dsh' ? 'cancelled' : 'timeout');
    }, seconds * 1000);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
    return { nonce, seconds };
  }

  /**
   * B 通道：流程授权阀拦下高危工具时调用（同步上下文，只发卡、不等结果）。
   * @param {{ qq: string, toolName: string }} input
   */
  function offer(input) {
    if (flowCardEnabled() !== true) return { ok: false, reason: 'disabled' };
    const qq = String(input?.qq ?? '');
    const toolName = String(input?.toolName ?? '');
    if (qq === '' || toolName === '') return { ok: false, reason: 'bad-input' };
    if (flowGate === null || flowGate === undefined || typeof flowGate.grantByApproval !== 'function') {
      return { ok: false, reason: 'no-gate' };
    }
    const sent = sendCard('flow', qq, toolName, '', '');
    if (sent === null) return { ok: false, reason: 'send-rejected' };
    return { ok: true, seconds: sent.seconds };
  }

  /**
   * A 通道：接 dsh 的 `approval/request` 瀑布。
   *
   * 返回 Promise<ApprovalOutcome> = 「这条我接管了」；返回 null = 「不接管，
   * 调用方应当 next() 交回宿主」（开关关掉 / 没有主人 / 已取消 / 卡发不出去）。
   *
   * @param {any} request dsh 的 ApprovalRequestEvent（agent/toolName/callId/reason/signal）
   * @returns {Promise<'allowed-once'|'rejected'|'cancelled'>|null}
   */
  function parkDsh(request) {
    if (dshCardEnabled() !== true) return null;
    if (request?.signal?.aborted === true) return null;
    const qq = String(ownerQq() || '');
    if (qq === '') return null;

    const toolName = String(request?.toolName ?? '');
    const command = commandOf(request);
    const reason = String(request?.reason ?? request?.displayReason?.zh ?? request?.displayReason?.en ?? '');
    const sent = sendCard('dsh', qq, toolName, command, reason);
    if (sent === null) return null; // 发不出去就交回宿主，网页弹窗照旧

    return new Promise((resolve) => {
      const entry = pending.get(sent.nonce);
      if (entry === undefined) { resolve('cancelled'); return; }
      entry.resolve = resolve;
      const signal = request?.signal;
      if (signal !== undefined && signal !== null) {
        entry.signal = signal;
        const onAbort = () => {
          const current = pending.get(sent.nonce);
          if (current !== entry) return;
          drop(sent.nonce);
          settleEntry(entry, 'cancelled');
        };
        entry.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      log('dsh 审批已转 QQ，等待点击：tool=' + toolName + ' nonce=' + sent.nonce);
    });
  }

  /**
   * 统一的按钮点击入口。返回 true 表示这条帧已被消费（不要当成用户消息开会话）。
   * @param {any} frame
   */
  function handleInteraction(frame) {
    if (frame === null || frame === undefined) return false;
    if (frame.sub_type !== 'interaction') return false;
    const raw = (frame.button_data !== undefined && frame.button_data !== null)
      ? frame.button_data : frame.text;
    const button = decodeButtonData(raw);
    if (button === null || button.t !== 'approval') return false; // 别的按钮交给业务侧
    const nonce = String(button.n ?? '');
    const entry = pending.get(nonce);
    if (entry === undefined) {
      log('收到授权卡点击，但卡片已过期/已被替换（nonce=' + (nonce || '?') + '），忽略');
      return true; // 仍然消费掉，别让 nonce 变成对话内容
    }
    const clicker = String(frame.clicker_id ?? frame.user_id ?? '');
    if (clicker !== String(entry.qq) && isOwner(clicker) !== true) {
      log('授权卡点击者不是主人，忽略：clicker=' + (clicker || '(空)'));
      return true;
    }
    drop(nonce);
    const allow = button.d === 'allow';

    // A 通道：把结果交回 dsh 的审批瀑布
    if (entry.kind === 'dsh') {
      log('dsh 审批点击结果：tool=' + entry.toolName + ' → ' + (allow ? 'allowed-once' : 'rejected'));
      settleEntry(entry, allow ? 'allowed-once' : 'rejected');
      return true;
    }

    // B 通道：点允许才签一次性 grant
    if (!allow) {
      log('授权卡被拒绝：tool=' + entry.toolName);
      return true;
    }
    const granted = flowGate.grantByApproval(entry.qq, 'QQ 授权卡：' + entry.toolName, entry.toolName);
    if (granted.ok !== true) {
      log('授权卡已点允许，但签发授权失败：' + String(granted.reason || ''));
      sendApprovalText(entry.qq, '授权失败：' + String(granted.reason || '未知原因') + '，请检查流程授权配置。');
      return true;
    }
    log('授权卡通过：tool=' + entry.toolName + ' grant=' + String(granted.grantId || ''));
    sendApprovalText(entry.qq, '✅ 已授权一次：' + entry.toolName + '（' + String(granted.ttlSeconds || '') + ' 秒内有效，用一次即销）。让我重试就行。');
    return true;
  }

  /** 点击结果回执私聊纯文本：走 outbound（无 outbound 的单测走旧 writeToAdapter）。 */
  function sendApprovalText(qq, text) {
    const body = String(text === undefined || text === null ? '' : text);
    if (outbound !== null && typeof outbound.deliverSync === 'function') {
      outbound.deliverSync(createOutboundMessage({
        to: { kind: 'private', id: String(qq) },
        text: body,
        meta: { source: { kind: 'approval' }, markdown: false },
      }));
      return;
    }
    writeToAdapter({ type: 'send', message_type: 'private', target_id: qq, text: body });
  }

  return Object.freeze({
    protocolIsOfficial,
    flowCardEnabled,
    dshCardEnabled,
    offer,
    parkDsh,
    handleInteraction,
  });
}
