/**
 * 出站翻译器：纯函数 compileOutbound(envelope, ctx) -> Plan。
 *
 * 输入 OutboundEnvelope（见 ./envelope.js），输出适配器**现有**的 send / stream / action 帧
 * （lib/transport/bridge/CONTRACT.md §3，适配器冻结零改动）。核心语义（REPORT.md §4 / §3.3）：
 *
 *   1. 行内占位符：text + placeholders -> 按出现顺序的原位块（文本/媒体交错）；
 *   2. 显式切消息：行末/文末 [切]（别名 [换条]）把回复切成多条独立消息（见 split-placeholder-spec.md）：
 *        每条消息独立编译为 send 帧，消息内仍保序保留文本/媒体/占位符；消息间延迟元数据由
 *        scheduledDelayMs 携带（复用 reply.bubbleGapMinMs/MaxMs，每间隔独立随机、累积）；
 *        引用只放首条消息；显式切分时不套用自动 splitBubbles；stream 关闭；空段丢弃；
 *        转义 \\[切] 输出字面 [切]；行中 [切] 按字面保留；
 *   3. 纯文本快路径：无占位符、无特殊内容、无显式切分时输出与旧 sendReply 逐字段一致的帧
 *      （单帧 {type,message_type,target_id,text,...markdown/reply_to}，**不新增 message 字段**）；
 *   4. 段数组保序：onebot11/onebot12/milky/acid-uds/satori 把 [text,image,text] 放进**同一个** send 帧的
 *      message 数组（绝不拆成「文本一条 + 单独图片一条」）；satori 由冻结适配器把段数组拼成单条 XML；
 *   5. qq-official（冻结适配器固定 texts->files->images，无法单帧交错）：
 *        - 单媒体且无前后文本 -> 单帧 message:[image]；
 *        - 默认（meta.atomic !== false）-> 原地标签降级为一条纯文本消息（保留原标签顺序），标 degraded='text_label'；
 *        - 可选（meta.atomic === false 或 meta.inlineOrder==='sequence'）-> 同一信封有序多帧（text→image→text），
 *          标 degraded='inline_sequence'，绝不静默重排；
 *   6. 失败/协议不支持 -> 原地降级为 alt 文本并记 degradations，绝不抛错；
 *   7. chunkProtected 按块序列切条（媒体原子、占位符不被切开），reply_to 只放首帧；
 *   8. 流式：仅 qq-official 私聊 + wantsStream + 有 msg_id + 纯文本（无占位符/媒体/@/引用/显式切分）；
 *   9. markdown：仅 caps.markdown（qq-official）且 config.reply.officialMarkdown !== false 时加
 *      markdown + markdown_fallback_text；卡片（card 块）仅 caps.keyboard && caps.markdown 时带 keyboard。
 *
 * scheduledDelayMs 口径：从首条消息发出算起的**累积**延迟毫秒数（对齐旧 sendReply 的
 * `at += bubbleGapMs(); setTimeout(..., at)`），只挂在每条延迟消息的首帧；首条与同消息后续分片不带。
 */

import { capabilitiesFor } from './capabilities.js';
import { parseInline, chunkProtected, flattenBlocks } from './placeholders.js';
import { chunkMarkdown } from '../chunk.js';
import { splitBubbles } from '../bubbles.js';
import { ADAPTER_ACTIONS } from '../../gateway/adapter-client.js';

const MEDIA_TYPES = new Set(['image', 'sticker', 'file', 'record', 'video']);
const REPLY_KINDS = new Set(['quote', 'reply']);

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (value === null || typeof value !== 'object') return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) out[key] = cloneValue(child);
  return out;
}

/** 与 gateway/turn-text.js idValue 同口径：纯数字安全整数转 number，其余保持字符串。 */
function idValue(value) {
  if (value === null || value === undefined) return undefined;
  const text = String(value);
  if (/^-?\d+$/.test(text) === true) {
    const num = Number(text);
    if (Number.isSafeInteger(num) === true) return num;
  }
  return text;
}

function normalizeType(type) {
  const text = String(type === undefined || type === null ? '' : type).toLowerCase();
  if (text === 'mface') return 'face';
  return text;
}

