/**
 * 出站行内占位符：解析、绑定、转义、段展开、保序切块与能力降级（纯函数，无 IO）。
 *
 * 语法（参照 HTML 标签命名；见 REPORT.md §4 / translator.md §2.2）：
 *   [/img/]             图片/表情包占位符（同回合多张时用 [/img/]、[/img#2/] 等区分）
 *   [/br/]              HTML 风格 br：断开成多条 QQ 消息/气泡（任意位置生效；旧 [切] 仍兼容行末写法）
 *   [/<label>#<n>/]     显式绑定第 n 个占位条目（1-based，优先于 FIFO）
 *   [/img/] 兼容旧写法：[图片] [表情] [语音] [文件:报告.pdf]
 *   [/<a>&<b>/]         复合别名（同槽位媒体）：[/图片&表情包/] 或 [图片&表情包]
 *   [/@123456/] [@123456]  at 简写；[/引用:12345/] [引用:id] 引用；[/卡片:审批卡/] 卡片
 *   \[/img/]           反斜杠转义：按字面文本输出，不绑定
 *
 * 核心不变量：
 *   - 旧 [label] 只有 placeholders 表非空时才绑定（不误伤普通聊天 [1/2]）；
 *   - 新 [/img/] 等媒体占位符若没绑定（被闸门拦截/对应图不存在），直接丢弃 token，绝不原样输出到 QQ；
 *   - 左→右单遍、不回溯；括号不跨行；同一词条只消费一次；
 *   - 绑定失败/数据缺失/协议不支持 → 原位降级为 alt 文本（默认标签原文）并记 degradations，绝不抛错；
 *   - 文本与媒体按出现顺序交错；相邻 text 合并、空文本丢弃；媒体块原子、占位符不被切开。
 */

import { chunkMarkdown } from '../chunk.js';

/** @typedef {{ type: string, text?: string, data?: any, sticker?: boolean, placeholderLabel?: string }} ContentBlock */
/** @typedef {{ id: string, label: string, kind: string, data?: any, segments?: ContentBlock[], alt?: string, order: number, sticker?: boolean }} PlaceholderEntry */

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

/** 别名 -> 可命中的条目 kind 集合（'&' 复合取交集）。 */
const ALIAS_KINDS = Object.freeze({
  '图片': ['image', 'sticker'],
  '图': ['image', 'sticker'],
  '图像': ['image', 'sticker'],
  'image': ['image', 'sticker'],
  'img': ['image', 'sticker'],
  '表情包': ['image', 'sticker'],
  'sticker': ['image', 'sticker'],
  '表情': ['face', 'image', 'sticker'],
  'face': ['face', 'image', 'sticker'],
  '文件': ['file'],
  '附件': ['file'],
  'file': ['file'],
  '语音': ['record'],
  'record': ['record'],
  '视频': ['video'],
  'video': ['video'],
  '提及': ['at'],
  'at': ['at'],
  '引用': ['quote', 'reply'],
  '回复': ['quote', 'reply'],
  '回复某条': ['quote', 'reply'],
  'reply': ['quote', 'reply'],
  'quote': ['quote', 'reply'],
  '卡片': ['card'],
  '审批卡': ['card'],
  '授权卡': ['card'],
  'card': ['card'],
});

const TOKEN_RE = /\\?(?:\[\/([^\[\]\n]{1,32})\/\]|\[([^\[\]\n]{1,32})\])/g;
const MEDIA_KINDS = new Set(['image', 'sticker', 'file', 'record', 'video', 'face']);
/** 从 TOKEN_RE 的 match 里拆出是否新 [/x/] 形态、内部文本、原样 token。 */
function tokenPartsOf(match) {
  const slash = match[1] !== undefined;
  const inner = slash ? match[1] : match[2];
  return { slash, inner, raw: slash ? ('[/' + inner + '/]') : ('[' + inner + ']') };
}

/**
 * 文本里是否出现「行内媒体占位符」形状的 token（未转义、非 [切] 切分标签、
 * 标签能映射到图片/表情包/文件/语音/视频/表情等媒体类）。用于流式回复自动关闭 stream：
 * 流式只能单条替换纯文本，遇到可能的媒体占位符就退回普通发送（由翻译器按能力还原）。
 *
 * 只看语法，不看是否有绑定条目（保守判定：宁可回退普通发送，也不要让流式吞掉占位符）。
 * @param {string} text
 * @returns {boolean}
 */
export function containsInlineMediaPlaceholder(text) {
  const source = (typeof text === 'string') ? text : (text === undefined || text === null ? '' : String(text));
  if (source === '') return false;
  const regex = new RegExp(TOKEN_RE.source, 'g');
  let match = regex.exec(source);
  while (match !== null) {
    const rawMatch = match[0];
    const token = tokenPartsOf(match);
    if (rawMatch.charAt(0) !== '\\') {
      const trimmed = token.inner.trim();
      if (SPLIT_LABELS.includes(trimmed) !== true) {
        const noHash = /^(.*?)#\d+$/.exec(token.inner);
        const label = (noHash !== null ? noHash[1] : token.inner).trim();
        const spec = resolveLabelSpec(label);
        if (spec.placeholderLike === true && spec.kinds !== null && spec.kinds.some((kind) => MEDIA_KINDS.has(kind))) {
          return true;
        }
      }
    }
    match = regex.exec(source);
  }
  return false;
}

