/**
 * 回合执行器（TurnRunner）：常规回合的统一执行入口（P1-2 / REPORT.md §3.4、§5.3）。
 *
 * 职责：
 *   - runUserTurn：用户回合（入站消息 / 授权续跑）入 TurnQueue 串行 + pendingTurns 记账，
 *     再调用注入的 runTurn 实现（gateway/turn-runtime.js 的 runTurn）；after 回调（产物投递）随队列。
 *   - runNoticeTurn：系统会话通知回合（主动发言等）：入同一 TurnQueue 串行 + pendingTurns 记账 →
 *     固定 guest 身份作用域（enterGuestTurnScope）→ 经 SessionNoticeService 投递 notice（wake/steer/
 *     next-step/silent）→ wake/steer 时等回合结束（带超时，超时 cancel({kind:'disposed'}) 且保持
 *     guest 快照 fail-closed）→ extractReply 只取该通知消息之后的 assistant 文本 →
 *     空回复/静默标记静默丢弃 → 非空则经 OutboundService 用显式 MessageTarget 发出。
 *   - 静态主动发言策略：systemPrompt.section('qq:proactive', order 210, text 为 provider 函数读配置)，
 *     不进 runtime-context；每 tick 变化的信息只在 notice 的 summary/content 里。
 *   - 共享的 extractReply / lastTurnReason / proactiveIdleTimeoutMs 也在这里导出，turn-runtime 复用。
 *
 * 不直接调 LLM、不伪造入站 frame；依赖（sessionApi/turnQueue/noticeService/outbound/runTurn）由
 * 组合根注入，单测可全部用桩。
 */

import { createTurnQueue } from '../session/turn-queue.js';
import { openGuestTurnScope } from '../session/session-service.js';
import { normalizeNoticeReply, buildProactiveStrategyText } from '../session/notice-kinds.js';
import { targetOfEntry } from './target.js';

/** 通知回合（主动发言）的默认等待上限（毫秒）。可用 proactive.idleTimeoutMs / 调用参数覆盖；0 = 不设上限。 */
export const PROACTIVE_IDLE_TIMEOUT_DEFAULT_MS = 180000;

/** 取本次通知回合的等待上限：显式 override 优先，其次 proactive.idleTimeoutMs；0 表示不限，非法值回落默认。 */
export function proactiveIdleTimeoutMs(cfg, override) {
  const raw = (override !== undefined && override !== null)
    ? override
    : ((cfg !== null && cfg !== undefined && cfg.proactive !== undefined && cfg.proactive !== null) ? cfg.proactive.idleTimeoutMs : undefined);
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return PROACTIVE_IDLE_TIMEOUT_DEFAULT_MS;
  return Math.floor(value);
}

/**
 * 只取 afterId（本条消息 id）之后新增的 assistant 文本；本轮无回复返回 ''，绝不回退重发上一轮内容。
 * @param {any} agent
 * @param {any} afterId
 * @returns {string}
 */
export function extractReply(agent, afterId) {
  const session = (agent === null || agent === undefined) ? null : agent.session;
  if (session === null || session === undefined || typeof session.deriveMessages !== 'function') return '';
  const messages = session.deriveMessages();
  if (!Array.isArray(messages)) return '';
  let start = 0;
  if (afterId !== undefined && afterId !== null) {
    const at = messages.findIndex((m) => m !== null && typeof m === 'object' && m.id === afterId);
    if (at < 0) return '';      // 锚点不在日志里：宁可不回，也不回退到上一轮内容
    start = at + 1;
  }
  for (let index = messages.length - 1; index >= start; index -= 1) {
    const message = messages[index];
    if (message === null || typeof message !== 'object' || message.role !== 'assistant') continue;
    if (!Array.isArray(message.content)) continue;
    let text = '';
    for (const block of message.content) {
      if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') text += block.text;
    }
    if (text.trim() !== '') return text.trim();
  }
  return '';
}

/**
 * 把 turn/end reason 清洗成一句话：只保留失败号（400/503/429…），隐藏 request id 等敏感内容。
 * @param {any} agent
 * @param {(reason: any) => string} [summarize]
 * @returns {string}
 */
export function lastTurnReason(agent, summarize) {
  const clean = typeof summarize === 'function' ? summarize : (reason) => (reason && reason.error && reason.error.status ? String(reason.error.status) : '未知原因');
  try {
    const session = agent.session;
    const events = session.snapshotEvents(0, session.seq);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index].type === 'turn/end') return clean(events[index].data.reason);
    }
    return '本回合未结束（' + String(events.length) + ' 个事件）';
  } catch (error) {
    return '读取日志失败：' + (error !== null && error !== undefined && error.message ? error.message : String(error));
  }
}