function resolveCtx(ctx, envelope) {
  const c = (ctx !== null && typeof ctx === 'object') ? ctx : {};
  const envMeta = (envelope !== null && typeof envelope === 'object' && envelope.meta !== null && typeof envelope.meta === 'object')
    ? envelope.meta : {};
  const protocol = (typeof c.protocol === 'string' && c.protocol !== '')
    ? c.protocol
    : ((c.capabilities !== null && typeof c.capabilities === 'object' && typeof c.capabilities.protocol === 'string' && c.capabilities.protocol !== '')
      ? c.capabilities.protocol
      : (typeof envMeta.protocol === 'string' && envMeta.protocol !== '' ? envMeta.protocol : 'onebot11'));
  const caps = (c.capabilities !== null && typeof c.capabilities === 'object') ? c.capabilities : capabilitiesFor(protocol);
  const cfg = (c.config !== null && typeof c.config === 'object') ? c.config : {};
  const reply = (cfg.reply !== null && typeof cfg.reply === 'object') ? cfg.reply : {};
  const maxRaw = Number(reply.maxChars);
  const maxChars = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 1200;
  const minGapRaw = Math.max(0, Number(reply.bubbleGapMinMs) || 0);
  const maxGapRaw = Math.max(0, Number(reply.bubbleGapMaxMs) || 0);
  const random = typeof c.random === 'function' ? c.random : Math.random;
  return {
    protocol,
    caps,
    maxChars,
    bubbleSplit: reply.bubbleSplit !== false,
    bubbleGap: [Math.min(minGapRaw, maxGapRaw), Math.max(minGapRaw, maxGapRaw)],
    officialMarkdown: reply.officialMarkdown !== false,
    random,
  };
}

function targetOfEnvelope(envelope) {
  const to = (envelope.to !== null && typeof envelope.to === 'object') ? envelope.to : {};
  const messageType = (to.messageType === 'group' || to.kind === 'group') ? 'group' : 'private';
  const rawId = to.targetId !== undefined && to.targetId !== null ? to.targetId : to.id;
  const targetId = (rawId === undefined || rawId === null) ? '' : String(rawId);
  const channelId = (typeof to.channelId === 'string') ? to.channelId : '';
  return { messageType, targetId, channelId };
}

function metaOf(envelope) {
  const meta = (envelope.meta !== null && typeof envelope.meta === 'object') ? envelope.meta : {};
  return {
    atomic: meta.atomic !== false,
    inlineOrder: typeof meta.inlineOrder === 'string' ? meta.inlineOrder : '',
    wantsStream: meta.wantsStream === true,
    streamDone: meta.streamDone !== false,
    markdown: meta.markdown !== false,
    typing: meta.typing === true,
    protocol: typeof meta.protocol === 'string' ? meta.protocol : '',
  };
}

function normalizeEnvelopeBlocks(envelope) {
  if (Array.isArray(envelope.content) && envelope.content.length > 0) {
    const blocks = [];
    for (const raw of envelope.content) {
      if (raw === null || typeof raw !== 'object') continue;
      const copy = cloneValue(raw);
      copy.type = normalizeType(copy.type);
      if (copy.type === '') continue;
      if (copy.type === 'text' && typeof copy.text !== 'string') {
        copy.text = (copy.data !== null && typeof copy.data === 'object' && typeof copy.data.text === 'string') ? copy.data.text : '';
      }
      blocks.push(copy);
    }
    return { blocks, boundCount: 0, unresolved: [], degradations: [], source: 'content', lineBreaks: 0 };
  }
  if (typeof envelope.text === 'string') {
    if (envelope.text === '') return { blocks: [], boundCount: 0, unresolved: [], degradations: [], source: 'text', lineBreaks: 0 };
    const parsed = parseInline(envelope.text, envelope.placeholders);
    const blocks = parsed.blocks.map((block) => {
      const copy = cloneValue(block);
      copy.type = normalizeType(copy.type);
      return copy;
    });
    return {
      blocks,
      boundCount: parsed.bound.length,
      unresolved: parsed.unresolved,
      degradations: parsed.degradations,
      source: 'text',
      lineBreaks: parsed.lineBreaks === undefined ? 0 : parsed.lineBreaks,
    };
  }
  return { blocks: [], boundCount: 0, unresolved: [], degradations: [], source: 'none', lineBreaks: 0 };
}

function normalizeDegradation(item, protocol) {
  if (item === null || typeof item !== 'object') return item;
  return { ...(protocol !== undefined && protocol !== '' && item.protocol === undefined ? { protocol } : {}), ...item };
}

function textOfBlock(block) {
  if (block === null || typeof block !== 'object') return '';
  if (typeof block.text === 'string') return block.text;
  if (block.data !== null && typeof block.data === 'object' && typeof block.data.text === 'string') return block.data.text;
  return '';
}

