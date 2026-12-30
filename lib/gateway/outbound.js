/**
 * OutboundService 门面：把业务调用点收成「构造信封 → Outbox 投递」的统一出口。
 *
 * 位于 lib/gateway/，只做目标解析与信封组装（不直接碰适配器）；真正写帧、排队、延迟调度、
 * echo 回执都在 lib/message/outbound/outbox.js。业务模块通过本服务或注入的 outbox 发送，
 * 适配器仍只看到既有 send / stream / action 帧（冻结契约不变）。
 */

import { createOutboundMessage } from '../message/outbound/envelope.js';
import { capabilitiesFor } from '../message/outbound/capabilities.js';
import { targetOfFrame } from './target.js';

function envelopeTarget(target) {
  if (target === null || target === undefined || typeof target !== 'object') return { kind: 'private', id: '' };
  if (target.kind === 'group' || target.kind === 'private') {
    return { kind: target.kind, id: String(target.id === undefined || target.id === null ? '' : target.id) };
  }
  const kind = target.messageType === 'group' ? 'group' : 'private';
  const raw = target.targetId !== undefined && target.targetId !== null ? target.targetId : target.id;
  return { kind, id: String(raw === undefined || raw === null ? '' : raw) };
}

function sourceOf(opts, fallback) {
  const o = (opts !== null && typeof opts === 'object') ? opts : {};
  const meta = (o.meta !== null && typeof o.meta === 'object') ? o.meta : {};
  const candidate = (o.source !== null && typeof o.source === 'object') ? o.source
    : ((meta.source !== null && typeof meta.source === 'object') ? meta.source : null);
  if (candidate !== null && typeof candidate.kind === 'string' && candidate.kind !== '') return candidate;
  return { kind: fallback };
}

/**
 * @param {{ getConfig?: () => any, outbox: any }} deps
 */