/** 旧行末切消息占位符标签（规范名 [切]，别名 [换条]）；只在行末/文末绑定（兼容保留）。 */
export const SPLIT_LABELS = Object.freeze(['切', '换条']);
/** 新 HTML 风格分气泡占位符（[/br/]）；任意位置生效（同气泡普通换行直接写换行）。 */
export const SPLIT_SLASH_LABELS = Object.freeze(['br']);
/** 解析结果里的切分标记块类型（只供翻译器分区；不进适配器帧）。 */
export const SPLIT_BLOCK_TYPE = 'split';
// 切分占位符后只接受可选非换行空白 + 连续切分标记 + 换行/文本结束。
const SPLIT_TAIL_RE = /^[^\S\r\n]*(?:\[(?:切|换条)\][^\S\r\n]*)*(?:\r?\n|$)/;

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (value === null || typeof value !== 'object') return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) out[key] = cloneValue(child);
  return out;
}

function normalizeKind(kind) {
  const text = String(kind === undefined || kind === null ? '' : kind).toLowerCase();
  if (text === 'mface') return 'face';
  if (text === 'img') return 'image';
  return text;
}

function entryDefaultLabel(entry) {
  const kind = normalizeKind(entry.kind);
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
  if (kind === 'quote' || kind === 'reply') {
    const data = (entry.data !== null && typeof entry.data === 'object') ? entry.data : {};
    const id = data.messageId !== undefined ? data.messageId : (data.id !== undefined ? data.id : data.message_id);
    return id === undefined || id === null || String(id) === '' ? '引用' : '引用:' + String(id);
  }
  return DEFAULT_LABELS[kind] ?? '占位符';
}

function altOf(entry) {
  if (typeof entry.alt === 'string' && entry.alt !== '') return entry.alt;
  const label = (typeof entry.label === 'string' && entry.label !== '') ? entry.label : entryDefaultLabel(entry);
  return '[' + label + ']';
}

function normalizeAtQq(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  if (text === 'all' || text === '全体成员' || text === '全体' || text === '全体成员 ') return 'all';
  if (text === 'here' || text === '这里') return 'here';
  return text;
}

/** 图片块的数据源识别：url 优先，其次 base64 / file / path。 */
function imageSourceOfData(data) {
  if (data === null || typeof data !== 'object') return null;
  const pick = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '');
  const url = pick(data.url);
  if (url !== '') return { kind: 'url', value: url, mime: '' };
  const mime = typeof data.mime === 'string' ? data.mime : '';
  const b64 = pick(data.base64);
  if (b64 !== '') {
    if (b64 === 'base64://') return null;
    const value = b64.startsWith('base64://') ? b64 : 'base64://' + b64;
    return { kind: 'base64', value, mime };
  }
  const file = pick(data.file);
  if (file !== '') {
    if (/^https?:\/\//i.test(file)) return { kind: 'url', value: file, mime };
    if (file.startsWith('base64://')) return file === 'base64://' ? null : { kind: 'base64', value: file, mime };
    if (/^data:/i.test(file)) return { kind: 'dataUri', value: file, mime };
    return { kind: 'path', value: file, mime };
  }
  const path = pick(data.path);
  if (path !== '') return { kind: 'path', value: path, mime };
  return null;
}

function cloneBlocks(blocks) {
  const out = [];
  if (!Array.isArray(blocks)) return out;
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue;
    const copy = cloneValue(block);
    const type = normalizeKind(copy.type);
    if (type === '') continue;
    copy.type = type;
    if (type === 'text' && typeof copy.text !== 'string') {
      copy.text = (copy.data !== null && typeof copy.data === 'object' && typeof copy.data.text === 'string') ? copy.data.text : '';
    }
    out.push(copy);
  }
  return out;
}

/**
 * 展开单个占位条目（1..N 块，保序）。
 *
 * @param {PlaceholderEntry|any} entry
 * @param {any} [caps] ProtocolCapabilities（缺省 = 不做协议能力过滤，只做结构/数据校验）
 * @returns {{ blocks: ContentBlock[], degraded?: { from: string, to: string, reason: string, protocol?: string } }}
 */
