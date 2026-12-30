/**
 * 出站投递层（Outbox）：把 OutboundEnvelope 经翻译器变成适配器现有帧，接住 send_result 回执。
 *
 * 职责（REPORT.md §3.3 / §7.2 P1-1）：
 *   - 同 conversation 串行队列（Promise 链）：同一会话的出站按顺序发送，延迟气泡/显式 [/br/] 都在队列内调度；
 *   - 延迟调度：part.scheduledDelayMs 是「从本信封首条发出起算的累积延迟」（translator 口径），
 *     这里按 `remaining = scheduledDelayMs - (now - startAt)` 等待，绝不做「每帧独立等待后累加」；
 *   - 帧输出：只产出适配器既有 send / stream / action 帧（CONTRACT.md §3），大帧（base64 图）走
 *     writeToAdapterAsync，小帧走 writeToAdapter；
 *   - echo 回执：每个 send/stream 帧带唯一 echo（`qqo-<envelopeId>-<index>`），等待适配器 send_result；
 *     收到 ok:true 标 delivered，ok:false 标 failed；回执超时或适配器退出标 accepted（不假装 delivered）；
 *   - action 帧（文件上传/显式 action）：继续走 callAdapterAction（既有 action 回执 pending map 不变）；
 *   - envelope.meta.actionFirst：私聊纯文本先尝试 send_private_msg action，失败再退 send 帧（auth-flow 旧语义）；
 *   - 失败/丢弃绝不抛错：deliver 始终 resolve 一个 DeliveryResult；掉线/超时的在途回执由 adapterDown 结算。
 *
 * 不依赖全局状态；配置、写帧、动作、时钟、计时器全部由 composition root 注入（单测可注入假时钟/假适配器）。
 */

import { randomBytes } from 'node:crypto';
import { createOutboundMessage } from './envelope.js';
import { compileOutbound } from './translator.js';
import { createAdapterClient } from '../../gateway/adapter-client.js';

/** 单帧 send_result 回执等待上限（毫秒）；超时按 accepted 处理，不假装 delivered。 */
export const DEFAULT_RECEIPT_TIMEOUT_MS = 5000;
/** 大帧写超时默认值（毫秒）。 */
export const DEFAULT_WRITE_TIMEOUT_MS = 15000;
/** action 帧默认超时（毫秒）；上传动作 120s。 */
export const DEFAULT_ACTION_TIMEOUT_MS = 120000;

function safeError(error, fallback = '未知错误') {
  if (error === null || error === undefined) return fallback;
  if (typeof error === 'string') return error === '' ? fallback : error;
  if (typeof error === 'object' && typeof error.message === 'string' && error.message !== '') return error.message;
  return String(error);
}

function positiveNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function extractMessageId(data) {
  if (data === null || data === undefined || typeof data !== 'object') return undefined;
  const raw = data.message_id !== undefined ? data.message_id : (data.messageId !== undefined ? data.messageId : data.id);
  if (raw === undefined || raw === null || String(raw) === '') return undefined;
  return raw;
}

/** 判断一帧是否需要走 writeToAdapterAsync（大帧整帧写，避免把管道塞满）。 */
function needsAsyncWrite(frame) {
  if (frame === null || typeof frame !== 'object') return false;
  if (typeof frame.text === 'string' && frame.text.length > 64 * 1024) return true;
  if (typeof frame.markdown === 'string' && frame.markdown.length > 64 * 1024) return true;
  if (Array.isArray(frame.message)) {
    for (const segment of frame.message) {
      if (segment === null || typeof segment !== 'object') continue;
      const data = (segment.data !== null && typeof segment.data === 'object') ? segment.data : {};
      for (const key of ['file', 'url', 'base64', 'path']) {
        const value = data[key];
        if (typeof value === 'string' && value.length > 4 * 1024) return true;
      }
    }
  }
  return false;
}

/**
 * @param {{
 *   getConfig?: () => any,
 *   getState?: () => any,
 *   writeToAdapter?: (frame: any) => boolean,
 *   writeToAdapterAsync?: (frame: any, timeoutMs?: number) => Promise<boolean>,
 *   callAdapterAction?: (action: string, params: any, timeoutMs?: number) => Promise<any>,
 *   adapter?: any,
 *   log?: (line: string) => void,
 *   now?: () => number,
 *   timers?: { setTimeout?: (fn: () => void, ms: number) => any, clearTimeout?: (handle: any) => void },
 *   sleep?: (ms: number) => Promise<void>,
 *   random?: () => number,
 *   receiptTimeoutMs?: number
 * }} deps
 */
