/**
 * 会话通知服务（SessionNoticeService）：把内部系统通知投递到 QQ 会话对应的 DSH 会话 inbox。
 *
 * 语义（REPORT.md §5.3 / §7.2 P1-2）：
 *   - 通知一律走 user 角色消息，但 source 声明为 `{ kind: <kindDef.sourceKind>, form: 'notice', summary }`，
 *     summary ≤120（宿主 CONTEXT_SUMMARY_MAX_CHARS）——绝不冒充 `kind:'user'`；
 *   - 投递方式（delivery）：
 *       'wake'      → agent.followup(msg)（等价 agent.send(msg,'next-turn',true)：唤醒并开常规回合）
 *       'steer'     → agent.steer(msg)（仅运行中插话；idle 时也会开回合）
 *       'next-step' → agent.send(msg,'next-step',false)（不单独开回合的上下文）
 *       'silent'    → agent.inject(msg)（仅上下文、不唤醒；不用于主动发言）
 *   - 去重：dedupeKey 在 TTL 内已投递则拒绝重复投递（返回 duplicate）；
 *   - 取消：cancel(entry, messageId) 或 cancel(messageId) 调 agent.inbox.remove 撤回仍在排队的通知并清记录；
 *   - 不直接发 QQ 消息、不调 LLM、不拼业务提示词（正文/文案由 NoticeKind 或调用方给定）。
 *
 * 宿主能力（createUserMessage / boundContextSummary）由组合根注入；缺省时用本地等价实现，
 * 保证单测与未解析到 @deepseek-ai/dsh-llm 的环境仍可运行。
 */

import { createNoticeKinds, boundNoticeSummary, NOTICE_DELIVERIES } from './notice-kinds.js';

let noticeSeq = 0;