export function expandEntry(entry, caps) {
  if (entry === null || entry === undefined || typeof entry !== 'object') {
    return { blocks: [], degraded: { from: 'placeholder', to: 'dropped', reason: 'invalid placeholder entry' } };
  }
  const cap = (caps !== null && typeof caps === 'object') ? caps : null;
  const protocol = cap !== null && typeof cap.protocol === 'string' ? cap.protocol : undefined;
  const kind = normalizeKind(entry.kind);
  const alt = altOf(entry);
  const degrade = (from, reason, to = 'text_label') => ({
    blocks: [{ type: 'text', text: alt }],
    degraded: { ...(protocol !== undefined ? { protocol } : {}), from: from || kind || 'placeholder', to, reason },
  });

  if (Array.isArray(entry.segments) && entry.segments.length > 0) {
    const segs = cloneBlocks(entry.segments);
    if (segs.length === 0) return degrade(kind || 'placeholder', 'placeholder segments are empty');
    return { blocks: segs };
  }

  const data = (entry.data !== null && typeof entry.data === 'object') ? cloneValue(entry.data) : {};
  switch (kind) {
    case 'image':
    case 'sticker': {
      const src = imageSourceOfData(data);
      if (src === null) return degrade(kind, 'image placeholder has no usable source');
      if (cap !== null) {
        const image = (cap.image !== null && typeof cap.image === 'object') ? cap.image : {};
        if (image[src.kind] !== true) return degrade(kind, 'protocol image capability lacks ' + src.kind);
      }
      const block = { type: kind, data };
      if (kind === 'sticker' || entry.sticker === true) block.sticker = true;
      return { blocks: [block] };
    }
    case 'file': {
      const src = imageSourceOfData(data);
      if (src === null) return degrade('file', 'file placeholder has no usable source');
      if (cap !== null) {
        const file = (cap.file !== null && typeof cap.file === 'object') ? cap.file : {};
        const actionDelivery = data.delivery === 'action' && file.uploadAction === true;
        if (file.sendSegment !== true && actionDelivery !== true) return degrade('file', 'protocol has no file send segment');
      }
      return { blocks: [{ type: 'file', data }] };
    }
    case 'record':
    case 'video': {
      const src = imageSourceOfData(data);
      if (src === null) return degrade(kind, kind + ' placeholder has no usable source');
      if (cap !== null) {
        const kinds = (cap.segmentKinds !== null && typeof cap.segmentKinds === 'object') ? cap.segmentKinds : {};
        if (kinds[kind] !== true) return degrade(kind, 'protocol has no ' + kind + ' segment');
      }
      return { blocks: [{ type: kind, data }] };
    }
    case 'face': {
      if (data.id === undefined && data.face_id !== undefined) data.id = data.face_id;
      const hasId = data.id !== undefined && data.id !== null && String(data.id) !== '';
      const hasName = typeof data.name === 'string' && data.name !== '';
      if (!hasId && !hasName) return degrade('face', 'face placeholder has no id/name');
      if (cap !== null) {
        if (cap.face === 'none') return degrade('face', 'protocol has no face segment');
        if (cap.face === 'text') {
          return {
            blocks: [{ type: 'text', text: '[表情]' }],
            degraded: { ...(protocol !== undefined ? { protocol } : {}), from: 'face', to: 'text', reason: 'protocol renders face as text' },
          };
        }
      }
      return { blocks: [{ type: 'face', data }] };
    }
    case 'at': {
      const rawQq = data.qq === undefined || data.qq === null ? '' : String(data.qq).trim();
      const qq = normalizeAtQq(rawQq);
      if (qq === '') return degrade('at', 'at placeholder has no qq');
      if (cap !== null) {
        if (cap.at === 'none') return degrade('at', 'protocol has no at support');
        if (cap.at === 'text') {
          return {
            blocks: [{ type: 'text', text: qq === 'all' ? '@全体成员 ' : '@' + qq + ' ' }],
            degraded: { ...(protocol !== undefined ? { protocol } : {}), from: 'at', to: 'text', reason: 'protocol renders at as plain text' },
          };
        }
      }
      return { blocks: [{ type: 'at', data: { qq } }] };
    }
    case 'quote':
    case 'reply': {
      const rawId = data.messageId !== undefined ? data.messageId : (data.id !== undefined ? data.id : data.message_id);
      if (rawId === undefined || rawId === null || String(rawId) === '') return degrade(kind, 'quote placeholder has no messageId');
      if (cap !== null && cap.quote !== null && typeof cap.quote === 'object' && cap.quote.mode === 'none') {
        return degrade('quote', 'protocol has no reply support');
      }
      return { blocks: [{ type: 'quote', data: { messageId: rawId } }] };
    }
    case 'card': {
      const markdown = typeof data.markdown === 'string' ? data.markdown : '';
      const plainText = typeof data.plainText === 'string' ? data.plainText
        : (typeof data.fallbackText === 'string' ? data.fallbackText : markdown);
      if (markdown === '' && plainText === '' && (data.keyboard === undefined || data.keyboard === null)) {
        return degrade('card', 'card placeholder has no content');
      }
      if (cap !== null && !(cap.keyboard === true && cap.markdown === true)) {
        return {
          blocks: [{ type: 'text', text: plainText !== '' ? plainText : markdown }],
          degraded: { ...(protocol !== undefined ? { protocol } : {}), from: 'card', to: 'text', reason: 'protocol does not support markdown/keyboard cards' },
        };
      }
      return { blocks: [{ type: 'card', data: { ...data, markdown, plainText } }] };
    }
    default:
      return degrade(kind || 'placeholder', 'unsupported placeholder kind: ' + String(entry.kind));
  }
}