function extractQuotes(blocks) {
  const kept = [];
  let quoteId = null;
  let quoteCount = 0;
  for (const block of blocks) {
    if (REPLY_KINDS.has(block.type) === true) {
      const data = (block.data !== null && typeof block.data === 'object') ? block.data : {};
      const rawId = data.messageId !== undefined ? data.messageId : (data.id !== undefined ? data.id : data.message_id);
      if (quoteId === null && rawId !== undefined && rawId !== null && String(rawId) !== '') {
        quoteId = rawId;
        quoteCount += 1;
      }
      continue;
    }
    kept.push(block);
  }
  return { blocks: kept, quoteId, quoteCount };
}

/** 按行末切分标记块（type='split'）把有序块切成多段消息块。 */
function partitionBlocks(blocks) {
  const parts = [];
  let current = [];
  let hasSplit = false;
  for (const block of blocks) {
    if (block.type === 'split') {
      hasSplit = true;
      parts.push(current);
      current = [];
      continue;
    }
    current.push(block);
  }
  parts.push(current);
  return { hasSplit, parts };
}

function isNonEmptySegment(blocks) {
  for (const block of blocks) {
    if (block.type === 'text') {
      if (textOfBlock(block).trim() !== '') return true;
    } else {
      return true;
    }
  }
  return false;
}

function computeReplyTo(caps, rawId) {
  const quote = (caps.quote !== null && typeof caps.quote === 'object') ? caps.quote : {};
  if (quote.mode === 'none' || quote.mode === undefined) return { value: undefined, reason: 'protocol has no reply support' };
  const base = idValue(rawId);
  if (base === undefined) return { value: undefined, reason: 'empty reply id' };
  if (quote.idType === 'int') {
    const num = Number(base);
    if (!Number.isFinite(num) || Number.isInteger(num) !== true) return { value: undefined, reason: 'reply id is not an integer' };
    return { value: num, reason: '' };
  }
  if (quote.idType === 'string') return { value: String(base), reason: '' };
  return { value: base, reason: '' };
}

function markdownFields(enabled, text) {
  return enabled === true ? { markdown: text, markdown_fallback_text: text } : {};
}

function applyExtraFields(frame, options) {
  if (options.caps.channelId === true && options.target.channelId !== '') frame.channel_id = options.target.channelId;
  if (options.first === true && options.caps.typing === true && options.meta.typing === true) frame.typing = true;
}

function nextBubbleGap(cfg, envelope) {
  let lo = cfg.bubbleGap[0];
  let hi = cfg.bubbleGap[1];
  const split = (envelope.split !== null && typeof envelope.split === 'object') ? envelope.split : null;
  if (split !== null && Array.isArray(split.bubbleGapMs) && split.bubbleGapMs.length === 2) {
    const a = Math.max(0, Number(split.bubbleGapMs[0]) || 0);
    const b = Math.max(0, Number(split.bubbleGapMs[1]) || 0);
    lo = Math.min(a, b);
    hi = Math.max(a, b);
  }
  if (hi <= lo) return lo;
  const r = Number(cfg.random());
  const ratio = Number.isFinite(r) ? Math.min(0.999999999, Math.max(0, r)) : 0;
  return lo + Math.floor(ratio * (hi - lo + 1));
}

function assignEchoes(parts, envelopeId) {
  if (envelopeId === '') return;
  for (let i = 0; i < parts.length; i += 1) {
    if (typeof parts[i].echo !== 'string' || parts[i].echo === '') parts[i].echo = 'qqo-' + envelopeId + '-' + i;
  }
}

function finalize(envelopeId, status, parts, degradations, notes, degraded) {
  assignEchoes(parts, envelopeId);
  const plan = {
    envelopeId,
    status,
    parts,
    frames: parts.map((part) => part.frame),
    degradations,
    notes,
  };
  if (degraded !== undefined) plan.degraded = degraded;
  return plan;
}

function placeholderKindsOf(blocks) {
  const kinds = [];
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue;
    if (!MEDIA_TYPES.has(block.type)) continue;
    if (kinds.includes(block.type) !== true) kinds.push(block.type);
  }
  return kinds;
}

