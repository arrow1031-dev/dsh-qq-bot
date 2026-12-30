/**
 * 出站信封（OutboundEnvelope）：内部消息的统一值对象。
 *
 * 纯新增模块（P0-2），不接线、不改变现有行为。程序化构造（工具直发/审批卡/产物/主动回合）
 * 用 `content` 块数组作源真值；模型/模板文本用 `text` + `placeholders` 行内占位符。
 * 二者同时给出时以 content 为准（翻译器负责）。
 */

import { randomUUID } from 'node:crypto';

/** @typedef {{ kind: 'group'|'private', id: string }} MessageTarget */
/** @typedef {{
 *   type: string,
 *   text?: string,
 *   data?: any,
 *   sticker?: boolean,
 *   placeholderLabel?: string
 * }} ContentBlock */
/** @typedef {{
 *   id: string, label: string, kind: string, data?: any, segments?: ContentBlock[],
 *   alt?: string, order: number, sticker?: boolean, aliases?: string[], token?: string
 * }} PlaceholderEntry */

/** kind -> 默认标签（addPlaceholder 未给 label 时用）。 */
const DEFAULT_LABELS = Object.freeze({
  image: '图片',
  sticker: '表情包',
  file: '文件',
  record: '语音',
  video: '视频',
  face: '表情',
  at: '@',
  quote: '引用',
  reply: '引用',
  card: '卡片',
});

const SOURCE_KINDS = new Set(['reply', 'tool', 'proactive', 'approval', 'auth', 'flow', 'admin']);

/**
 * @param {any} entry
 * @returns {string}
 */
function defaultLabelOf(entry) {
  const kind = String(entry.kind ?? '').toLowerCase();
  if (typeof entry.label === 'string' && entry.label !== '') return entry.label;
  if (kind === 'file') {
    const name = entry.data !== null && typeof entry.data === 'object' && typeof entry.data.name === 'string'
      ? entry.data.name : '';
    return name === '' ? '文件' : '文件:' + name;
  }
  if (kind === 'at') {
    const qq = entry.data !== null && typeof entry.data === 'object' && entry.data.qq !== undefined && entry.data.qq !== null
      ? String(entry.data.qq) : '';
    return qq === '' ? '@' : '@' + qq;
  }
  return DEFAULT_LABELS[kind] ?? '占位符';
}

function normalizeTarget(to) {
  const raw = (to !== null && typeof to === 'object') ? to : {};
  const kind = raw.kind === 'group' || raw.kind === 'private' ? raw.kind : null;
  const messageType = raw.messageType === 'group' || raw.messageType === 'private'
    ? raw.messageType
    : (kind === 'group' ? 'group' : 'private');
  const rawId = raw.targetId !== undefined && raw.targetId !== null ? raw.targetId : raw.id;
  const targetId = (rawId === undefined || rawId === null) ? '' : String(rawId);
  const conversation = (typeof raw.conversation === 'string' && raw.conversation !== '')
    ? raw.conversation : (targetId === '' ? '' : messageType + '-' + targetId);
  /** @type {{ conversation: string, messageType: 'group'|'private', targetId: string, channelId?: string }} */
  const out = { conversation, messageType, targetId };
  if (typeof raw.channelId === 'string' && raw.channelId !== '') out.channelId = raw.channelId;
  return out;
}

function normalizeReply(reply) {
  if (reply === null || reply === undefined) return undefined;
  if (typeof reply === 'number' || typeof reply === 'string') {
    return { messageId: reply, quote: true };
  }
  if (typeof reply !== 'object') return undefined;
  const rawId = reply.messageId !== undefined && reply.messageId !== null
    ? reply.messageId : (reply.id !== undefined ? reply.id : reply.message_id);
  if (rawId === undefined || rawId === null || String(rawId) === '') return undefined;
  return { messageId: rawId, quote: reply.quote !== false };
}

function normalizePlaceholders(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue;
    const entry = { ...item };
    const kind = String(entry.kind ?? '').toLowerCase();
    if (entry.label === undefined || entry.label === null || entry.label === '') entry.label = defaultLabelOf(entry);
    entry.kind = kind;
    entry.order = out.length;
    if (typeof entry.id !== 'string' || entry.id === '') entry.id = 'ph_' + String(out.length + 1);
    out.push(entry);
  }
  return out;
}

/**
 * 创建一条出站信封（OutboundEnvelope）。
 *
 * @param {any} [input]
 * @returns {any} OutboundEnvelope
 */