/** 解析标签的别名/族：返回 kinds 集合、是否像占位符、以及冒号/@ 负载。 */
function resolveLabelSpec(label) {
  const text = String(label ?? '').trim();
  if (text === '') return { placeholderLike: false, kinds: null, payload: null, reason: 'empty_label' };
  if (text.startsWith('@')) {
    const rest = text.slice(1).trim();
    if (rest === '') return { placeholderLike: true, kinds: null, payload: { kind: 'at', value: '' }, reason: 'unknown_alias' };
    return { placeholderLike: true, kinds: ['at'], payload: { kind: 'at', value: normalizeAtQq(rest) }, reason: null };
  }
  let head = text;
  let payload = null;
  const colon = text.indexOf(':');
  if (colon > 0) {
    head = text.slice(0, colon).trim();
    payload = text.slice(colon + 1).trim();
  }
  if (head.includes('&')) {
    const parts = head.split('&').map((part) => part.trim()).filter((part) => part !== '');
    let any = false;
    let all = parts.length > 0;
    let intersection = null;
    for (const part of parts) {
      const kinds = ALIAS_KINDS[part.toLowerCase()] ?? ALIAS_KINDS[part];
      if (kinds === undefined) { all = false; continue; }
      any = true;
      intersection = intersection === null ? kinds.slice() : intersection.filter((k) => kinds.includes(k));
    }
    if (!any) return { placeholderLike: false, kinds: null, payload: null, reason: 'not_placeholder' };
    if (!all || intersection === null || intersection.length === 0) {
      return { placeholderLike: true, kinds: null, payload: null, reason: 'composite_alias_mismatch' };
    }
    return { placeholderLike: true, kinds: intersection, payload: payload !== null ? { kind: 'generic', value: payload } : null, reason: null };
  }
  const kinds = ALIAS_KINDS[head.toLowerCase()] ?? ALIAS_KINDS[head];
  if (kinds === undefined) return { placeholderLike: false, kinds: null, payload: null, reason: 'not_placeholder' };
  return { placeholderLike: true, kinds, payload: payload !== null ? { kind: 'generic', value: payload } : null, reason: null };
}

function entryMatchesExact(entry, label) {
  if (typeof entry.token === 'string' && (entry.token === label || entry.token === '[' + label + ']')) return true;
  if (typeof entry.label === 'string' && entry.label === label) return true;
  if (Array.isArray(entry.aliases) && entry.aliases.some((alias) => String(alias) === label)) return true;
  return false;
}

function applyTokenPayload(entry, spec) {
  if (spec === null || spec.payload === null) return;
  if (entry.data === null || typeof entry.data !== 'object') entry.data = {};
  const value = String(spec.payload.value ?? '');
  if (spec.payload.kind === 'at') { entry.data.qq = spec.payload.value; return; }
  if (value === '') return;
  const kind = normalizeKind(entry.kind);
  if (kind === 'at') entry.data.qq = normalizeAtQq(value);
  else if (kind === 'quote' || kind === 'reply') entry.data.messageId = value;
  else if (kind === 'file') entry.data.name = value;
  else if (kind === 'face') entry.data.id = value;
}

function appendText(blocks, text) {
  if (typeof text !== 'string' || text === '') return;
  const last = blocks.length > 0 ? blocks[blocks.length - 1] : null;
  if (last !== null && last.type === 'text') {
    last.text = (typeof last.text === 'string' ? last.text : '') + text;
    return;
  }
  blocks.push({ type: 'text', text });
}

function appendBlock(blocks, block) {
  if (block === null || typeof block !== 'object') return;
  if (block.type === 'text') {
    appendText(blocks, typeof block.text === 'string' ? block.text : '');
    return;
  }
  blocks.push(block);
}

/**
 * 解析含行内占位符的文本为有序块。
 *
 * @param {string} text
 * @param {PlaceholderEntry[]|null|undefined} placeholders
 * @returns {{
 *   blocks: ContentBlock[],
 *   unresolved: Array<{ raw: string, reason: string }>,
 *   bound: PlaceholderEntry[],
 *   degradations: Array<{ placeholderId?: string, from: string, to: string, reason: string, protocol?: string }>,
 *   splitCount: number
 * }}
 */
