/**
 * ProtocolCapabilities（P2-1）：由 protocol + config 派生的内部能力描述符。
 *
 * 唯一协议事实来源仍是 `lib/message/outbound/capabilities.js` 的 `capabilitiesFor(protocol)`
 * （逐项对照冻结适配器并注明证据行；适配器零改动）。本模块只做「运行期配置 + 协议事实表 →
 * 业务判断」的派生，让 official-markdown / stream / qq-approval / reply-hints / 工具注册与
 * 发送文件 / 流式开关等调用点不再各自比较 protocol 字符串。
 *
 * 旧函数（`officialMarkdownEnabled` / `shouldStream` / `qq-approval.protocolIsOfficial`）保留为
 * 薄包装转发到本模块，行为与拆分前一致。
 */
import { capabilitiesFor } from '../message/outbound/capabilities.js';

/** 配置未写 protocol 时的缺省协议（与 reply-hints / outbound 的缺省口径一致）。 */
export const DEFAULT_PROTOCOL = 'onebot11';

/**
 * 协议 → config.protocols 里的配置块名（只有带独立配置块的协议需要）。
 * 流式开关只存在于 qq-official 的 protocols.qqOfficial.streaming；能力表里 stream.private
 * 也只有它才是 true，所以 streamingEnabled 只在 official 上可能为真。
 */
const PROTOCOL_CONFIG_BLOCKS = Object.freeze({
  onebot12: 'onebot12',
  satori: 'satori',
  milky: 'milky',
  'qq-official': 'qqOfficial',
  'acid-uds': 'acidUds',
});

/** 协议名归一：去空白转小写；空串保持空串（交由调用方决定是否套缺省）。 */
function normalizeProtocol(protocol) {
  return String(protocol === undefined || protocol === null ? '' : protocol).trim().toLowerCase();
}

/** 取当前协议在 config.protocols 里的配置块（没有则 null）。 */
function configBlockOf(conf, protocol) {
  if (conf === null || typeof conf !== 'object') return null;
  const key = PROTOCOL_CONFIG_BLOCKS[protocol];
  if (key === undefined) return null;
  const protocols = (conf.protocols !== null && typeof conf.protocols === 'object') ? conf.protocols : null;
  if (protocols === null) return null;
  const block = protocols[key];
  return (block !== null && typeof block === 'object') ? block : null;
}

/**
 * 从协议事实表 + 配置派生能力描述符（冻结对象）。
 *
 * @param {any} caps capabilitiesFor() 的结果（已深冻结）
 * @param {any} conf 运行时配置（可为空）
 * @param {string} requestedProtocol 配置里原始 protocol 串（诊断用）
 * @returns {any}
 */
function buildDescriptor(caps, conf, requestedProtocol) {
  const reply = (conf !== null && typeof conf.reply === 'object' && conf.reply !== null) ? conf.reply : null;
  const protocol = typeof caps.protocol === 'string' ? caps.protocol : '';
  const stream = (caps.stream !== null && typeof caps.stream === 'object')
    ? caps.stream : { private: false, group: false, needsMsgId: false };
  const block = configBlockOf(conf, protocol);
  const markdown = caps.markdown === true;
  const keyboard = caps.keyboard === true;
  const file = (caps.file !== null && typeof caps.file === 'object') ? caps.file : { sendSegment: false, uploadAction: false };
  return Object.freeze({
    /** 归一后的生效协议（未知协议保留 capabilitiesFor 归一后的 protocol 串）。 */
    protocol,
    /** 配置里原始的 protocol 串（未归一；诊断用）。 */
    requestedProtocol: String(requestedProtocol === undefined || requestedProtocol === null ? '' : requestedProtocol),
    /** 完整出站能力事实表（与 capabilitiesFor 同一份冻结对象）。 */
    outbound: caps,
    segmentMessage: caps.segmentMessage === true,
    inlineOrder: typeof caps.inlineOrder === 'string' ? caps.inlineOrder : 'none',
    at: caps.at,
    quote: caps.quote,
    image: caps.image,
    file,
    face: caps.face,
    markdown,
    markdownFallback: caps.markdownFallback === true,
    keyboard,
    typing: caps.typing === true,
    channelId: caps.channelId === true,
    stream: Object.freeze({ private: stream.private === true, group: stream.group === true, needsMsgId: stream.needsMsgId === true }),
    recall: caps.recall,
    maxTextChars: Number.isFinite(Number(caps.maxTextChars)) ? Number(caps.maxTextChars) : 0,
    segmentKinds: caps.segmentKinds,
    // -------------------------------------------------- 由 protocol + config 派生的业务能力
    /** 官方原生 markdown：协议支持 markdown 且配置未显式关掉（旧 officialMarkdownEnabled 口径）。 */
    officialMarkdownEnabled: markdown === true && reply !== null && reply.officialMarkdown !== false,
    /** 私聊按钮卡（msg_type=2 markdown + keyboard）：只有同时支持两者的协议（qq-official）。 */
    approvalCards: markdown === true && keyboard === true,
    /** qq_send_file 工具：依赖官方适配器的 upload_* 动作为附件上传（只有 qq-official 实现）。 */
    sendFileTool: protocol === 'qq-official' && file.uploadAction === true,
    /** 流式私聊：协议能力允许 stream 且配置开关打开（protocols.qqOfficial.streaming === true）。 */
    streamingEnabled: stream.private === true && block !== null && block.streaming === true,
    /** 行内媒体有序多帧策略开关（reply.inlineSequence）。 */
    inlineSequence: reply !== null && reply.inlineSequence === true,
  });
}