export function createOutboundMessage(input) {
  const raw = (input !== null && typeof input === 'object') ? input : {};
  const now = Number.isFinite(Number(raw.now)) ? Number(raw.now) : Date.now();
  const to = normalizeTarget(raw.to !== undefined ? raw.to : raw.target);
  const fromInput = (raw.from !== null && typeof raw.from === 'object') ? raw.from : {};
  const from = {
    kind: typeof fromInput.kind === 'string' && fromInput.kind !== '' ? fromInput.kind : 'bot',
    id: fromInput.id === undefined || fromInput.id === null ? '' : String(fromInput.id),
    ...(typeof fromInput.name === 'string' && fromInput.name !== '' ? { name: fromInput.name } : {}),
  };
  const content = Array.isArray(raw.content) ? raw.content.map((b) => (b !== null && typeof b === 'object' ? { ...b } : b)).filter((b) => b !== null && typeof b === 'object') : null;
  const text = typeof raw.text === 'string' ? raw.text : null;
  const placeholders = normalizePlaceholders(raw.placeholders);
  const reply = normalizeReply(raw.reply);
  const threadInput = (raw.thread !== null && typeof raw.thread === 'object') ? raw.thread : {};
  const thread = {
    turnId: typeof threadInput.turnId === 'string' ? threadInput.turnId : '',
    sessionId: typeof threadInput.sessionId === 'string' ? threadInput.sessionId : '',
    conversationKey: typeof threadInput.conversationKey === 'string' && threadInput.conversationKey !== ''
      ? threadInput.conversationKey : to.conversation,
    seq: Number.isFinite(Number(threadInput.seq)) ? Number(threadInput.seq) : 0,
    ...(typeof threadInput.parentId === 'string' && threadInput.parentId !== '' ? { parentId: threadInput.parentId } : {}),
  };
  const metaInput = (raw.meta !== null && typeof raw.meta === 'object') ? raw.meta : {};
  const sourceInput = (metaInput.source !== null && typeof metaInput.source === 'object') ? metaInput.source : {};
  const sourceKind = typeof sourceInput.kind === 'string' && SOURCE_KINDS.has(sourceInput.kind) ? sourceInput.kind : 'reply';
  const source = { kind: sourceKind, ...(typeof sourceInput.toolName === 'string' && sourceInput.toolName !== '' ? { toolName: sourceInput.toolName } : {}) };
  const meta = {
    ...metaInput,
    atomic: metaInput.atomic !== false,
    wantsStream: metaInput.wantsStream === true,
    markdown: metaInput.markdown !== false,
    keyboard: metaInput.keyboard !== undefined && metaInput.keyboard !== null && typeof metaInput.keyboard === 'object' ? metaInput.keyboard : null,
    typing: metaInput.typing === true,
    source,
    createdAt: Number.isFinite(Number(metaInput.createdAt)) ? Number(metaInput.createdAt) : now,
  };
  if (meta.protocol !== undefined && typeof meta.protocol !== 'string') delete meta.protocol;
  const splitInput = (raw.split !== null && typeof raw.split === 'object') ? raw.split : null;
  const split = splitInput === null ? undefined : {
    ...(typeof splitInput.bubbles === 'boolean' ? { bubbles: splitInput.bubbles } : {}),
    ...(Number.isFinite(Number(splitInput.maxChars)) && Number(splitInput.maxChars) > 0 ? { maxChars: Math.floor(Number(splitInput.maxChars)) } : {}),
    ...(Array.isArray(splitInput.bubbleGapMs) && splitInput.bubbleGapMs.length === 2 ? { bubbleGapMs: [Number(splitInput.bubbleGapMs[0]) || 0, Number(splitInput.bubbleGapMs[1]) || 0] } : {}),
  };
  const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : 'om_' + randomUUID();
  return {
    schema: 'qq.outbound/1',
    id,
    from,
    to,
    content,
    text,
    placeholders,
    ...(reply !== undefined ? { reply } : {}),
    thread,
    meta,
    ...(split !== undefined && Object.keys(split).length > 0 ? { split } : {}),
    status: 'created',
    receipts: [],
  };
}

/**
 * 向信封追加一个占位条目（分配 id/order），返回规范行内 token `[/label/]`。
 * 占位条目与 text 里的 `[/label/]` / `[/label#n/]` 绑定（#n 为 1-based 下标）。
 *
 * @param {any} envelope
 * @param {any} entry
 * @returns {string}
 */
export function addPlaceholder(envelope, entry) {
  if (envelope === null || typeof envelope !== 'object') throw new TypeError('addPlaceholder: envelope 必须是对象');
  if (!Array.isArray(envelope.placeholders)) envelope.placeholders = [];
  const source = (entry !== null && typeof entry === 'object') ? entry : {};
  const normalized = { ...source };
  normalized.kind = String(normalized.kind ?? '').toLowerCase();
  const order = envelope.placeholders.length;
  normalized.order = order;
  if (typeof normalized.id !== 'string' || normalized.id === '') normalized.id = 'ph_' + String(order + 1);
  normalized.label = defaultLabelOf(normalized);
  envelope.placeholders.push(normalized);
  return '[/' + normalized.label + '/]';
}

/**
 * 把一组 content 块插入信封的 content（atIndex 默认末尾）。返回 content 数组。
 *
 * @param {any} envelope
 * @param {ContentBlock[]} blocks
 * @param {number} [atIndex]
 * @returns {ContentBlock[]}
 */
export function addPlaceholderBlocks(envelope, blocks, atIndex) {
  if (envelope === null || typeof envelope !== 'object') throw new TypeError('addPlaceholderBlocks: envelope 必须是对象');
  const list = Array.isArray(blocks) ? blocks.filter((b) => b !== null && typeof b === 'object').map((b) => ({ ...b })) : [];
  if (!Array.isArray(envelope.content)) envelope.content = [];
  const at = Number.isInteger(atIndex) && atIndex >= 0 && atIndex <= envelope.content.length ? atIndex : envelope.content.length;
  envelope.content.splice(at, 0, ...list);
  return envelope.content;
}

export { DEFAULT_LABELS };