export function parseInline(text, placeholders) {
  const source = (typeof text === 'string') ? text : (text === undefined || text === null ? '' : String(text));
  const blocks = [];
  const unresolved = [];
  const bound = [];
  const degradations = [];
  let splitCount = 0;
  if (source === '') return { blocks, unresolved, bound, degradations, splitCount };

  const slots = [];
  if (Array.isArray(placeholders)) {
    for (let i = 0; i < placeholders.length; i += 1) {
      const raw = placeholders[i];
      if (raw === null || typeof raw !== 'object') continue;
      const entry = cloneValue(raw);
      entry.kind = normalizeKind(entry.kind);
      entry.order = Number.isFinite(Number(raw.order)) ? Number(raw.order) : slots.length;
      if (typeof entry.id !== 'string' || entry.id === '') entry.id = 'ph_' + String(i + 1);
      if (typeof entry.label !== 'string' || entry.label === '') entry.label = entryDefaultLabel(entry);
      slots.push({ entry, consumed: false });
    }
  }
  const regex = new RegExp(TOKEN_RE.source, 'g');
  let last = 0;
  let match = regex.exec(source);
  while (match !== null) {
    const matchText = match[0];
    const token = tokenPartsOf(match);
    const inner = token.inner;
    const slashForm = token.slash;
    const raw = token.raw;
    appendText(blocks, source.slice(last, match.index));
    last = match.index + matchText.length;
    const escaped = matchText.charAt(0) === '\\';
    if (escaped === true) {
      // 转义：去掉反斜杠、按字面文本输出，不绑定。
      appendText(blocks, raw);
      match = regex.exec(source);
      continue;
    }
    const trimmedInner = inner.trim();
    // 分气泡占位符：[切]/[换条]（旧行末语义，按字面保留行中）；[/br/]（HTML 风格，任意位置生效，
    // 内置语法不依赖 placeholders 表），避免模型把格式符写进行中时原样泄漏。
    const legacySplit = slashForm !== true && SPLIT_LABELS.includes(trimmedInner) === true;
    const slashSplit = slashForm === true && SPLIT_SLASH_LABELS.includes(trimmedInner.toLowerCase()) === true;
    if (legacySplit || slashSplit) {
      if (slashSplit) {
        const tail = /^[^\S\r\n]*(?:\r?\n)?/.exec(source.slice(match.index + matchText.length));
        const consume = tail === null ? 0 : tail[0].length;
        last = match.index + matchText.length + consume;
        blocks.push({ type: SPLIT_BLOCK_TYPE });
        splitCount += 1;
        regex.lastIndex = last;
        match = regex.exec(source);
        continue;
      }
      const tail = SPLIT_TAIL_RE.exec(source.slice(match.index + matchText.length));
      if (tail !== null) {
        last = match.index + matchText.length + tail[0].length;
        blocks.push({ type: SPLIT_BLOCK_TYPE });
        splitCount += 1;
        regex.lastIndex = last;
        match = regex.exec(source);
        continue;
      }
      appendText(blocks, raw);
      match = regex.exec(source);
      continue;
    }
    // 拆出可选的 #n 后缀（#n 为 1-based 显式下标）并解析标签族。
    let label = inner;
    let explicitIndex = null;
    const hash = /^(.*?)#(\d+)$/.exec(inner);
    if (hash !== null) {
      label = hash[1].trim();
      explicitIndex = Number(hash[2]);
    } else {
      label = inner.trim();
    }
    const spec = resolveLabelSpec(label);
    const slashMedia = slashForm === true && spec.placeholderLike === true && spec.kinds !== null && spec.kinds.some((kind) => MEDIA_KINDS.has(kind));
    const displayRaw = slashForm === true ? ('[' + label + ']') : raw;
    // placeholders 表为空：旧 [x] 按字面文本处理（避免误伤普通聊天 [1/2]）；
    // 新 HTML 风格媒体占位符（如 [/img/]）未绑定说明被拦截/没有对应图：直接丢弃 token，绝不原样输出到 QQ。
    if (slots.length === 0) {
      if (slashMedia === true) {
        unresolved.push({ raw, reason: 'suppressed_media_placeholder' });
      } else {
        appendText(blocks, raw);
      }
      match = regex.exec(source);
      continue;
    }
    let slot = null;
    let failReason = '';
    try {
      if (explicitIndex !== null) {
        if (!Number.isFinite(explicitIndex) || explicitIndex < 1 || explicitIndex > slots.length) {
          failReason = 'index_out_of_range';
        } else {
          const target = slots[explicitIndex - 1];
          if (target.consumed === true) failReason = 'already_bound';
          else { target.consumed = true; slot = target; }
        }
      } else {
        // 1) 显式键（label/token/aliases 精确匹配）优先
        for (const candidate of slots) {
          if (candidate.consumed === true) continue;
          if (entryMatchesExact(candidate.entry, label) === true) { candidate.consumed = true; slot = candidate; break; }
        }
        // 2) 别名规范化 / 同族 FIFO
        if (slot === null && spec.kinds !== null) {
          for (const candidate of slots) {
            if (candidate.consumed === true) continue;
            const candidateKind = normalizeKind(candidate.entry.kind);
            if (spec.kinds.includes(candidateKind) === true) { candidate.consumed = true; slot = candidate; break; }
          }
          if (slot === null) failReason = 'no_matching_entry';
        } else if (slot === null && spec.placeholderLike === true) {
          failReason = spec.reason || 'no_matching_entry';
        }
      }
    } catch (error) {
      slot = null;
      failReason = 'bind_error';
    }
    if (slot === null) {
      if (slashMedia === true) {
        // 新语法图片占位符绑定失败（对应图被拦截/未登记）：丢弃 token，不把原内容发到 QQ。
        unresolved.push({ raw, reason: failReason || 'no_matching_entry' });
      } else {
        appendText(blocks, raw);
        if (explicitIndex !== null || spec.placeholderLike === true) {
          unresolved.push({ raw, reason: failReason || (spec.placeholderLike === true ? 'no_matching_entry' : 'unresolved') });
        }
      }
      match = regex.exec(source);
      continue;
    }
    try {
      const prepared = cloneValue(slot.entry);
      applyTokenPayload(prepared, spec);
      // alt 默认用标签形态：旧 token 保持原文；新 [/img/] 用 [img]（不把斜杠语法带进降级文本）。
      if (typeof prepared.alt !== 'string' || prepared.alt === '') prepared.alt = displayRaw;
      const expanded = expandEntry(prepared, null);
      if (expanded.degraded !== undefined && expanded.degraded !== null) {
        degradations.push({ ...(prepared.id !== undefined ? { placeholderId: prepared.id } : {}), ...expanded.degraded });
      }
      const expandedBlocks = Array.isArray(expanded.blocks) ? expanded.blocks : [];
      for (let i = 0; i < expandedBlocks.length; i += 1) {
        const block = expandedBlocks[i];
        if (block === null || typeof block !== 'object') continue;
        if (i === 0 && block.type !== 'text') block.placeholderLabel = displayRaw;
        appendBlock(blocks, block);
      }
      bound.push(prepared);
    } catch (error) {
      appendText(blocks, raw);
      unresolved.push({ raw, reason: 'expand_error' });
    }
    match = regex.exec(source);
  }
  appendText(blocks, source.slice(last));
  return { blocks, unresolved, bound, degradations, splitCount };
}