function uid(prefix) {
  noticeSeq += 1;
  return prefix + '-' + Date.now().toString(36) + '-' + noticeSeq.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function localBoundContextSummary(summary) {
  return boundNoticeSummary(summary);
}

function localCreateUserMessage(input) {
  return {
    id: uid('qqnotice'),
    role: 'user',
    content: Array.isArray(input.content) ? input.content : [],
    source: input.source,
  };
}

function normalizeContent(content) {
  if (Array.isArray(content)) {
    const blocks = content.filter((item) => item !== null && typeof item === 'object');
    return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
  }
  return [{ type: 'text', text: String(content === undefined || content === null ? '' : content) }];
}

/**
 * @param {{
 *   getConfig?: () => any,
 *   getState?: () => any,
 *   kinds?: any,
 *   createUserMessage?: (input: any) => any,
 *   boundContextSummary?: (summary: string) => string,
 *   resolveEntry?: (route: any) => Promise<any> | any,
 *   log?: (line: string) => void,
 *   now?: () => number,
 *   dedupeTtlMs?: number
 * }} deps
 */
export function createSessionNoticeService(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const getConfig = typeof d.getConfig === 'function' ? d.getConfig : () => ({});
  const kinds = (d.kinds !== null && typeof d.kinds === 'object' && typeof d.kinds.get === 'function')
    ? d.kinds : createNoticeKinds();
  const makeMessage = typeof d.createUserMessage === 'function' ? d.createUserMessage : localCreateUserMessage;
  const boundSummary = typeof d.boundContextSummary === 'function' ? d.boundContextSummary : localBoundContextSummary;
  const resolveEntry = typeof d.resolveEntry === 'function' ? d.resolveEntry : null;
  const log = typeof d.log === 'function' ? d.log : () => {};
  const now = typeof d.now === 'function' ? d.now : () => Date.now();
  const rawTtl = Number(d.dedupeTtlMs);
  const dedupeTtlMs = Number.isFinite(rawTtl) && rawTtl >= 0 ? Math.floor(rawTtl) : 10 * 60 * 1000;

  /** dedupeKey -> { messageId, entryKey, at } */
  const dedupeIndex = new Map();
  /** messageId -> { messageId, entryKey, kindId, delivery, dedupeKey, at, agent } */
  const pending = new Map();
  const counters = { delivered: 0, deduped: 0, cancelled: 0, rejected: 0 };

  function pruneDedupe() {
    const t = now();
    for (const [key, item] of dedupeIndex) {
      if (t - item.at > dedupeTtlMs) dedupeIndex.delete(key);
    }
  }

  function deliveryOf(method, agent) {
    if (agent === null || agent === undefined || typeof agent !== 'object') return false;
    if (method === 'wake') return typeof agent.followup === 'function' || typeof agent.send === 'function';
    if (method === 'steer') return typeof agent.steer === 'function';
    if (method === 'next-step') return typeof agent.send === 'function';
    if (method === 'silent') return typeof agent.inject === 'function';
    return false;
  }

  function sendToAgent(agent, message, delivery) {
    if (delivery === 'wake') {
      if (typeof agent.followup === 'function') { agent.followup(message); return; }
      agent.send(message, 'next-turn', true);
      return;
    }
    if (delivery === 'steer') { agent.steer(message); return; }
    if (delivery === 'next-step') { agent.send(message, 'next-step', false); return; }
    if (delivery === 'silent') { agent.inject(message); return; }
    throw new RangeError('未知 delivery：' + String(delivery));
  }

  function entryKeyOf(entry) {
    if (entry === null || typeof entry !== 'object') return '';
    return typeof entry.key === 'string' ? entry.key : (typeof entry.sessionId === 'string' ? entry.sessionId : '');
  }

  /**
   * 投递一条会话通知。
   *
   * @param {{
   *   entry?: any,
   *   route?: any,
   *   kind?: string,
   *   cue?: any,
   *   summary?: string,
   *   content?: string|Array<any>,
   *   delivery?: 'wake'|'steer'|'next-step'|'silent',
   *   dedupeKey?: string,
   *   meta?: any
   * }} input
   * @returns {Promise<{ accepted: boolean, messageId?: string, delivery?: string, kind?: string, reason?: string, entryKey?: string, summary?: string }>}
   */
  async function deliver(input) {
    const opts = (input !== null && typeof input === 'object') ? input : {};
    let entry = opts.entry;
    if ((entry === null || entry === undefined) && opts.route !== undefined && opts.route !== null && resolveEntry !== null) {
      try { entry = await resolveEntry(opts.route); } catch (error) { entry = undefined; }
    }
    if (entry === null || entry === undefined || typeof entry !== 'object') {
      counters.rejected += 1;
      return { accepted: false, reason: 'no-entry', kind: String(opts.kind ?? '') };
    }
    const entryKey = entryKeyOf(entry);
    const kindId = String(opts.kind ?? '').trim();
    const kindDef = kinds.get(kindId);
    if (kindDef === null) {
      counters.rejected += 1;
      return { accepted: false, reason: 'unknown-kind', kind: kindId, entryKey };
    }
    const cfg = (typeof getConfig === 'function') ? getConfig() : {};
    if (kindDef.enabled(cfg) !== true) {
      counters.rejected += 1;
      return { accepted: false, reason: 'disabled', kind: kindId, entryKey };
    }
    if (entry.guardUnavailable === true) {
      counters.rejected += 1;
      return { accepted: false, reason: 'guard-unavailable', kind: kindId, entryKey };
    }
    const agent = entry.agent;
    if (agent === null || agent === undefined) {
      counters.rejected += 1;
      return { accepted: false, reason: 'no-agent', kind: kindId, entryKey };
    }
    const delivery = (typeof opts.delivery === 'string' && opts.delivery.length > 0)
      ? opts.delivery
      : (kindDef.wake === true ? 'wake' : 'silent');
    if (NOTICE_DELIVERIES.includes(delivery) !== true) {
      counters.rejected += 1;
      return { accepted: false, reason: 'bad-delivery', kind: kindId, entryKey };
    }
    if (deliveryOf(delivery, agent) !== true) {
      counters.rejected += 1;
      return { accepted: false, reason: 'unsupported-delivery', kind: kindId, delivery, entryKey };
    }
    // 去重
    pruneDedupe();
    const dedupeKeyRaw = typeof opts.dedupeKey === 'string' && opts.dedupeKey !== '' ? opts.dedupeKey : '';
    if (dedupeKeyRaw !== '') {
      const seen = dedupeIndex.get(dedupeKeyRaw);
      if (seen !== undefined && now() - seen.at <= dedupeTtlMs) {
        counters.deduped += 1;
        return { accepted: false, reason: 'duplicate', messageId: seen.messageId, kind: kindId, delivery, entryKey };
      }
    }
    // 文案：调用方给了就用，否则交给 NoticeKind（系统模板 + cue 参数）
    const rawSummary = opts.summary !== undefined && opts.summary !== null
      ? String(opts.summary)
      : String(kindDef.buildSummary(opts.cue) ?? '');
    const summary = boundNoticeSummary(boundSummary(rawSummary));
    const text = opts.content !== undefined && opts.content !== null
      ? opts.content
      : kindDef.buildContent(opts.cue, cfg);
    const content = normalizeContent(text);
    const source = { kind: kindDef.sourceKind, form: 'notice', summary };
    let message;
    try {
      message = makeMessage({ content, source });
    } catch (error) {
      log('会话通知消息构造失败：' + String(error && error.message ? error.message : error));
      counters.rejected += 1;
      return { accepted: false, reason: 'message-failed', kind: kindId, delivery, entryKey };
    }
    if (message === null || message === undefined || typeof message !== 'object') {
      counters.rejected += 1;
      return { accepted: false, reason: 'message-failed', kind: kindId, delivery, entryKey };
    }
    try {
      sendToAgent(agent, message, delivery);
    } catch (error) {
      log('会话通知投递失败（' + kindId + ' / ' + delivery + '）：' + String(error && error.message ? error.message : error));
      counters.rejected += 1;
      return { accepted: false, reason: 'send-failed', kind: kindId, delivery, entryKey };
    }
    const messageId = message.id !== undefined && message.id !== null ? String(message.id) : '';
    if (messageId !== '') {
      pending.set(messageId, { messageId, entryKey, kindId, delivery, dedupeKey: dedupeKeyRaw, at: now(), agent });
      if (pending.size > 500) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }
    }
    if (dedupeKeyRaw !== '') dedupeIndex.set(dedupeKeyRaw, { messageId, entryKey, at: now() });
    counters.delivered += 1;
    return { accepted: true, messageId, delivery, kind: kindId, entryKey, summary };
  }

  /**
   * 撤回一条仍在排队的通知（agent.inbox.remove），并清掉本地记录。
   * 支持两种调用：cancel(entry, messageId) 或 cancel(messageId)（用投递时记下的 agent）。
   * @param {any} entryOrMessageId
   * @param {string} [maybeMessageId]
   * @returns {boolean} 是否命中了一条本地已投递的通知或真的从 inbox 撤回了
   */
  function cancel(entryOrMessageId, maybeMessageId) {
    let entry = entryOrMessageId;
    let rawId = maybeMessageId;
    if (maybeMessageId === undefined) {
      rawId = entryOrMessageId;
      entry = null;
    }
    const id = String(rawId === undefined || rawId === null ? '' : rawId);
    if (id === '') return false;
    const record = pending.get(id);
    const agent = (entry !== null && entry !== undefined && typeof entry === 'object' && entry.agent !== undefined && entry.agent !== null)
      ? entry.agent
      : ((record !== undefined) ? record.agent : null);
    let removed = false;
    if (agent !== null && agent !== undefined && agent.inbox !== null && agent.inbox !== undefined && typeof agent.inbox.remove === 'function') {
      try { removed = agent.inbox.remove(id) === true; } catch { removed = false; }
    }
    if (record !== undefined) {
      pending.delete(id);
      if (record.dedupeKey !== '') dedupeIndex.delete(record.dedupeKey);
      counters.cancelled += 1;
    }
    return record !== undefined || removed === true;
  }

  /** 清理某个会话条目下所有在途通知（插件卸载 / 配置切换 / 会话回收时调用）。 */
  function cancelEntry(entry) {
    const key = entryKeyOf(entry);
    let count = 0;
    for (const record of [...pending.values()]) {
      if (key !== '' && record.entryKey !== key) continue;
      if (cancel(entry, record.messageId) === true) count += 1;
    }
    return count;
  }

  /** 丢弃某条通知的本地记录（TurnRunner 消费完通知回合后调用，避免 pending 表无限增长）。 */
  function markConsumed(messageId) {
    const id = String(messageId === undefined || messageId === null ? '' : messageId);
    if (id === '') return false;
    return pending.delete(id);
  }

  /** 只读：某个会话 agent 的 inbox 里仍在排队的消息（诊断/测试用）。 */
  function inboxOf(entry) {
    const agent = entry !== null && entry !== undefined && typeof entry === 'object' ? entry.agent : null;
    const inbox = agent !== null && agent !== undefined ? agent.inbox : null;
    if (inbox === null || inbox === undefined) return [];
    const out = [];
    if (Array.isArray(inbox.nextTurn)) out.push(...inbox.nextTurn);
    if (Array.isArray(inbox.nextStep)) out.push(...inbox.nextStep);
    return out;
  }

  function pendingNotices() {
    return [...pending.values()].map((item) => ({
      messageId: item.messageId, entryKey: item.entryKey, kindId: item.kindId,
      delivery: item.delivery, dedupeKey: item.dedupeKey, at: item.at,
    }));
  }

  function stats() {
    return { ...counters, pending: pending.size, dedupe: dedupeIndex.size };
  }

  return Object.freeze({
    deliver,
    cancel,
    cancelEntry,
    markConsumed,
    inboxOf,
    pendingNotices,
    pendingReceipts: pendingNotices,
    stats,
    kinds,
  });
}