/**
 * 由运行时配置派生能力描述符（官方入口）。
 *
 * @param {any} cfg 插件运行时配置（只读 protocol / reply / protocols）
 * @returns {any}
 */
export function capabilitiesOf(cfg) {
  const conf = (cfg !== null && typeof cfg === 'object') ? cfg : {};
  const raw = normalizeProtocol(conf.protocol);
  const protocol = raw === '' ? DEFAULT_PROTOCOL : raw;
  return buildDescriptor(capabilitiesFor(protocol), conf, typeof conf.protocol === 'string' ? conf.protocol : '');
}

/** capabilitiesOf 的别名（显式带协议前缀，调用点更易读）。 */
export const protocolCapabilitiesOf = capabilitiesOf;

/**
 * 只由协议名派生描述符（无配置：配置相关能力取默认/关闭）。
 *
 * @param {string} protocol
 * @returns {any}
 */
export function protocolCapabilitiesFor(protocol) {
  const raw = normalizeProtocol(protocol);
  const caps = capabilitiesFor(raw);
  return buildDescriptor(caps, null, raw);
}

/** 官方原生 markdown 开关（official-markdown.js 的薄包装转发到这里）。 */
export function officialMarkdownEnabledFor(cfg) {
  return capabilitiesOf(cfg).officialMarkdownEnabled === true;
}

/** 是否支持按钮卡（qq-approval.protocolIsOfficial 的薄包装转发到这里）。 */
export function supportsApprovalCards(cfg) {
  return capabilitiesOf(cfg).approvalCards === true;
}

/** 是否注册/允许 qq_send_file 工具（工具注册与执行前校验共用）。 */
export function supportsSendFileTool(cfg) {
  return capabilitiesOf(cfg).sendFileTool === true;
}

/** 配置是否开启流式（能力允许 + protocols.qqOfficial.streaming === true）。 */
export function streamingEnabledFor(cfg) {
  return capabilitiesOf(cfg).streamingEnabled === true;
}

/**
 * 行内媒体策略（说明性派生；翻译器仍按事实表逐块降级）：
 *   'inline'     —— 单帧可保序交错（onebot11/12/satori/milky/acid-uds）
 *   'sequence'   —— 不支持单帧交错但配置开启有序多帧（qq-official + reply.inlineSequence）
 *   'text_label' —— 不支持单帧交错且未开启多帧：原地降级为文字标签
 *
 * @param {any} cfg
 * @returns {'inline'|'sequence'|'text_label'}
 */
export function inlineMediaStrategyOf(cfg) {
  const caps = capabilitiesOf(cfg);
  if (caps.inlineOrder !== 'none') return 'inline';
  return caps.inlineSequence === true ? 'sequence' : 'text_label';
}

/**
 * 是否走流式（message/stream.js `shouldStream` 的薄包装转发到这里，签名与行为保持不变）。
 * 条件：协议能力表 stream.private === true + streaming 开关 + 私聊 + 无媒体/占位符/显式 [/br/] +
 * （需要时）有被动回复 msg_id。
 *
 * @param {{ protocol?: string, streaming?: boolean, isGroup?: boolean, messageId?: any, hasMedia?: boolean, hasPlaceholders?: boolean, hasSplit?: boolean }} input
 * @returns {boolean}
 */
export function shouldStreamFor(input) {
  const opts = (input !== null && typeof input === 'object') ? input : {};
  const caps = capabilitiesFor(opts.protocol);
  if (caps.stream === null || typeof caps.stream !== 'object' || caps.stream.private !== true) return false;
  if (opts.streaming !== true) return false;
  if (opts.isGroup === true) return false;
  if (opts.hasMedia === true || opts.hasPlaceholders === true || opts.hasSplit === true) return false;
  if (caps.stream.needsMsgId !== false && (opts.messageId === undefined || opts.messageId === null || String(opts.messageId) === '')) return false;
  return true;
}