/**
 * 转义已绑定标签：在命中的 [label] / [label#n] 的 [ 前加反斜杠（已是转义形式的保持不动）。
 * 不碰其它反斜杠与不匹配的 [xxx]。
 *
 * @param {string} text
 * @param {string[]} labels
 * @returns {string}
 */
export function escapeBoundLabels(text, labels) {
  const source = String(text === undefined || text === null ? '' : text);
  const list = Array.isArray(labels) ? labels.map((label) => String(label)).filter((label) => label !== '') : [];
  if (list.length === 0) return source;
  const set = new Set(list);
  return source.replace(/(\\*)(?:\[\/([^\[\]\n]{1,32})\/\]|\[([^\[\]\n]{1,32})\])/g, (match, slashes, slashInner, plainInner) => {
    if (slashes.length % 2 === 1) return match; // 已转义
    const slash = slashInner !== undefined;
    const inner = slash ? slashInner : plainInner;
    const rawToken = slash ? ('[/' + inner + '/]') : ('[' + inner + ']');
    const hash = /^(.*?)#(\d+)$/.exec(inner);
    const label = (hash !== null ? hash[1] : inner).trim();
    if (set.has(label) !== true) return match;
    return slashes + '\\' + rawToken;
  });
}

/**
 * escapeBoundLabels 的对称操作：去掉占位符形状 token 前的转义反斜杠（奇数个反斜杠时去掉最后一个）。
 * 不碰其它反斜杠。
 *
 * @param {string} text
 * @returns {string}
 */
export function unescapeBoundLabels(text) {
  const source = String(text === undefined || text === null ? '' : text);
  return source.replace(/(\\+)(?:\[\/([^\[\]\n]{1,32})\/\]|\[([^\[\]\n]{1,32})\])/g, (match, slashes, slashInner, plainInner) => {
    if (slashes.length % 2 === 0) return match;
    const rawToken = slashInner !== undefined ? ('[/' + slashInner + '/]') : ('[' + plainInner + ']');
    return slashes.slice(0, -1) + rawToken;
  });
}

function textOfBlock(block) {
  if (block === null || typeof block !== 'object') return '';
  if (typeof block.text === 'string') return block.text;
  if (block.data !== null && typeof block.data === 'object' && typeof block.data.text === 'string') return block.data.text;
  return '';
}

function mergeAdjacent(list) {
  const out = [];
  for (const block of list) {
    if (block === null || typeof block !== 'object') continue;
    if (normalizeKind(block.type) === 'text') {
      const text = textOfBlock(block);
      if (text === '') continue;
      const last = out.length > 0 ? out[out.length - 1] : null;
      if (last !== null && normalizeKind(last.type) === 'text') {
        last.text = textOfBlock(last) + text;
        continue;
      }
      out.push({ type: 'text', text });
      continue;
    }
    out.push(block);
  }
  return out;
}

/**
 * 按块序列切分：文本走 chunkMarkdown 规则；媒体/占位符/其它块原子（绝不切开）；
 * 相邻 text 合并、空文本丢弃。返回有序块组（每个元素对应一条消息）。
 *
 * @param {ContentBlock[]} blocks
 * @param {number} [maxChars]
 * @returns {ContentBlock[][]}
 */