function mediaLabelOf(block) {
  if (typeof block.placeholderLabel === 'string' && block.placeholderLabel !== '') return block.placeholderLabel;
  const data = (block.data !== null && typeof block.data === 'object') ? block.data : {};
  if (block.type === 'image') return '[图片]';
  if (block.type === 'sticker') return '[表情包]';
  if (block.type === 'file') {
    const name = typeof data.name === 'string' && data.name !== '' ? data.name : '';
    return name === '' ? '[文件]' : '[文件:' + name + ']';
  }
  if (block.type === 'record') return '[语音]';
  if (block.type === 'video') return '[视频]';
  return '[占位符]';
}

function isEmptyTextBlock(block) {
  return block.type === 'text' && textOfBlock(block).trim() === '';
}

/**
 * 编译出站信封。
 *
 * @param {any} envelope createOutboundMessage 产出的 OutboundEnvelope（或同形对象）
 * @param {{
 *   protocol?: string,
 *   capabilities?: any,
 *   config?: { protocol?: string, reply?: { maxChars?: number, bubbleSplit?: boolean, bubbleGapMinMs?: number, bubbleGapMaxMs?: number, officialMarkdown?: boolean } },
 *   now?: number,
 *   random?: () => number
 * }} [ctx]
 * @returns {{
 *   envelopeId: string,
 *   status: 'compiled'|'dropped',
 *   degraded?: string,
 *   parts: Array<{ frame: any, echo?: string, kind: 'text'|'rich'|'stream'|'action', scheduledDelayMs?: number, replyApplied?: boolean, placeholderKinds?: string[] }>,
 *   frames: any[],
 *   degradations: any[],
 *   notes: string[]
 * }}
 */