/**
 * @param {{
 *   TAG?: string,
 *   getConfig?: () => any,
 *   getState?: () => any,
 *   describeError?: (error: any) => string,
 *   sessionApi?: any,
 *   turnQueue?: any,
 *   noticeService?: any,
 *   outbound?: any,
 *   runTurn?: (...args: any[]) => any,
 *   summarizeTurnReason?: (reason: any) => string,
 *   cleanupImageCache?: (entry: any) => any,
 *   log?: (line: string) => void,
 *   logError?: (line: string) => void,
 *   timers?: { setTimeout?: (fn: () => void, ms: number) => any, clearTimeout?: (handle: any) => void }
 * }} deps
 */
export function createTurnRunner(deps) {
  /** @type {any} */
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const TAG = typeof d.TAG === 'string' ? d.TAG : '[dsh-qq-bot]';
  const getConfig = typeof d.getConfig === 'function' ? d.getConfig : () => ({});
  const describeError = typeof d.describeError === 'function'
    ? d.describeError
    : (error) => (error !== null && error !== undefined && error.message ? String(error.message) : String(error));
  const sessionApi = (d.sessionApi !== null && d.sessionApi !== undefined && typeof d.sessionApi === 'object') ? d.sessionApi : null;
  const noticeService = (d.noticeService !== null && d.noticeService !== undefined && typeof d.noticeService === 'object') ? d.noticeService : null;
  const outbound = (d.outbound !== null && d.outbound !== undefined && typeof d.outbound === 'object') ? d.outbound : null;
  const runTurnImpl = typeof d.runTurn === 'function' ? d.runTurn : null;
  const summarizeTurnReason = typeof d.summarizeTurnReason === 'function' ? d.summarizeTurnReason : null;
  const cleanupImageCache = typeof d.cleanupImageCache === 'function' ? d.cleanupImageCache : null;
  const log = typeof d.log === 'function' ? d.log : (line) => console.log(TAG + ' ' + line);
  const logError = typeof d.logError === 'function' ? d.logError : (line) => console.error(TAG + ' ' + line);
  const queueService = (d.turnQueue !== null && d.turnQueue !== undefined && typeof d.turnQueue === 'object' && typeof d.turnQueue.enqueue === 'function')
    ? d.turnQueue
    : createTurnQueue({ log: logError });
  const timers = (d.timers !== null && typeof d.timers === 'object') ? d.timers : null;
  const setTimeoutFn = (timers !== null && typeof timers.setTimeout === 'function') ? timers.setTimeout : setTimeout;
  const clearTimeoutFn = (timers !== null && typeof timers.clearTimeout === 'function') ? timers.clearTimeout : clearTimeout;

  /** 通知回合等待 agent 空闲；超时返回 false（unref 定时器不拖住进程退出）。 */
  function waitIdle(agent, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => { if (done === true) return; done = true; clearTimeoutFn(handle); resolve(value); };
      const handle = setTimeoutFn(() => finish(false), timeoutMs);
      if (handle !== null && handle !== undefined && typeof handle.unref === 'function') handle.unref();
      let idle;
      try { idle = agent.whenIdle(); } catch { finish(true); return; }
      Promise.resolve(idle).then(() => finish(true), () => finish(true));
    });
  }

  /** 主动发言静态策略段：注册一次，text 用 provider 函数每次组装读当前配置（热更新即生效）。 */
  function ensureProactiveSection(agent) {
    if (agent === null || agent === undefined) return false;
    const marks = agent.__qqSections === undefined ? (agent.__qqSections = {}) : agent.__qqSections;
    if (marks['qq:proactive'] === true) return true;
    const agentCtx = agent.ctx;
    if (agentCtx === null || agentCtx === undefined) return false;
    let sp;
    try { sp = (typeof agentCtx.get === 'function') ? agentCtx.get('systemPrompt') : agentCtx.systemPrompt; }
    catch (error) { sp = undefined; }
    if (sp === undefined || sp === null || typeof sp.section !== 'function') return false;
    try {
      // provider 函数：每次系统提示组装时读取当前配置；proactive 关闭时返回空串（不贡献文本）。
      const provider = () => {
        const cfg = getConfig();
        if (cfg === null || typeof cfg !== 'object') return '';
        const p = (cfg.proactive !== null && typeof cfg.proactive === 'object') ? cfg.proactive : {};
        return p.enabled === true ? buildProactiveStrategyText(cfg) : '';
      };
      sp.section({ name: 'qq:proactive', order: 210, text: provider, interpolate: false });
      marks['qq:proactive'] = true;
      return true;
    } catch (error) {
      log('主动发言策略段注入失败（不影响对话）：' + describeError(error));
      return false;
    }
  }

  /**
   * 用户回合：入 TurnQueue（pendingTurns 记账）→ 调注入的 runTurn 实现 → 可选 after（产物投递）。
   * 签名与 turn-runtime.runTurn 对齐（auth-flow 的 getRunTurn 与 acceptMessage 都走这里）。
   *
   * @param {any} entry 会话条目
   * @param {any} frame 入站帧
   * @param {string} text 用户文本
   * @param {number} generation 回合 generation
   * @param {boolean} allowDsh 是否允许 DSH 工具
   * @param {boolean} quoteReply 是否引用回复
   * @param {any} speaker 回合发言人快照
   * @param {{ after?: () => any, onError?: (error: any) => void, count?: boolean }} [options]
   */
  function runUserTurn(entry, frame, text, generation, allowDsh, quoteReply, speaker, options) {
    const opts = (options !== null && typeof options === 'object') ? options : {};
    const execute = async () => {
      if (runTurnImpl === null) throw new Error('TurnRunner 缺少 runTurn 实现');
      const result = await runTurnImpl(entry, frame, text, generation, allowDsh, quoteReply, speaker);
      if (typeof opts.after === 'function') await opts.after();
      return result;
    };
    return queueService.enqueue(entry, execute, {
      count: opts.count !== false,
      ...(typeof opts.onError === 'function' ? { onError: opts.onError } : {}),
    });
  }

  /**
   * 通知回合：与用户回合共用 TurnQueue / pendingTurns / extractReply / OutboundService。
   * 通知回合固定 guest 身份（turnSpeaker guest 快照 + dshAllowed=false）；超时保持 guest 快照 fail-closed。
   * 空回复或静默标记（[静默] 等）→ 静默丢弃、不经出站发送；非空回复用显式 MessageTarget 发送。
   *
   * @param {any} entry 会话条目
   * @param {{
   *   kind: string, cue?: any, summary?: string, content?: string, delivery?: 'wake'|'steer'|'next-step'|'silent',
   *   dedupeKey?: string, groupId?: string, target?: { kind: 'group'|'private', id: string },
   *   model?: { provider?: string, model?: string }, timeoutMs?: number,
   *   source?: any, strategy?: boolean
   * }} options
   * @returns {Promise<{ ok: boolean, sent: boolean, text: string, reason: string, messageId?: string, delivery?: string, target?: any }>}
   */
  async function runNoticeTurn(entry, options) {
    const opts = (options !== null && typeof options === 'object') ? options : {};
    if (entry === null || entry === undefined || typeof entry !== 'object') return { ok: false, sent: false, text: '', reason: 'no-entry' };
    if (entry.agent === null || entry.agent === undefined) return { ok: false, sent: false, text: '', reason: 'no-agent' };
    if (entry.guardUnavailable === true) return { ok: false, sent: false, text: '', reason: 'guard-unavailable' };
    if (noticeService === null || typeof noticeService.deliver !== 'function') return { ok: false, sent: false, text: '', reason: 'no-notice-service' };
    const groupIdRaw = (opts.groupId !== undefined && opts.groupId !== null) ? String(opts.groupId).trim() : '';
    const guestSnapshot = { userId: '', groupId: groupIdRaw === '' ? null : groupIdRaw, tier: 'guest', owner: false, sources: [] };
    let target = (opts.target !== undefined && opts.target !== null) ? opts.target : null;
    if (target === null && groupIdRaw !== '') target = { kind: 'group', id: groupIdRaw };
    if (target === null) target = targetOfEntry(entry, guestSnapshot);
    if (target === null || target === undefined || typeof target !== 'object' || String(target.id || '') === '') {
      return { ok: false, sent: false, text: '', reason: 'no-target' };
    }
    const delivery = (typeof opts.delivery === 'string' && opts.delivery !== '') ? opts.delivery : 'wake';
    const timeoutMs = proactiveIdleTimeoutMs(getConfig(), opts.timeoutMs);
    const task = () => runNoticeTurnBody(entry, opts, target, guestSnapshot, delivery, timeoutMs);
    return queueService.enqueue(entry, task, { count: true });
  }

  /** runNoticeTurn 的回合实体（已在 entry 串行队列内执行）。 */
  async function runNoticeTurnBody(entry, opts, target, guestSnapshot, delivery, timeoutMs) {
    const agent = entry.agent;
    const guestScope = (sessionApi !== null && typeof sessionApi.enterGuestTurnScope === 'function')
      ? sessionApi.enterGuestTurnScope(entry, guestSnapshot)
      : openGuestTurnScope(entry, guestSnapshot);
    if (opts.strategy === true || opts.kind === 'proactive') ensureProactiveSection(agent);
    // 可选：发言阶段模型在通知回合内切换，结束/异常一律切回（不残留）。
    let previousModel;
    try { previousModel = (typeof agent.model?.current === 'function') ? agent.model.current() : undefined; }
    catch (error) { previousModel = undefined; }
    const model = opts.model;
    let switched = false;
    if (model !== null && model !== undefined && typeof agent.model?.select === 'function'
      && String(model.provider || '') !== '' && String(model.model || '') !== '') {
      try {
        agent.model.select({ provider: String(model.provider), model: String(model.model) });
        switched = true;
      } catch (error) {
        log('通知回合：切换发言模型失败（沿用当前模型）：' + describeError(error));
      }
    }
    let timedOut = false;
    let delivered = null;
    let messageId = '';
    let reply = '';
    let sent = false;
    let reason = '';
    try {
      delivered = await noticeService.deliver({
        entry,
        kind: opts.kind,
        cue: opts.cue,
        summary: opts.summary,
        content: opts.content,
        delivery,
        dedupeKey: opts.dedupeKey,
      });
      if (delivered !== null && delivered !== undefined && delivered.accepted === true) {
        messageId = (delivered.messageId !== undefined && delivered.messageId !== null) ? String(delivered.messageId) : '';
        if (delivery === 'wake' || delivery === 'steer') {
          const idle = timeoutMs === 0
            ? await Promise.resolve(agent.whenIdle()).then(() => true, () => true)
            : await waitIdle(agent, timeoutMs);
          if (idle !== true) {
            timedOut = true;
            log('通知回合：' + String(timeoutMs) + 'ms 内没有结束，放弃本次发言');
            try {
              if (typeof agent.cancel === 'function') agent.cancel({ kind: 'disposed' });
            } catch (error) {
              log('通知回合：取消残留回合失败：' + describeError(error));
            }
          } else {
            reply = normalizeNoticeReply(extractReply(agent, messageId));
          }
        } else {
          // next-step / silent：只投递上下文，不单独开回合，无回复可提取。
          reason = 'no-turn';
        }
      } else {
        reason = (delivered !== null && delivered !== undefined && delivered.reason) ? String(delivered.reason) : 'not-delivered';
      }
      if (timedOut !== true && reply !== '' && (delivery === 'wake' || delivery === 'steer')) {
        if (outbound !== null && typeof outbound.send === 'function') {
          const source = (opts.source !== null && typeof opts.source === 'object') ? opts.source : { kind: 'proactive' };
          const result = await outbound.send(target, reply, { source });
          sent = result !== null && result !== undefined && result.ok === true;
          if (sent !== true) reason = 'send-failed';
        } else {
          reason = 'no-outbound';
        }
      } else if (timedOut !== true && reply === '' && reason === '') {
        reason = 'silent';
      }
    } finally {
      if (switched === true && previousModel !== undefined && previousModel !== null
        && typeof agent.model?.select === 'function') {
        try {
          agent.model.select({
            provider: previousModel.provider,
            model: previousModel.model,
            ...(previousModel.reasoningEffort === undefined ? {} : { reasoningEffort: previousModel.reasoningEffort }),
          });
        } catch (error) {
          log('通知回合：切回原模型失败：' + describeError(error));
        }
      }
      // 超时：残留回合仍可能读 entry.turnSpeaker / dshAllowed → 保留 guest 快照与 dshAllowed=false（fail-closed）；
      // 正常结束：清 guest 快照并恢复原 dshAllowed。
      if (timedOut !== true) guestScope.restore();
      else guestScope.keep();
      if (messageId !== '' && typeof noticeService.markConsumed === 'function') noticeService.markConsumed(messageId);
      // 通知回合结算：清理本会话图片缓存（qq_history 下载的原图也在这里）。
      // 超时分支残留回合可能还在用图，保留缓存交给定期 sweep 兜底。
      if (timedOut !== true && cleanupImageCache !== null) {
        try { await cleanupImageCache(entry); }
        catch (error) { log('通知回合图片缓存清理失败：' + describeError(error)); }
      }
    }
    if (timedOut === true) return { ok: false, sent: false, text: '', reason: 'timeout', messageId, delivery };
    if (delivered === null || delivered === undefined || delivered.accepted !== true) {
      return { ok: false, sent: false, text: '', reason: reason === '' ? 'not-delivered' : reason, messageId, delivery };
    }
    return {
      ok: true,
      sent,
      text: sent === true ? reply : '',
      reason: sent === true ? '' : (reason === '' ? 'silent' : reason),
      messageId,
      delivery,
      target,
    };
  }

  /** 只读诊断：最近的回合超时上限（测试/排障用）。 */
  function timeoutFor(options) {
    return proactiveIdleTimeoutMs(getConfig(), (options !== null && typeof options === 'object') ? options.timeoutMs : undefined);
  }

  return {
    runUserTurn,
    runNoticeTurn,
    ensureProactiveSection,
    extractReply,
    lastTurnReason: (agent) => lastTurnReason(agent, summarizeTurnReason),
    timeoutFor,
    turnQueue: queueService,
  };
}