export function createOutboundService(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const outbox = d.outbox;
  if (outbox === null || outbox === undefined) throw new TypeError('createOutboundService: 缺少 outbox');
  const getConfig = typeof d.getConfig === 'function' ? d.getConfig : () => ({});

  function cfgOf() {
    const cfg = getConfig();
    return (cfg !== null && typeof cfg === 'object') ? cfg : {};
  }

  function deliver(envelopeOrInput) {
    return outbox.deliver(envelopeOrInput);
  }

  function deliverSync(envelopeOrInput) {
    return typeof outbox.deliverSync === 'function'
      ? outbox.deliverSync(envelopeOrInput)
      : outbox.deliver(envelopeOrInput);
  }

  function translate(envelopeOrInput) {
    return outbox.translate(envelopeOrInput);
  }

  function capabilities(protocol) {
    const chosen = (typeof protocol === 'string' && protocol !== '') ? protocol : String(cfgOf().protocol ?? 'onebot11');
    return capabilitiesFor(chosen);
  }

  /**
   * 兼容旧 sendReply(frame, text, withQuote) 签名：目标取自入站帧（targetOfFrame），
   * 纯文本无占位符时翻译器走快路径，帧字段与旧实现逐字段一致。
   */
  function sendReply(frame, text, opts) {
    const target = targetOfFrame(frame);
    if (target === null) return Promise.resolve({ ok: false, status: 'dropped', results: [], degradations: [], error: 'missing target' });
    const optsObj = (opts !== null && typeof opts === 'object') ? opts : {};
    const quote = typeof opts === 'boolean' ? opts : (optsObj.quote === true);
    const rawId = (frame !== null && frame !== undefined) ? frame.message_id : undefined;
    const reply = quote === true && rawId !== null && rawId !== undefined ? { messageId: rawId, quote: true } : undefined;
    const extraMeta = (optsObj.meta !== null && optsObj.meta !== undefined && typeof optsObj.meta === 'object') ? optsObj.meta : {};
    const meta = {
      source: sourceOf(opts, 'reply'),
      ...extraMeta,
    };
    // qq-official 等 inlineOrder='none' 协议的行内媒体策略（P1-4）：默认原地标签降级；
    // reply.inlineSequence=true 时改发同信封有序多帧（meta.inlineOrder='sequence'）。
    const cfgReply = (cfgOf().reply !== null && typeof cfgOf().reply === 'object') ? cfgOf().reply : {};
    if (cfgReply.inlineSequence === true && meta.inlineOrder === undefined && meta.atomic === undefined) {
      meta.inlineOrder = 'sequence';
    }
    const placeholders = Array.isArray(optsObj.placeholders) ? optsObj.placeholders : null;
    const envelope = createOutboundMessage({
      to: target,
      text: String(text === undefined || text === null ? '' : text),
      ...(placeholders !== null && placeholders.length > 0 ? { placeholders } : {}),
      ...(reply !== undefined ? { reply } : {}),
      ...(optsObj.split !== null && optsObj.split !== undefined && typeof optsObj.split === 'object' ? { split: optsObj.split } : {}),
      meta,
    });
    return outbox.deliver(envelope);
  }

  /** 通用发送：target 为 MessageTarget（{kind,id}）或 {messageType,targetId}；text 或 content 块数组。 */
  function send(target, contentOrText, opts) {
    const o = (opts !== null && typeof opts === 'object') ? opts : {};
    /** @type {any} */
    const input = {
      to: envelopeTarget(target),
      ...(Array.isArray(contentOrText) ? { content: contentOrText } : { text: String(contentOrText === undefined || contentOrText === null ? '' : contentOrText) }),
      meta: { ...(o.meta !== null && typeof o.meta === 'object' ? o.meta : {}), source: sourceOf(opts, 'reply') },
    };
    if (o.reply !== undefined && o.reply !== null) input.reply = o.reply;
    if (Array.isArray(o.placeholders)) input.placeholders = o.placeholders;
    if (o.split !== null && typeof o.split === 'object') input.split = o.split;
    if (o.from !== null && typeof o.from === 'object') input.from = o.from;
    if (o.thread !== null && typeof o.thread === 'object') input.thread = o.thread;
    const to = (target !== null && typeof target === 'object' && typeof target.channelId === 'string') ? { ...input.to, channelId: target.channelId } : input.to;
    input.to = to;
    return outbox.deliver(createOutboundMessage(input));
  }

  /** 显式 action 上传文件（upload_group_file / upload_private_file）。 */
  function upload(target, filePath, name, opts) {
    const o = (opts !== null && typeof opts === 'object') ? opts : {};
    const data = { path: String(filePath === undefined || filePath === null ? '' : filePath), delivery: 'action' };
    if (typeof name === 'string' && name !== '') data.name = name;
    const envelope = createOutboundMessage({
      to: envelopeTarget(target),
      content: [{ type: 'file', data }],
      meta: {
        source: sourceOf(opts, 'flow'),
        actionTimeoutMs: Number.isFinite(Number(o.timeoutMs)) && Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 120000,
      },
    });
    return outbox.deliver(envelope);
  }

  /** 授权提示私聊文本：保留旧语义「先 action send_private_msg，失败退 send 帧」（由 outbox 的 actionFirst 实现）。 */
  function sendPrivateText(qq, text) {
    const envelope = createOutboundMessage({
      to: { kind: 'private', id: String(qq === undefined || qq === null ? '' : qq) },
      text: String(text === undefined || text === null ? '' : text),
      meta: {
        source: { kind: 'auth' },
        actionFirst: true,
        actionTimeoutMs: 8000,
        markdown: false,
      },
    });
    return outbox.deliver(envelope);
  }

  /** 流式帧（streamBridge 的 send 回调）：只走 qq-official 私聊 + msg_id + 纯文本，能力条件由翻译器判断。 */
  async function stream(payload) {
    const p = (payload !== null && typeof payload === 'object') ? payload : {};
    const messageType = p.messageType === 'group' ? 'group' : 'private';
    const envelope = createOutboundMessage({
      to: { kind: messageType === 'group' ? 'group' : 'private', id: String(p.targetId === undefined || p.targetId === null ? '' : p.targetId) },
      text: String(p.text === undefined || p.text === null ? '' : p.text),
      reply: { messageId: p.msgId, quote: false },
      meta: {
        wantsStream: true,
        streamDone: p.done === true,
        markdown: false,
        source: { kind: 'reply' },
      },
    });
    // 能力条件/媒体/显式切分由翻译器判断：只有确实编译成单帧 stream 才投递，否则让流式桥失败回退 sendReply。
    const plan = outbox.translate(envelope);
    if (plan.status !== 'compiled' || plan.frames.length !== 1 || plan.frames[0].type !== 'stream') {
      return { ok: false, error: 'stream 不适用（需 qq-official 私聊 + msg_id + 纯文本无切分/媒体）' };
    }
    const result = await outbox.deliver(envelope);
    return { ok: result.ok === true, error: result.error === undefined ? undefined : String(result.error) };
  }

  return Object.freeze({
    deliver,
    deliverSync,
    translate,
    sendReply,
    send,
    upload,
    sendPrivateText,
    stream,
    capabilities,
    handleFrame: typeof outbox.handleFrame === 'function' ? outbox.handleFrame : () => false,
    adapterDown: typeof outbox.adapterDown === 'function' ? outbox.adapterDown : () => 0,
    pendingReceipts: typeof outbox.pendingReceipts === 'function' ? outbox.pendingReceipts : () => [],
    stats: typeof outbox.stats === 'function' ? outbox.stats : () => ({}),
    outbox,
  });
}