export function createOutbox(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const getConfig = typeof d.getConfig === 'function' ? d.getConfig : () => ({});
  const writeToAdapter = typeof d.writeToAdapter === 'function' ? d.writeToAdapter : null;
  const writeToAdapterAsync = typeof d.writeToAdapterAsync === 'function' ? d.writeToAdapterAsync : null;
  const callAdapterAction = typeof d.callAdapterAction === 'function' ? d.callAdapterAction : null;
  // AdapterClient（P2-2）：动作帧走 client.call，私聊纯文本 actionFirst 走语义方法 sendPrivateMessage。
  // 旧注入（裸 callAdapterAction/writeToAdapter）仍可用：缺 adapter 时按原函数包一个，线协议动作名不变。
  const providedAdapter = (d.adapter !== null && typeof d.adapter === 'object') ? d.adapter : null;
  const actionChannel = (providedAdapter !== null && typeof providedAdapter.sendPrivateMessage === 'function')
    ? providedAdapter
    : (callAdapterAction !== null ? createAdapterClient({
      call: callAdapterAction, write: writeToAdapter, writeAsync: writeToAdapterAsync,
    }) : null);
  const log = typeof d.log === 'function' ? d.log : () => {};
  const now = typeof d.now === 'function' ? d.now : () => Date.now();
  const timers = (d.timers !== null && typeof d.timers === 'object') ? d.timers : null;
  const setTimeoutFn = (timers !== null && typeof timers.setTimeout === 'function') ? timers.setTimeout : setTimeout;
  const clearTimeoutFn = (timers !== null && typeof timers.clearTimeout === 'function') ? timers.clearTimeout : clearTimeout;
  const random = typeof d.random === 'function' ? d.random : Math.random;
  const receiptTimeoutMs = Number.isFinite(Number(d.receiptTimeoutMs)) ? Math.max(0, Number(d.receiptTimeoutMs)) : DEFAULT_RECEIPT_TIMEOUT_MS;
  const sleep = typeof d.sleep === 'function'
    ? d.sleep
    : (ms) => new Promise((resolve) => {
      const handle = setTimeoutFn(() => resolve(undefined), ms);
      if (handle !== null && handle !== undefined && typeof handle.unref === 'function') handle.unref();
    });

  /** conversation -> Promise（同会话串行队列尾部） */
  const queues = new Map();
  /** echo -> pending 回执条目 */
  const pending = new Map();
  const counters = { delivered: 0, accepted: 0, failed: 0, dropped: 0, timeouts: 0, parts: 0 };

  function cfgOf() {
    const cfg = getConfig();
    return (cfg !== null && typeof cfg === 'object') ? cfg : {};
  }

  function ensureEnvelope(input) {
    if (input !== null && typeof input === 'object' && input.schema === 'qq.outbound/1') {
      if (typeof input.id !== 'string' || input.id === '') input.id = 'om_' + randomBytes(12).toString('hex');
      if (!Array.isArray(input.receipts)) input.receipts = [];
      if (typeof input.status !== 'string' || input.status === '') input.status = 'created';
      return input;
    }
    return createOutboundMessage(input);
  }

  function conversationOf(env) {
    const to = (env.to !== null && typeof env.to === 'object') ? env.to : {};
    if (typeof to.conversation === 'string' && to.conversation !== '') return to.conversation;
    const type = to.messageType === 'group' ? 'group' : 'private';
    return type + '-' + String(to.targetId === undefined || to.targetId === null ? '' : to.targetId);
  }

  function translate(envelopeOrInput) {
    const env = ensureEnvelope(envelopeOrInput);
    const cfg = cfgOf();
    const ctx = { config: cfg, random, now: now() };
    if (typeof cfg.protocol === 'string' && cfg.protocol !== '') ctx.protocol = cfg.protocol;
    return compileOutbound(env, ctx);
  }

  /** 登记一条在途回执（等 send_result 或超时/退出）；unrefTimer 用于同步路径，避免空进程被定时器吊住。 */
  function registerReceipt(env, echo, kind, unrefTimer) {
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (outcome) => {
        if (done === true) return;
        done = true;
        if (timer !== null && timer !== undefined) {
          try { clearTimeoutFn(timer); } catch { /* 计时器已失效 */ }
          timer = null;
        }
        pending.delete(echo);
        const receipt = {
          at: now(),
          stage: 'send_result',
          echo,
          // accepted（超时/适配器退出）没有真正的 send_result，不把回执记成成功
          ok: outcome.status === 'accepted' ? false : outcome.ok === true,
        };
        if (outcome.messageId !== undefined && outcome.messageId !== null && String(outcome.messageId) !== '') receipt.messageId = outcome.messageId;
        if (outcome.error !== undefined && outcome.error !== null && outcome.error !== '') receipt.error = String(outcome.error);
        env.receipts.push(receipt);
        resolve(outcome);
      };
      const entry = { echo, env, kind, at: now(), finish };
      pending.set(echo, entry);
      timer = setTimeoutFn(() => {
        if (done === true) return;
        counters.timeouts += 1;
        finish({ ok: true, status: 'accepted', stage: 'send_result', timeout: true, error: '回执超时（按已接受处理）' });
      }, receiptTimeoutMs);
      if (unrefTimer === true && timer !== null && timer !== undefined && typeof timer.unref === 'function') timer.unref();
    });
  }

  function recordWriteFail(env, echo, error) {
    env.receipts.push({ at: now(), stage: 'write', echo, ok: false, error });
  }

  function recordWriteOk(env, echo) {
    env.receipts.push({ at: now(), stage: 'write', echo, ok: true });
  }

  function writeFrame(frame, env) {
    if (needsAsyncWrite(frame) === true && writeToAdapterAsync !== null) {
      return writeToAdapterAsync(frame, positiveNumber(env.meta !== undefined && env.meta !== null ? env.meta.writeTimeoutMs : undefined, DEFAULT_WRITE_TIMEOUT_MS));
    }
    if (writeToAdapter === null) return Promise.resolve(false);
    try {
      return Promise.resolve(writeToAdapter(frame) === true);
    } catch (error) {
      return Promise.resolve(false);
    }
  }

  function writeFrameSync(frame) {
    if (writeToAdapter === null) return false;
    try { return writeToAdapter(frame) === true; } catch { return false; }
  }

  function actionTimeoutOf(env, fallback) {
    const meta = (env.meta !== null && typeof env.meta === 'object') ? env.meta : {};
    return positiveNumber(meta.actionTimeoutMs, fallback);
  }

  async function deliverActionPart(env, part) {
    const frame = part.frame;
    if (frame === null || typeof frame !== 'object' || frame.type !== 'action' || actionChannel === null) {
      return { kind: 'action', ok: false, status: 'failed', error: 'action 帧无法投递（缺少 callAdapterAction）' };
    }
    const timeoutMs = actionTimeoutOf(env, DEFAULT_ACTION_TIMEOUT_MS);
    let outcome;
    try {
      outcome = await actionChannel.call(frame.action, frame.params, timeoutMs);
    } catch (error) {
      outcome = { ok: false, error: safeError(error) };
    }
    const ok = outcome !== null && outcome !== undefined && outcome.ok === true;
    const messageId = ok ? extractMessageId(outcome.data) : undefined;
    const error = ok ? '' : safeError(outcome !== null && outcome !== undefined ? outcome.error : '', '动作失败');
    env.receipts.push({
      at: now(),
      stage: 'action_result',
      ...(typeof part.echo === 'string' && part.echo !== '' ? { echo: part.echo } : {}),
      ok,
      ...(messageId !== undefined ? { messageId } : {}),
      ...(ok ? {} : { error }),
    });
    return {
      kind: 'action',
      action: frame.action,
      ok,
      status: ok ? 'delivered' : 'failed',
      ...(messageId !== undefined ? { messageId } : {}),
      ...(ok ? {} : { error }),
      ...(outcome !== null && outcome !== undefined && outcome.data !== undefined && outcome.data !== null ? { data: outcome.data } : {}),
    };
  }

  /** 私聊纯文本先 action 后帧（auth-flow 旧语义）；成功返回结果，失败返回 null 让调用方退 send 帧。 */
  async function tryActionFirst(env, part, plan) {
    if (actionChannel === null) return null;
    const meta = (env.meta !== null && typeof env.meta === 'object') ? env.meta : {};
    if (meta.actionFirst !== true) return null;
    if (plan.parts.length !== 1) return null;
    const to = (env.to !== null && typeof env.to === 'object') ? env.to : {};
    if (to.messageType !== 'private') return null;
    const frame = part.frame;
    if (frame === null || typeof frame !== 'object' || frame.type !== 'send') return null;
    if (Array.isArray(frame.message) && frame.message.length > 0) return null;
    if (typeof frame.text !== 'string') return null;
    const timeoutMs = actionTimeoutOf(env, 8000);
    const targetId = String(to.targetId === undefined || to.targetId === null ? '' : to.targetId);
    const numericId = Number(targetId);
    const userId = Number.isFinite(numericId) ? numericId : targetId;
    let outcome;
    try {
      outcome = await actionChannel.sendPrivateMessage({ user_id: userId, message: frame.text }, timeoutMs);
    } catch (error) {
      log('私聊发送失败（改走 send 帧）：' + safeError(error));
      return null;
    }
    if (outcome !== null && outcome !== undefined && outcome.ok === true) {
      const messageId = extractMessageId(outcome.data);
      const echo = typeof part.echo === 'string' && part.echo !== '' ? part.echo : null;
      env.receipts.push({
        at: now(),
        stage: 'action_result',
        ...(echo !== null ? { echo } : {}),
        ok: true,
        ...(messageId !== undefined ? { messageId } : {}),
      });
      return {
        kind: part.kind,
        ok: true,
        status: 'delivered',
        ...(echo !== null ? { echo } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
      };
    }
    log('send_private_msg 不可用（' + safeError(outcome !== null && outcome !== undefined ? outcome.error : '', '未知原因') + '），改走 send 帧');
    return null;
  }

  async function deliverStreamOrSendPart(env, part, plan) {
    // actionFirst 只对纯文本发送生效
    if (part.kind !== 'action' && part.kind !== 'stream') {
      const first = await tryActionFirst(env, part, plan);
      if (first !== null) return first;
    }
    const base = part.frame !== null && typeof part.frame === 'object' ? part.frame : {};
    const echo = typeof part.echo === 'string' && part.echo !== '' ? part.echo : ('qqo-' + env.id + '-' + String(counters.parts));
    const frame = { ...base, echo };
    const accepted = await writeFrame(frame, env);
    counters.parts += 1;
    if (accepted !== true) {
      recordWriteFail(env, echo, '适配器未接受');
      const to = (env.to !== null && typeof env.to === 'object') ? env.to : {};
      log('消息发送失败（适配器未接受）：目标 ' + String(to.targetId ?? '') + '，echo=' + echo);
      return { kind: part.kind, ok: false, status: 'failed', echo, error: '适配器未接受' };
    }
    recordWriteOk(env, echo);
    const outcome = await registerReceipt(env, echo, part.kind, false);
    const result = {
      kind: part.kind,
      ok: outcome.ok === true,
      status: outcome.status,
      echo,
    };
    if (outcome.messageId !== undefined) result.messageId = outcome.messageId;
    if (outcome.status === 'failed') result.error = outcome.error !== undefined ? String(outcome.error) : '发送失败';
    else if (outcome.status === 'accepted') {
      if (outcome.timeout === true) result.timeout = true;
      else if (outcome.error !== undefined) result.note = String(outcome.error);
    }
    return result;
  }

  function summarize(env, plan, results) {
    let failed = null;
    let accepted = false;
    for (const item of results) {
      if (item.ok !== true) { if (failed === null) failed = item; }
      else if (item.status === 'accepted') accepted = true;
    }
    let status;
    if (failed !== null) status = 'failed';
    else if (accepted === true) status = 'accepted';
    else status = 'delivered';
    env.status = status;
    if (plan !== null && plan.degraded !== undefined) env.degraded = plan.degraded;
    if (status === 'delivered') counters.delivered += 1;
    else if (status === 'accepted') counters.accepted += 1;
    else counters.failed += 1;
    const result = {
      ok: status !== 'failed',
      envelopeId: env.id,
      status,
      results,
      degradations: plan !== null && Array.isArray(plan.degradations) ? plan.degradations : [],
    };
    if (plan !== null && plan.degraded !== undefined) result.degraded = plan.degraded;
    if (plan !== null && Array.isArray(plan.notes) && plan.notes.length > 0) result.notes = plan.notes;
    if (failed !== null) result.error = failed.error !== undefined ? String(failed.error) : '发送失败';
    return result;
  }

  function droppedResult(env, plan, notes) {
    env.status = 'dropped';
    counters.dropped += 1;
    return {
      ok: false,
      envelopeId: env.id,
      status: 'dropped',
      results: [],
      degradations: plan !== null && Array.isArray(plan.degradations) ? plan.degradations : [],
      error: 'empty or invalid message',
      ...(Array.isArray(notes) && notes.length > 0 ? { notes } : {}),
    };
  }

  async function runDelivery(env, plan) {
    if (plan.status === 'dropped') return droppedResult(env, plan, plan.notes);
    env.status = 'compiled';
    const results = [];
    let startAt = null;
    for (let index = 0; index < plan.parts.length; index += 1) {
      const part = plan.parts[index];
      if (startAt === null) {
        startAt = now();
      } else if (typeof part.scheduledDelayMs === 'number' && Number.isFinite(part.scheduledDelayMs) && part.scheduledDelayMs > 0) {
        const elapsed = Math.max(0, now() - startAt);
        const wait = part.scheduledDelayMs - elapsed;
        if (wait > 0) await sleep(wait);
      }
      let partResult;
      try {
        partResult = part.kind === 'action'
          ? await deliverActionPart(env, part)
          : await deliverStreamOrSendPart(env, part, plan);
      } catch (error) {
        partResult = { kind: part.kind, ok: false, status: 'failed', error: safeError(error) };
      }
      results.push(partResult);
    }
    return summarize(env, plan, results);
  }

  /**
   * 投递一条出站消息（同 conversation 串行）。
   * @param {any} envelopeOrInput OutboundEnvelope 或 createOutboundMessage 输入
   * @returns {Promise<{ok: boolean, envelopeId: string, status: string, results: any[], degradations: any[], error?: string, degraded?: string, notes?: string[]}>}
   */
  function deliver(envelopeOrInput) {
    const env = ensureEnvelope(envelopeOrInput);
    const conversation = conversationOf(env);
    const previous = queues.get(conversation);
    const task = () => {
      let plan;
      try {
        plan = translate(env);
      } catch (error) {
        const message = safeError(error);
        env.status = 'failed';
        counters.failed += 1;
        return Promise.resolve({ ok: false, envelopeId: env.id, status: 'failed', results: [], degradations: [], error: message });
      }
      return runDelivery(env, plan).catch((error) => {
        const message = safeError(error);
        env.status = 'failed';
        counters.failed += 1;
        return { ok: false, envelopeId: env.id, status: 'failed', results: [], degradations: plan.degradations, error: message };
      });
    };
    const run = previous === undefined ? task() : previous.then(task, task);
    const tail = run.then(() => undefined, () => undefined);
    queues.set(conversation, tail);
    tail.then(() => { if (queues.get(conversation) === tail) queues.delete(conversation); });
    return run;
  }

  /**
   * 同步投递（仅用于必须同步知道「写被接受没有」的调用点，例如授权卡：同步闸门里发卡）。
   * 不等待 send_result（回执仍走 pending/echo 表，后续由 handleFrame 结算）；绕过同会话异步队列。
   * action 帧需要等待动作结果，不能走这里（返回 failed）。
   */
  function deliverSync(envelopeOrInput) {
    const env = ensureEnvelope(envelopeOrInput);
    let plan;
    try {
      plan = translate(env);
    } catch (error) {
      env.status = 'failed';
      counters.failed += 1;
      return { ok: false, envelopeId: env.id, status: 'failed', results: [], degradations: [], error: safeError(error) };
    }
    if (plan.status === 'dropped') return droppedResult(env, plan, plan.notes);
    env.status = 'compiled';
    const results = [];
    for (let index = 0; index < plan.parts.length; index += 1) {
      const part = plan.parts[index];
      if (part.kind === 'action') {
        results.push({ kind: 'action', ok: false, status: 'failed', error: 'action 帧需要异步 deliver' });
        continue;
      }
      const base = part.frame !== null && typeof part.frame === 'object' ? part.frame : {};
      const echo = typeof part.echo === 'string' && part.echo !== '' ? part.echo : ('qqo-' + env.id + '-' + String(index));
      const frame = { ...base, echo };
      const accepted = writeFrameSync(frame);
      counters.parts += 1;
      if (accepted !== true) {
        recordWriteFail(env, echo, '适配器未接受');
        const to = (env.to !== null && typeof env.to === 'object') ? env.to : {};
        log('消息发送失败（适配器未接受）：目标 ' + String(to.targetId ?? '') + '，echo=' + echo);
        results.push({ kind: part.kind, ok: false, status: 'failed', echo, error: '适配器未接受' });
        continue;
      }
      recordWriteOk(env, echo);
      // 同步只看「已进缓冲」；send_result 由 handleFrame 回收，超时/退出由 adapterDown 标 accepted。
      registerReceipt(env, echo, part.kind, true).then((outcome) => {
        if (env.status === 'accepted' && outcome.status === 'failed') env.status = 'failed';
      });
      results.push({ kind: part.kind, ok: true, status: 'accepted', echo });
    }
    let failed = null;
    for (const item of results) if (item.ok !== true && failed === null) failed = item;
    const status = failed !== null ? 'failed' : 'accepted';
    env.status = status;
    if (plan.degraded !== undefined) env.degraded = plan.degraded;
    if (status === 'accepted') counters.accepted += 1;
    else counters.failed += 1;
    const result = {
      ok: failed === null,
      envelopeId: env.id,
      status,
      results,
      degradations: plan.degradations,
      ...(plan.degraded !== undefined ? { degraded: plan.degraded } : {}),
      ...(failed !== null ? { error: failed.error !== undefined ? String(failed.error) : '发送失败' } : {}),
    };
    return result;
  }

  /**
   * 处理适配器入站帧：目前只认 send_result（按 echo 回收 pending）。
   * @param {any} frame
   * @returns {boolean} true = 命中了在途回执
   */
  function handleFrame(frame) {
    if (frame === null || frame === undefined || typeof frame !== 'object' || frame.type !== 'send_result') return false;
    const rawEcho = frame.echo;
    if (rawEcho === undefined || rawEcho === null || rawEcho === '') return false;
    let entry = pending.get(rawEcho);
    if (entry === undefined) entry = pending.get(String(rawEcho));
    if (entry === undefined) return false;
    if (frame.ok === true) {
      entry.finish({ ok: true, status: 'delivered', stage: 'send_result', ...(frame.message_id !== undefined && frame.message_id !== null ? { messageId: frame.message_id } : {}) });
    } else {
      entry.finish({ ok: false, status: 'failed', stage: 'send_result', error: frame.error !== undefined && frame.error !== null && String(frame.error) !== '' ? String(frame.error) : '发送失败' });
    }
    return true;
  }

  /** 适配器退出：在途回执全部按 accepted 结算（不假装 delivered）。 */
  function adapterDown(reason) {
    const text = typeof reason === 'string' && reason !== '' ? reason : '适配器已退出';
    let count = 0;
    for (const entry of [...pending.values()]) {
      entry.finish({ ok: true, status: 'accepted', stage: 'send_result', error: '适配器退出（' + text + '）' });
      count += 1;
    }
    return count;
  }

  function pendingReceipts() {
    const out = [];
    for (const entry of pending.values()) {
      out.push({ echo: entry.echo, kind: entry.kind, envelopeId: entry.env.id, at: entry.at });
    }
    return out;
  }

  function stats() {
    return {
      delivered: counters.delivered,
      accepted: counters.accepted,
      failed: counters.failed,
      dropped: counters.dropped,
      timeouts: counters.timeouts,
      parts: counters.parts,
      pending: pending.size,
      queues: queues.size,
    };
  }

  return Object.freeze({
    deliver,
    deliverSync,
    translate,
    handleFrame,
    handleSendResult: handleFrame,
    adapterDown,
    pendingReceipts,
    stats,
  });
}