export function chunkProtected(blocks, maxChars) {
  const limitRaw = Number(maxChars);
  const max = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 1200;
  const list = Array.isArray(blocks) ? blocks : [];
  const chunks = [];
  let current = [];
  let textLen = 0;
  const flush = () => {
    const merged = mergeAdjacent(current);
    if (merged.length > 0) chunks.push(merged);
    current = [];
    textLen = 0;
  };
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue;
    const type = normalizeKind(raw.type);
    if (type === 'text') {
      const text = textOfBlock(raw);
      if (text === '') continue;
      const pieces = chunkMarkdown(text, max);
      for (const piece of pieces) {
        if (piece === '') continue;
        if (textLen > 0 && textLen + piece.length > max) flush();
        const last = current.length > 0 ? current[current.length - 1] : null;
        if (last !== null && normalizeKind(last.type) === 'text') {
          last.text = textOfBlock(last) + piece;
        } else {
          current.push({ type: 'text', text: piece });
        }
        textLen += piece.length;
      }
      continue;
    }
    // 媒体 / 占位 / 引用 / 卡片等：原子块，不切割；跟随当前块组（不因它主动 flush）。
    const copy = cloneValue(raw);
    copy.type = type;
    current.push(copy);
  }
  flush();
  return chunks;
}

function encodeImageData(src, cap, isSticker, mimeInput) {
  const encoding = (cap !== null && cap.image !== null && typeof cap.image === 'object' && typeof cap.image.encoding === 'string')
    ? cap.image.encoding : 'pass';
  const rawMime = (typeof mimeInput === 'string' && mimeInput !== '') ? mimeInput : (src.mime !== '' ? src.mime : '');
  const mime = rawMime !== '' ? rawMime : 'image/png';
  if (encoding === 'src') {
    if (src.kind === 'url') return { url: src.value };
    if (src.kind === 'dataUri') return { file: src.value };
    if (src.kind === 'base64') {
      const payload = src.value.startsWith('base64://') ? src.value.slice('base64://'.length) : src.value;
      const type = mime.startsWith('image/') ? mime : 'image/png';
      return { file: 'data:' + type + ';base64,' + payload };
    }
    return null;
  }
  if (encoding === 'pass' || encoding === 'file_id' || encoding === 'uri' || encoding === 'upload') {
    const out = src.kind === 'url' ? { url: src.value } : { file: src.value };
    if (encoding === 'uri' && isSticker === true) out.sub_type = 'sticker';
    return out;
  }
  return null;
}

function blockLabel(block, type, data) {
  if (typeof block.placeholderLabel === 'string' && block.placeholderLabel !== '') return block.placeholderLabel;
  switch (type) {
    case 'image': return '[图片]';
    case 'sticker': return '[表情包]';
    case 'file': {
      const name = typeof data.name === 'string' && data.name !== '' ? data.name : '';
      return name === '' ? '[文件]' : '[文件:' + name + ']';
    }
    case 'record': return '[语音]';
    case 'video': return '[视频]';
    case 'face': return '[表情]';
    case 'at': {
      const qq = normalizeAtQq(data.qq);
      return qq === 'all' ? '@全体成员 ' : ('@' + qq + ' ');
    }
    case 'card': return String(data.plainText ?? data.fallbackText ?? data.markdown ?? '');
    default: return '';
  }
}

/**
 * 把有序块按协议能力翻成适配器段数组 + 纯文本兜底 + 降级记录（绝不抛错）。
 *
 * @param {ContentBlock[]} blocks
 * @param {any} [caps]
 * @returns {{ segments: Array<{ type: string, data: any }>, text: string, degradations: Array<any> }}
 */