export function compileOutbound(envelope, ctx) {
  if (envelope === null || envelope === undefined || typeof envelope !== 'object') {
    return finalize('', 'dropped', [], [], ['invalid envelope']);
  }
  const envelopeId = typeof envelope.id === 'string' ? envelope.id : '';
  const info = resolveCtx(ctx, envelope);
  const { caps, protocol, maxChars, bubbleSplit, officialMarkdown } = info;
  const meta = metaOf(envelope);
  const target = targetOfEnvelope(envelope);
  if (target.targetId === '') {
    return finalize(envelopeId, 'dropped', [], [], ['missing target']);
  }
  const markdownEnabled = caps.markdown === true && officialMarkdown !== false && meta.markdown !== false;
  // 富内容切条上限：配置 maxChars 与协议硬上限（qq-official 1800）取小；纯文本快路径只用配置（与旧 sendReply 一致，适配器自己再按硬上限分块）。
  const limit = (typeof caps.maxTextChars === 'number' && caps.maxTextChars > 0)
    ? Math.min(maxChars, Math.floor(caps.maxTextChars))
    : maxChars;
  const degradations = [];
  const notes = [];
  const normalized = normalizeEnvelopeBlocks(envelope);
  for (const item of normalized.degradations) degradations.push(normalizeDegradation(item, protocol));
  const source = normalized.source;
  const boundCount = normalized.boundCount;
  const lineBreaks = Number.isFinite(Number(normalized.lineBreaks)) ? Number(normalized.lineBreaks) : 0;
  let blocks = normalized.blocks;
  // 去掉空文本块（相邻文本的合并在 parseInline/flattenBlocks 内完成；split 标记块保留）
  blocks = blocks.filter((block) => !(block.type === 'text' && textOfBlock(block) === ''));

  const quoteInfo = extractQuotes(blocks);
  blocks = quoteInfo.blocks;

  const replyInput = (envelope.reply !== null && typeof envelope.reply === 'object') ? envelope.reply : null;
  let replyWants = false;
  let replyRawId = null;
  if (quoteInfo.quoteId !== null) {
    replyWants = true;
    replyRawId = quoteInfo.quoteId;
  } else if (replyInput !== null && replyInput.messageId !== undefined && replyInput.messageId !== null && String(replyInput.messageId) !== '') {
    replyRawId = replyInput.messageId;
    replyWants = replyInput.quote === true;
  }
  let replyTo;
  if (replyWants === true && replyRawId !== null && String(replyRawId) !== '' && target.messageType === 'group') {
    const computed = computeReplyTo(caps, replyRawId);
    replyTo = computed.value;
    if (computed.value === undefined && computed.reason !== '') {
      degradations.push({ ...(protocol !== '' ? { protocol } : {}), from: 'quote', to: 'dropped', reason: computed.reason });
    }
  }

  if (blocks.length === 0) {
    return finalize(envelopeId, 'dropped', [], degradations, notes.concat(['empty message']));
  }

  const partition = partitionBlocks(blocks);
  const hasSplit = partition.hasSplit;
  const units = hasSplit === true ? partition.parts.filter((segment) => isNonEmptySegment(segment)) : [blocks];
  if (units.length === 0) {
    return finalize(envelopeId, 'dropped', [], degradations, notes.concat(['empty message']));
  }
  const splitEnabled = (envelope.split !== undefined && envelope.split !== null && envelope.split.bubbles === false) ? false : bubbleSplit === true;
  const extraDegradations = (unitDeg, list) => {
    for (const item of list) unitDeg.push(normalizeDegradation(item, protocol));
  };

  /**
   * 编译单个「消息段」（一条独立逻辑消息：普通消息，或 [切] 切出来的其中一条）。
   * @returns {{ status: 'compiled'|'dropped', parts: any[], degradations: any[], notes: string[], degraded?: string }}
   */
  function compileUnit(unitInput, opts) {
    const unitDeg = [];
    const unitNotes = [];
    let unitBlocks = unitInput;
    const replyValue = opts.replyTo;

    // ---- 卡片：支持 markdown+keyboard 的协议走原生卡片帧；其它协议降级纯文本 ----
    const cardIndex = unitBlocks.findIndex((block) => block.type === 'card');
    if (cardIndex >= 0) {
      const cardBlock = unitBlocks[cardIndex];
      const cardData = (cardBlock.data !== null && typeof cardBlock.data === 'object') ? cardBlock.data : {};
      const md = typeof cardData.markdown === 'string' ? cardData.markdown : '';
      const plainRaw = typeof cardData.plainText === 'string' && cardData.plainText !== ''
        ? cardData.plainText : (typeof cardData.fallbackText === 'string' && cardData.fallbackText !== '' ? cardData.fallbackText : md);
      const keyboard = (cardData.keyboard !== null && typeof cardData.keyboard === 'object' && !Array.isArray(cardData.keyboard))
        ? cardData.keyboard : null;
      const others = unitBlocks.filter((block, index) => index !== cardIndex && !isEmptyTextBlock(block));
      if (caps.keyboard === true && caps.markdown === true && others.length === 0) {
        const partFrame = {
          type: 'send',
          message_type: target.messageType,
          target_id: target.targetId,
          text: plainRaw,
        };
        if (md !== '') partFrame.markdown = md;
        if (md !== '' && keyboard === null && caps.markdownFallback === true) partFrame.markdown_fallback_text = plainRaw !== '' ? plainRaw : md;
        if (keyboard !== null) partFrame.keyboard = keyboard;
        if (replyValue !== undefined) partFrame.reply_to = replyValue;
        applyExtraFields(partFrame, { caps, target, meta, first: true });
        const part = { frame: partFrame, kind: 'rich', replyApplied: replyValue !== undefined };
        return { status: 'compiled', parts: [part], degradations: unitDeg, notes: unitNotes };
      }
      unitDeg.push({ ...(protocol !== '' ? { protocol } : {}), from: 'card', to: 'text', reason: 'protocol does not support markdown/keyboard cards' });
      const textValue = plainRaw !== '' ? plainRaw : md;
      unitBlocks = unitBlocks.map((block, index) => (index === cardIndex ? { type: 'text', text: textValue } : block));
      unitBlocks = unitBlocks.filter((block) => !(block.type === 'text' && textOfBlock(block) === ''));
      if (unitBlocks.length === 0) {
        return { status: 'dropped', parts: [], degradations: unitDeg, notes: unitNotes.concat(['empty message']) };
      }
    }

    // ---- 流式：仅私聊 + msg_id + 纯文本（无占位符/媒体/@/引用/显式切分） ----
    if (opts.allowStream === true && meta.wantsStream === true && caps.stream !== null && typeof caps.stream === 'object'
      && caps.stream.private === true && target.messageType === 'private'
      && quoteInfo.quoteId === null && boundCount === 0
      && unitBlocks.every((block) => block.type === 'text')) {
      const streamId = replyRawId !== null && String(replyRawId) !== '' ? replyRawId : null;
      const streamText = unitBlocks.map((block) => textOfBlock(block)).join('');
      if (streamId !== null && streamText !== '') {
        const frame = {
          type: 'stream',
          message_type: 'private',
          target_id: target.targetId,
          msg_id: String(streamId),
          text: streamText,
          done: meta.streamDone !== false,
        };
        return {
          status: 'compiled',
          parts: [{ frame, kind: 'stream', replyApplied: false }],
          degradations: unitDeg,
          notes: unitNotes,
        };
      }
    }

    // ---- 纯文本快路径（与旧 sendReply 帧逐字段一致） ----
    const nonTextBlocks = unitBlocks.filter((block) => block.type !== 'text');
    if (nonTextBlocks.length === 0) {
      const text = unitBlocks.map((block) => textOfBlock(block)).join('');
      if (text === '') return { status: 'dropped', parts: [], degradations: unitDeg, notes: unitNotes.concat(['empty message']) };
      const parts = [];
      const allowBubbles = opts.allowBubbles === true && splitEnabled === true;
      const segments = allowBubbles === true ? splitBubbles(text, { maxPartChars: 80, maxParts: 3 }) : [text];
      const bubbleSegments = (Array.isArray(segments) && segments.length > 1) ? segments : [text];
      let cumulativeDelay = 0;
      for (let segIndex = 0; segIndex < bubbleSegments.length; segIndex += 1) {
        const segment = bubbleSegments[segIndex];
        let delay;
        if (segIndex > 0) {
          cumulativeDelay += nextBubbleGap(info, envelope);
          delay = cumulativeDelay;
        }
        const chunks = chunkMarkdown(segment, maxChars);
        for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
          const chunk = chunks[chunkIndex];
          const first = parts.length === 0;
          const md = markdownFields(markdownEnabled, chunk);
          const frame = {
            type: 'send',
            message_type: target.messageType,
            target_id: target.targetId,
            text: chunk,
            ...md,
            ...(first && replyValue !== undefined ? { reply_to: replyValue } : {}),
          };
          applyExtraFields(frame, { caps, target, meta, first });
          const part = /** @type {any} */ ({
            frame,
            kind: 'text',
            ...(first ? { replyApplied: replyValue !== undefined, placeholderKinds: [] } : {}),
          });
          if (segIndex > 0 && chunkIndex === 0) part.scheduledDelayMs = delay;
          parts.push(part);
        }
      }
      if (parts.length === 0) return { status: 'dropped', parts: [], degradations: unitDeg, notes: unitNotes.concat(['empty message']) };
      return { status: 'compiled', parts, degradations: unitDeg, notes: unitNotes };
    }

    // 显式 action 投递（文件上传）：仅单个带 delivery:'action' 的 file 块且协议支持 upload_*
    if (unitBlocks.length === 1 && unitBlocks[0].type === 'file' && caps.file !== null && typeof caps.file === 'object'
      && caps.file.uploadAction === true && unitBlocks[0].data !== null && typeof unitBlocks[0].data === 'object'
      && unitBlocks[0].data.delivery === 'action') {
      const data = unitBlocks[0].data;
      const rawFile = typeof data.file === 'string' ? data.file : (typeof data.url === 'string' ? data.url : (typeof data.path === 'string' ? data.path : ''));
      if (rawFile !== '') {
        const fallbackName = rawFile.split('/').pop();
        const name = typeof data.name === 'string' && data.name !== '' ? data.name : fallbackName;
        const action = target.messageType === 'group' ? ADAPTER_ACTIONS.uploadGroupFile : ADAPTER_ACTIONS.uploadPrivateFile;
        const params = target.messageType === 'group'
          ? { group_id: target.targetId, file: rawFile, name }
          : { user_id: target.targetId, file: rawFile, name };
        const frame = { type: 'action', action, params };
        const part = { frame, kind: 'action', replyApplied: false };
        return { status: 'compiled', parts: [part], degradations: unitDeg, notes: unitNotes };
      }
    }

    // ---- qq-official 等 inlineOrder='none' 协议的行内媒体处理 ----
    if (caps.inlineOrder === 'none') {
      const hasMedia = unitBlocks.some((block) => MEDIA_TYPES.has(block.type));
      if (hasMedia === true) {
        const mediaTypes = unitBlocks.filter((block) => MEDIA_TYPES.has(block.type)).map((block) => block.type);
        const textLike = unitBlocks.filter((block) => !MEDIA_TYPES.has(block.type) && !isEmptyTextBlock(block));
        const allImage = mediaTypes.every((type) => type === 'image' || type === 'sticker');
        const allFile = mediaTypes.every((type) => type === 'file' || type === 'record' || type === 'video');

        if (textLike.length === 0 && (allImage === true || allFile === true)) {
          // 纯媒体、且同类（qq-official 的 files 与 images 各自保序，但两者间会重排）→ 单帧 message 数组
          const flat = flattenBlocks(unitBlocks, caps);
          extraDegradations(unitDeg, flat.degradations);
          const mediaSegments = flat.segments.filter((segment) => segment.type !== 'text');
          if (mediaSegments.length > 0) {
            const frame = { type: 'send', message_type: target.messageType, target_id: target.targetId };
            if (source === 'text' && flat.text !== '') frame.text = flat.text;
            frame.message = mediaSegments;
            if (replyValue !== undefined) frame.reply_to = replyValue;
            applyExtraFields(frame, { caps, target, meta, first: true });
            const part = { frame, kind: 'rich', replyApplied: replyValue !== undefined, placeholderKinds: placeholderKindsOf(unitBlocks) };
            return { status: 'compiled', parts: [part], degradations: unitDeg, notes: unitNotes };
          }
        }

        const sequenceMode = meta.atomic === false || meta.inlineOrder === 'sequence';
        if (sequenceMode === true) {
          const parts = [];
          let textRun = [];
          const emitText = (text) => {
            if (text === '') return;
            const chunks = chunkMarkdown(text, limit);
            for (const chunk of chunks) {
              const first = parts.length === 0;
              const md = markdownFields(markdownEnabled, chunk);
              const frame = {
                type: 'send',
                message_type: target.messageType,
                target_id: target.targetId,
                text: chunk,
                ...md,
                ...(first && replyValue !== undefined ? { reply_to: replyValue } : {}),
              };
              applyExtraFields(frame, { caps, target, meta, first });
              const part = { frame, kind: 'text', ...(first ? { replyApplied: replyValue !== undefined, placeholderKinds: [] } : {}) };
              parts.push(part);
            }
          };
          const flushRun = () => {
            if (textRun.length === 0) return;
            const flat = flattenBlocks(textRun, caps);
            extraDegradations(unitDeg, flat.degradations);
            textRun = [];
            emitText(flat.text);
          };
          for (const block of unitBlocks) {
            if (MEDIA_TYPES.has(block.type) === true) {
              flushRun();
              const flat = flattenBlocks([block], caps);
              extraDegradations(unitDeg, flat.degradations);
              const mediaSegments = flat.segments.filter((segment) => segment.type !== 'text');
              if (mediaSegments.length === 0) {
                emitText(flat.text !== '' ? flat.text : mediaLabelOf(block));
                continue;
              }
              const first = parts.length === 0;
              const frame = { type: 'send', message_type: target.messageType, target_id: target.targetId };
              frame.message = mediaSegments;
              if (first && replyValue !== undefined) frame.reply_to = replyValue;
              applyExtraFields(frame, { caps, target, meta, first });
              const part = { frame, kind: 'rich', ...(first ? { replyApplied: replyValue !== undefined, placeholderKinds: placeholderKindsOf([block]) } : {}) };
              parts.push(part);
            } else {
              textRun.push(block);
            }
          }
          flushRun();
          if (parts.length === 0) return { status: 'dropped', parts: [], degradations: unitDeg, notes: unitNotes.concat(['empty message']) };
          unitDeg.push({
            ...(protocol !== '' ? { protocol } : {}),
            from: 'inline_image',
            to: 'sequence',
            reason: 'qq-official sendMessage separates text/files/images; emitted ordered multi-frame sequence',
          });
          unitNotes.push('inline_order_sequence');
          return { status: 'compiled', parts, degradations: unitDeg, notes: unitNotes, degraded: 'inline_sequence' };
        }

        // 默认原子降级：原地标签文本，单条纯文本消息，顺序完全保留
        const transformed = unitBlocks.map((block) => {
          if (MEDIA_TYPES.has(block.type) === true) return { type: 'text', text: mediaLabelOf(block) };
          return block;
        });
        const flat = flattenBlocks(transformed, caps);
        extraDegradations(unitDeg, flat.degradations);
        unitDeg.push({
          ...(protocol !== '' ? { protocol } : {}),
          from: 'inline_image',
          to: 'text_label',
          reason: 'qq-official sendMessage separates text/files/images',
        });
        const text = flat.text;
        if (text === '') return { status: 'dropped', parts: [], degradations: unitDeg, notes: unitNotes.concat(['empty message']) };
        const parts = [];
        const chunks = chunkMarkdown(text, limit);
        for (const chunk of chunks) {
          const first = parts.length === 0;
          const md = markdownFields(markdownEnabled, chunk);
          const frame = {
            type: 'send',
            message_type: target.messageType,
            target_id: target.targetId,
            text: chunk,
            ...md,
            ...(first && replyValue !== undefined ? { reply_to: replyValue } : {}),
          };
          applyExtraFields(frame, { caps, target, meta, first });
          const part = { frame, kind: 'text', ...(first ? { replyApplied: replyValue !== undefined, placeholderKinds: [] } : {}) };
          parts.push(part);
        }
        return { status: 'compiled', parts, degradations: unitDeg, notes: unitNotes, degraded: 'text_label' };
      }
    }

    // ---- 富内容路径：块序列展开 → 能力降级 → 保序切块 ----
    const chunks = chunkProtected(unitBlocks, limit);
    const parts = [];
    for (const chunk of chunks) {
      const flat = flattenBlocks(chunk, caps);
      extraDegradations(unitDeg, flat.degradations);
      const segments = flat.segments;
      if (segments.length === 0) continue;
      const first = parts.length === 0;
      const onlyText = segments.length === 1 && segments[0].type === 'text';
      let frame;
      if (onlyText === true) {
        const text = segments[0].data.text;
        const md = markdownFields(markdownEnabled, text);
        frame = {
          type: 'send',
          message_type: target.messageType,
          target_id: target.targetId,
          text,
          ...md,
          ...(first && replyValue !== undefined ? { reply_to: replyValue } : {}),
        };
      } else {
        frame = { type: 'send', message_type: target.messageType, target_id: target.targetId };
        if (source === 'text' && typeof envelope.text === 'string') frame.text = flat.text;
        frame.message = segments;
        if (first && replyValue !== undefined) frame.reply_to = replyValue;
      }
      applyExtraFields(frame, { caps, target, meta, first });
      const part = {
        frame,
        kind: onlyText === true ? 'text' : 'rich',
        placeholderKinds: placeholderKindsOf(chunk),
        ...(first ? { replyApplied: replyValue !== undefined } : {}),
      };
      parts.push(part);
    }
    if (parts.length === 0) return { status: 'dropped', parts: [], degradations: unitDeg, notes: unitNotes.concat(['empty message']) };
    return { status: 'compiled', parts, degradations: unitDeg, notes: unitNotes };
  }

  // ---- 无显式切分：与旧行为一致（纯文本快路径 / 气泡自动拆分 / 流式） ----
  if (hasSplit !== true) {
    const result = compileUnit(blocks, {
      allowStream: true,
      allowBubbles: source === 'text' && boundCount === 0 && lineBreaks === 0,
      replyTo,
    });
    for (const item of result.degradations) degradations.push(item);
    for (const note of result.notes) notes.push(note);
    if (result.status === 'dropped' || result.parts.length === 0) {
      return finalize(envelopeId, 'dropped', [], degradations, notes);
    }
    return finalize(envelopeId, 'compiled', result.parts, degradations, notes, result.degraded);
  }

  // ---- 显式 [切]：每条消息独立编译，消息间按 bubbleGapMs 累积延迟，引用只放首条 ----
  const parts = [];
  let degraded;
  let cumulativeDelay = 0;
  let emittedMessages = 0;
  for (let i = 0; i < units.length; i += 1) {
    const result = compileUnit(units[i], {
      allowStream: false,
      allowBubbles: false,
      replyTo: emittedMessages === 0 ? replyTo : undefined,
    });
    for (const item of result.degradations) degradations.push(item);
    for (const note of result.notes) notes.push(note);
    if (result.degraded !== undefined && degraded === undefined) degraded = result.degraded;
    if (result.parts.length === 0) continue;
    if (emittedMessages > 0) {
      cumulativeDelay += nextBubbleGap(info, envelope);
      result.parts[0].scheduledDelayMs = cumulativeDelay;
    }
    for (const part of result.parts) parts.push(part);
    emittedMessages += 1;
  }
  if (parts.length === 0) {
    return finalize(envelopeId, 'dropped', [], degradations, notes.concat(['empty message']));
  }
  degradations.push({
    ...(protocol !== '' ? { protocol } : {}),
    from: 'split_placeholder',
    to: 'messages',
    count: emittedMessages,
    reason: 'explicit line-end [切] split into ' + emittedMessages + ' messages; auto bubble split disabled',
  });
  notes.push('explicit_split:' + emittedMessages);
  return finalize(envelopeId, 'compiled', parts, degradations, notes, degraded);
}
