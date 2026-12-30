/**
 * 内部消息编解码（入站侧）：段/parts 的统一渲染、图片占位符标注、字面占位符转义与摘要。
 *
 * 生产唯一实现（P0-2 建立，R3 完成生产接线）：
 *   - gateway/turn-runtime.js 的图片占位符标注用 labelImagePlaceholders；
 *   - tools/runtime.js 的 summarizeHistoryMessage 转发本模块；
 *   - session/proactive.js 的 summarizeSegments 转发本模块（normalizeMessages 摘要）；
 *   - message/segments.mjs 的 segmentsToText 转发本模块 renderParts(model)，供适配器与既有调用方。
 *
 * 与出站 `lib/message/outbound/placeholders.js` 共用标签词汇但语义相反：
 *   - 这里（入站）是「给模型看的标注」：段/parts → 文本，图片占位符 [图片] / [图片<name>]；
 *   - 出站是「发送指令」：文本里的 [图片&表情包] 等占位符 → 适配器段数组。
 * 两个模块禁止互相 import（避免误替换）。
 *
 * renderParts 的 style 口径（内联保序、不插空格）：
 *   - model   ：入站给模型看（对齐 segments.mjs segmentsToText：at 带尾空格、file 带名字、reply 跳过）
 *   - digest  ：主动发言摘要/去重摘要（无尾空格、file 只留 [文件]、forward 用 [转发]）
 *   - history ：qq_history 历史消息（reply 显式记 [回复]，其余同 model 标签）
 *   - quote   ：被引用消息正文（保留行内图片占位，reply 跳过，不丢图位）
 */

/** @typedef {{ type: string, text?: string, data?: any, placeholderLabel?: string }} MessagePart */
/** @typedef {'model'|'digest'|'history'|'quote'} RenderStyle */

/** 各 style 的标签表。 */
const STYLE_TABLES = Object.freeze({
  model: Object.freeze({
    atAll: '@全体成员 ',
    at: (qq) => '@' + qq + ' ',
    image: '[图片]',
    face: '[表情]',
    record: '[语音]',
    video: '[视频]',
    file: (name) => '[文件:' + name + ']',
    forward: '[合并转发]',
    card: '[卡片消息]',
    poke: '[戳一戳]',
    reply: '',
  }),
  digest: Object.freeze({
    atAll: '@全体成员',
    at: (qq) => '@' + qq,
    image: '[图片]',
    face: '[表情]',
    record: '[语音]',
    video: '[视频]',
    file: () => '[文件]',
    forward: '[转发]',
    card: '[卡片消息]',
    poke: '[戳一戳]',
    reply: '',
  }),
  history: Object.freeze({
    atAll: '@全体成员 ',
    at: (qq) => '@' + qq + ' ',
    image: '[图片]',
    face: '[表情]',
    record: '[语音]',
    video: '[视频]',
    file: (name) => '[文件:' + name + ']',
    forward: '[合并转发]',
    card: '[卡片消息]',
    poke: '[戳一戳]',
    reply: '[回复]',
  }),
  quote: Object.freeze({
    atAll: '@全体成员 ',
    at: (qq) => '@' + qq + ' ',
    image: '[图片]',
    face: '[表情]',
    record: '[语音]',
    video: '[视频]',
    file: (name) => '[文件:' + name + ']',
    forward: '[合并转发]',
    card: '[卡片消息]',
    poke: '[戳一戳]',
    reply: '',
  }),
});

/** 入站占位符词表（与 segments.mjs 的 LABELS 对齐；字面占位符转义只认这些）。 */
const INBOUND_LABELS = new Set([
  '图片', '表情', '表情包', '语音', '视频', '文件', '合并转发', '卡片消息', '戳一戳', '回复',
]);

/**
 * 按 style 渲染有序 parts/段数组：内联保序、不插空格。
 * 同时接受 ContentBlock 形状（`{type:'text', text}`）与统一段形状（`{type, data}`）。
 *
 * @param {Array<MessagePart>|null|undefined} parts
 * @param {{ style?: RenderStyle }} [options]
 * @returns {string}
 */
export function renderParts(parts, options) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const style = opts.style === undefined ? 'model' : opts.style;
  const table = STYLE_TABLES[style];
  if (table === undefined) throw new RangeError('renderParts: 未知 style ' + JSON.stringify(style));
  if (!Array.isArray(parts)) return '';
  let out = '';
  for (const part of parts) {
    if (part === null || typeof part !== 'object') continue;
    const type = String(part.type ?? '').toLowerCase();
    const data = (part.data !== null && typeof part.data === 'object') ? part.data : {};
    // 统一段形状用 data.text；ContentBlock 形状（{type:'text', text}）用顶层 text。
    const partText = typeof part.text === 'string' ? part.text : '';
    const fallbackText = typeof data.text === 'string' ? data.text : '';
    switch (type) {
      case 'text': out += (data.text === undefined || data.text === null) ? partText : String(data.text); break;
      case 'at': {
        const qq = String(data.qq ?? '');
        if (qq === '') break;
        // 与 segments.mjs 对齐：仅 'all' 视为全体成员（'全体成员' 走 at() 渲染结果相同）。
        out += (qq === 'all') ? table.atAll : table.at(qq);
        break;
      }
      case 'image': out += table.image; break;
      case 'file': {
        const name = String(data.name ?? data.file ?? '');
        out += table.file(name);
        break;
      }
      case 'reply': out += table.reply; break;
      case 'face':
      case 'mface': out += table.face; break;
      case 'record': out += table.record; break;
      case 'video': out += table.video; break;
      case 'forward': out += table.forward; break;
      case 'json':
      case 'xml': out += table.card; break;
      case 'poke': out += table.poke; break;
      default: if (fallbackText !== '') out += fallbackText; break;
    }
  }
  return out;
}