export function flattenBlocks(blocks, caps) {
  const cap = (caps !== null && typeof caps === 'object') ? caps : null;
  const protocol = cap !== null && typeof cap.protocol === 'string' ? cap.protocol : undefined;
  const segments = [];
  const degradations = [];
  let text = '';
  const degrade = (from, reason, to = 'text_label') => {
    degradations.push({ ...(protocol !== undefined ? { protocol } : {}), from, to, reason });
  };
  // 真实文本块：进段数组（相邻 text 合并）并累计纯文本兜底。
  const pushText = (value) => {
    const piece = String(value === undefined || value === null ? '' : value);
    if (piece === '') return;
    text += piece;
    const last = segments.length > 0 ? segments[segments.length - 1] : null;
    if (last !== null && last.type === 'text') last.data.text += piece;
    else segments.push({ type: 'text', data: { text: piece } });
  };
  // 媒体段对应的标签：只进纯文本兜底（text 字段），不往段数组里塞额外文本段——否则会拆开行内顺序。
  const appendFallback = (value) => {
    const piece = String(value === undefined || value === null ? '' : value);
    if (piece === '') return;
    text += piece;
  };
  const list = Array.isArray(blocks) ? blocks : [];
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue;
    const type = normalizeKind(raw.type);
    if (type === 'text') { pushText(textOfBlock(raw)); continue; }
    if (type === SPLIT_BLOCK_TYPE) continue; // 切分标记只在翻译器分区用，不进段数组/正文
    if (type === 'quote' || type === 'reply') continue; // 引用只走 frame.reply_to，不占段
    const data = (raw.data !== null && typeof raw.data === 'object') ? raw.data : {};
    if (type === 'image' || type === 'sticker') {
      const label = blockLabel(raw, type, data);
      const src = imageSourceOfData(data);
      if (src === null) { degrade(type, 'image block has no usable source'); pushText(label); continue; }
      if (cap !== null) {
        const image = (cap.image !== null && typeof cap.image === 'object') ? cap.image : {};
        if (image[src.kind] !== true) { degrade(type, 'protocol image capability lacks ' + src.kind); pushText(label); continue; }
      }
      const isSticker = type === 'sticker' || raw.sticker === true;
      const encoded = encodeImageData(src, cap, isSticker, typeof data.mime === 'string' ? data.mime : '');
      if (encoded === null) { degrade(type, 'cannot encode image source for protocol'); pushText(label); continue; }
      segments.push({ type: 'image', data: encoded });
      appendFallback(label);
      continue;
    }
    if (type === 'file') {
      const label = blockLabel(raw, 'file', data);
      const src = imageSourceOfData(data);
      if (src === null) { degrade('file', 'file block has no usable source'); pushText(label); continue; }
      if (cap !== null) {
        const fileCaps = (cap.file !== null && typeof cap.file === 'object') ? cap.file : {};
        const actionDelivery = data.delivery === 'action' && fileCaps.uploadAction === true;
        if (fileCaps.sendSegment !== true && actionDelivery !== true) {
          degrade('file', 'protocol has no file send segment');
          pushText(label);
          continue;
        }
      }
      const out = src.kind === 'url' ? { url: src.value } : { file: src.value };
      if (typeof data.name === 'string' && data.name !== '') out.name = data.name;
      segments.push({ type: 'file', data: out });
      appendFallback(label);
      continue;
    }
    if (type === 'record' || type === 'video') {
      const label = blockLabel(raw, type, data);
      const src = imageSourceOfData(data);
      if (src === null) { degrade(type, type + ' block has no usable source'); pushText(label); continue; }
      const kinds = (cap !== null && cap.segmentKinds !== null && typeof cap.segmentKinds === 'object') ? cap.segmentKinds : null;
      if (cap !== null && (kinds === null || kinds[type] !== true)) { degrade(type, 'protocol has no ' + type + ' segment'); pushText(label); continue; }
      const out = src.kind === 'url' ? { url: src.value } : { file: src.value };
      segments.push({ type, data: out });
      appendFallback(label);
      continue;
    }
    if (type === 'face') {
      const copy = { ...data };
      if (copy.id === undefined && copy.face_id !== undefined) copy.id = copy.face_id;
      const label = typeof raw.placeholderLabel === 'string' && raw.placeholderLabel !== '' ? raw.placeholderLabel : '[表情]';
      const mode = cap !== null ? (cap.face ?? 'none') : 'segment';
      if (mode === 'none') { degrade('face', 'protocol has no face segment'); pushText(label); continue; }
      if (mode === 'text') { degrade('face', 'protocol renders face as text'); pushText('[表情]'); continue; }
      const hasId = copy.id !== undefined && copy.id !== null && String(copy.id) !== '';
      const hasName = typeof copy.name === 'string' && copy.name !== '';
      if (!hasId && !hasName) { degrade('face', 'face block has no id/name'); pushText(label); continue; }
      segments.push({ type: 'face', data: copy });
      appendFallback(label);
      continue;
    }
    if (type === 'at') {
      const rawQq = data.qq === undefined || data.qq === null ? '' : String(data.qq);
      const qq = normalizeAtQq(rawQq);
      const label = typeof raw.placeholderLabel === 'string' && raw.placeholderLabel !== ''
        ? raw.placeholderLabel : (qq === 'all' ? '@全体成员 ' : qq === '' ? '[at]' : '@' + qq + ' ');
      if (qq === '') { degrade('at', 'at block has empty qq'); pushText(label); continue; }
      const mode = cap !== null ? (cap.at ?? 'none') : 'segment';
      if (mode === 'none') { degrade('at', 'protocol has no at support'); pushText(label); continue; }
      if (mode === 'text') { degrade('at', 'protocol renders at as plain text'); pushText(qq === 'all' ? '@全体成员 ' : '@' + qq + ' '); continue; }
      segments.push({ type: 'at', data: { qq } });
      appendFallback(label);
      continue;
    }
    if (type === 'card') {
      const plain = String(data.plainText ?? data.fallbackText ?? data.markdown ?? '');
      const label = typeof raw.placeholderLabel === 'string' && raw.placeholderLabel !== '' ? raw.placeholderLabel : plain;
      const supported = cap !== null && cap.markdown === true && cap.keyboard === true;
      if (!supported) { degrade('card', 'protocol does not support markdown/keyboard cards'); pushText(plain !== '' ? plain : label); continue; }
      appendFallback(plain);
      continue;
    }
    // 未知块：有文本当文本，否则按占位标签降级；绝不抛错。
    const fallbackText = textOfBlock(raw);
    if (fallbackText !== '') { pushText(fallbackText); continue; }
    const label = typeof raw.placeholderLabel === 'string' ? raw.placeholderLabel : '';
    degrade(type || 'unknown', 'unsupported block type');
    pushText(label);
  }
  return { segments, text, degradations };
}