/** 在 source 的 from 之后找第一个未被反斜杠转义的 marker（返回下标，找不到 -1）。 */
function findUnescaped(source, marker, from) {
  let cursor = from;
  for (;;) {
    const at = source.indexOf(marker, cursor);
    if (at < 0) return -1;
    let slashes = 0;
    for (let i = at - 1; i >= 0 && source.charAt(i) === '\\'; i -= 1) slashes += 1;
    if (slashes % 2 === 0) return at;
    cursor = at + marker.length;
  }
}

/**
 * 把正文里的 [图片] 按出现顺序标成 [图片<文件名>]。
 *
 * 残余限制（冻结适配器把段压成了字符串，无法区分用户字面 [图片] 与真实图片占位）：
 *   - 只消费前 min(图片数, 出现次数) 个占位符（按出现顺序对号入座）；
 *   - 超出图片数的剩余 [图片] 视为字面文本并转义为 \[图片]（调用无图片时原样返回）；
 *   - 图片多于占位符时，剩余文件名按旧行为追加在末尾，不丢信息；
 *   - 已被反斜杠转义的 \[图片] 不会被消费。
 *
 * @param {string} text
 * @param {string[]} names 图片文件名（空串表示下载失败，保留 [图片]）
 * @returns {string}
 */
export function labelImagePlaceholders(text, names) {
  const source = String(text === undefined || text === null ? '' : text);
  if (source === '' || !Array.isArray(names) || names.length === 0) return source;
  const marker = '[图片]';
  let out = '';
  let cursor = 0;
  let idx = 0;
  for (;;) {
    const at = findUnescaped(source, marker, cursor);
    if (at < 0) break;
    out += source.slice(cursor, at);
    if (idx < names.length) {
      const name = names[idx];
      idx += 1;
      out += (typeof name === 'string' && name !== '') ? '[图片<' + name + '>]' : marker;
    } else {
      // 图片数已用完：剩下的 [图片] 是用户字面文本，转义后不再被当成占位符。
      out += '\\[图片]';
    }
    cursor = at + marker.length;
  }
  out += source.slice(cursor);
  const rest = names.slice(idx).filter((n) => typeof n === 'string' && n !== '');
  if (rest.length > 0) out += '\n' + rest.map((n) => '[图片<' + n + '>]').join(' ');
  return out;
}

/** 判断括号里的内容是否像入站占位符标签。 */
function isPlaceholderLikeLabel(label) {
  const text = String(label ?? '').trim();
  if (text === '') return false;
  if (INBOUND_LABELS.has(text)) return true;
  if (/^图片<[^<>]*>$/.test(text)) return true;
  if (/^(图片|文件|表情|语音|视频):/.test(text)) return true;
  return false;
}

/**
 * 把字面形似占位符的文本转义为 `\[图片]`，避免抢占图片映射。
 * 只处理入站占位符词表内的标签；已是转义形式（奇数个反斜杠）时保持不动；
 * 不碰其它反斜杠与普通方括号文本（如 `[1/2]`）。
 *
 * @param {string} text
 * @returns {string}
 */
export function escapeLiteralPlaceholders(text) {
  const source = String(text === undefined || text === null ? '' : text);
  return source.replace(/(\\*)\[([^\[\]\n]{1,32})\]/g, (match, slashes, inner) => {
    if (slashes.length % 2 === 1) return match; // 已经转义
    if (!isPlaceholderLikeLabel(inner)) return match;
    return slashes + '\\[' + inner + ']';
  });
}

/**
 * 段数组摘要（主动发言/去重等）：内联保序、不插空格，默认截 300 字。
 * 对齐旧 `session/proactive.js summarizeSegments` 的用途，但不再用空格 join 拆散行内顺序。
 *
 * @param {Array<MessagePart>|null|undefined} segments
 * @param {{ maxChars?: number }} [options]
 * @returns {string}
 */
export function summarizeSegments(segments, options) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const raw = Number(opts.maxChars);
  const maxChars = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 300;
  const rendered = renderParts(segments, { style: 'digest' }).trim();
  return rendered.length > maxChars ? rendered.slice(0, maxChars) : rendered;
}

/**
 * qq_history 历史消息摘要：优先统一 message 段数组（history 风格，含 file/forward/未知段兜底），
 * 没有段数组时退回 raw_message。
 *
 * @param {any} message
 * @returns {string}
 */
export function summarizeHistoryMessage(message) {
  if (message === null || message === undefined || typeof message !== 'object') return '';
  if (Array.isArray(message.message)) return renderParts(message.message, { style: 'history' });
  if (typeof message.raw_message === 'string') return message.raw_message;
  return '';
}
