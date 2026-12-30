/**
 * 协议能力表：唯一协议能力事实来源（纯函数，无 IO）。
 *
 * 逐项对照**冻结适配器**现有实现（证据行号相对本仓库基线 6095cac，适配器零改动）：
 *   - lib/transport/adapters/onebot11.mjs
 *   - lib/transport/adapters/onebot12.mjs
 *   - lib/transport/adapters/satori.mjs
 *   - lib/transport/adapters/milky.mjs
 *   - lib/transport/adapters/qq-official.mjs
 *   - lib/transport/adapters/acid-uds.mjs
 * 帧契约见 lib/transport/bridge/CONTRACT.md §3（send / stream / action）。
 *
 * 说明：
 *   - `maxTextChars` 是协议侧硬上限（qq-official 1800），0 表示协议侧无硬上限、交给配置 reply.maxChars。
 *   - `image.encoding` 决定翻译器把图片数据编成哪种段字段：
 *       pass   ：原样透传段（url 优先，其余 file）
 *       file_id：OneBot 12 file_id（url 优先，否则 file）
 *       src    ：Satori <img src>（url 或 data: URI）
 *       uri    ：Milky uri（http/base64/file/data 均可）
 *       upload ：qq-official 先 /files 上传再 msg_type=7（url/base64/data/本地路径均可）
 *   - `quote.idType`：
 *       number：沿用 sendReply 的 idValue（纯数字安全整数转 number，其余原样字符串），快路径与旧帧逐字段一致；
 *       int   ：milky 要求整数 message_seq（非数字会被适配器忽略并告警）。
 *   - `segmentKinds` 记录协议端真正能识别的出站段类型（另见 face / file 字段），
 *     翻译器据此把不支持的块原地降级为文本标签，而不是让适配器回 '[暂不支持的消息段]'。
 */

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

/** @type {Record<string, any>} */
const TABLE = {
  onebot11: {
    protocol: 'onebot11',
    // evidence: onebot11.mjs:410-427 (send 帧 message 段数组优先，原样透传给实现端，按数组顺序发送)
    segmentMessage: true,
    inlineOrder: 'segments',
    // evidence: onebot11.mjs:416-423 段数组原样透传（at/reply 段由实现端解释）
    at: 'segment',
    // evidence: onebot11.mjs:420-423 reply_to 前置 reply 段，/^\d+$/ 转数字否则原样串
    quote: { mode: 'reply_seg_id', idType: 'number' },
    // evidence: onebot11.mjs:416-419 段透传；CONTRACT.md §3 要求接受 url 与 file（含 base64://）；本地路径在 CONTRACT 中常用绝对路径
    image: { url: true, base64: true, dataUri: true, path: true, encoding: 'pass' },
    // evidence: onebot11.mjs:434-436 action 原样透传给实现端；无专用 upload 实现（CONTRACT.md 动作约定：只有 qq-official 实现 upload_*）
    file: { sendSegment: false, uploadAction: false },
    // evidence: onebot11.mjs:416-419 face/mface 段透传
    face: 'segment',
    // evidence: onebot11.mjs:410-427 忽略 markdown/keyboard/typing 字段
    markdown: false,
    markdownFallback: false,
    keyboard: false,
    typing: false,
    channelId: false,
    // evidence: onebot11.mjs:430 未知命令默认回 error 帧（没有 stream 分支）
    stream: { private: false, group: false, needsMsgId: false },
    // evidence: onebot11.mjs:434-436 delete_msg 动作透传
    recall: { action: 'delete_msg' },
    // evidence: onebot11.mjs:51,83 适配器队列节流 350ms；无文本硬上限
    maxTextChars: 0,
    segmentKinds: { image: true, sticker: true, file: false, record: false, video: false, face: true },
    notes: [
      '适配器把 message 段原样透传给协议端，段顺序即数组顺序（onebot11.mjs:416-423）',
      'record/video 段适配器不映射，默认按文本标签降级（实现端支持不定；onebot11.mjs:416-419 仅透传）',
      '文件无专用 upload 实现，[文件] 占位默认降级文本（CONTRACT.md 动作约定）',
    ],
  },
  onebot12: {
    protocol: 'onebot12',
    // evidence: onebot12.mjs:341-355 message 段数组经 toProtocolSegments 映射后发送
    segmentMessage: true,
    inlineOrder: 'segments',
    // evidence: onebot12.mjs:307-312 at -> mention / mention_all
    at: 'segment',
    // evidence: onebot12.mjs:351-353 reply_to 前置 reply 段（message_id 字符串）
    quote: { mode: 'reply_seg_str', idType: 'number' },
    // evidence: onebot12.mjs:314-319 file_id = url（优先）或 file；本地/base64 兼容性由实现端决定，base64:// 透传、本地路径降级
    image: { url: true, base64: true, dataUri: false, path: false, encoding: 'file_id' },
    // evidence: onebot12.mjs:321 未识别段降级 '[暂不支持的消息段]'；无 upload 动作实现
    file: { sendSegment: false, uploadAction: false },
    // evidence: onebot12.mjs:321 face 段落入 default 降级文本
    face: 'none',
    markdown: false,
    markdownFallback: false,
    keyboard: false,
    typing: false,
    channelId: false,
    // evidence: onebot12.mjs:360 未知命令回 error 帧（无 stream 分支）
    stream: { private: false, group: false, needsMsgId: false },
    // evidence: onebot12.mjs:368 delete_msg -> delete_message
    recall: { action: 'delete_msg' },
    maxTextChars: 0,
    segmentKinds: { image: true, sticker: true, file: false, record: false, video: false, face: false },
    notes: [
      'toProtocolSegments 只识别 text / at / reply / image（onebot12.mjs:300-325），其余段降级占位文本',
      '本地路径与 data: URI 不保证实现端可用，翻译器降级为标签文本；base64:// 作为 file_id 透传（onebot12.mjs:314-319）',
    ],
  },
  satori: {
    protocol: 'satori',
    // evidence: satori.mjs:1106-1135 send 帧 message 经 segmentsToContent 串成 content XML
    segmentMessage: true,
    // evidence: satori.mjs:311-373 content XML 按段数组顺序拼接（text/img/at/quote 保序）
    inlineOrder: 'xml',
    // evidence: satori.mjs:324-331 at -> <at id>/<at type="all"/>
    at: 'segment',
    // evidence: satori.mjs:313-318,337-342 reply_to -> <quote id="..."/>（置首）
    quote: { mode: 'quote_tag', idType: 'number' },
    // evidence: satori.mjs:332-336 <img src> 取 data.url ?? data.file；本地 data: URI 可直发，纯本地路径不支持
    image: { url: true, base64: true, dataUri: true, path: false, encoding: 'src' },
    // evidence: satori.mjs:357-365 <file src title/>；无 upload 动作（satori.mjs:1071-1072 未识别动作报不支持）
    file: { sendSegment: true, uploadAction: false },
    // evidence: satori.mjs:343-347 <emoji id|name/>
    face: 'segment',
    markdown: false,
    markdownFallback: false,
    keyboard: false,
    typing: false,
    // evidence: satori.mjs:1126-1129 send.channel_id 可显式透传（覆盖 group/private 推导）
    channelId: true,
    // evidence: satori.mjs:1137 未知命令回 error 帧（无 stream 分支）
    stream: { private: false, group: false, needsMsgId: false },
    // evidence: satori.mjs:970-984 delete_msg 需 channel_id 或进程缓存
    recall: { action: 'delete_msg', needsChannel: true },
    maxTextChars: 0,
    segmentKinds: { image: true, sticker: true, file: true, record: true, video: true, face: true },
    notes: [
      '翻译器输出段数组，适配器 segmentsToContent 负责拼成单条 content XML，保序（satori.mjs:311-373）',
      '本地路径图片降级为标签文本（<img src> 只接受 url/data URI）；base64:// 转 data: URI 后作为 src',
    ],
  },
  milky: {
    protocol: 'milky',
    // evidence: milky.mjs:835-852 send 帧 message 经 buildOutgoingMessage 映射
    segmentMessage: true,
    inlineOrder: 'segments',
    // evidence: milky.mjs:426-431 at -> mention/mention_all；475-501 自动补空格并合并相邻 text
    at: 'segment',
    // evidence: milky.mjs:439-442 reply 段 message_seq 必须整数；500 段数组规范化时置首
    quote: { mode: 'reply_seg_seq', idType: 'int' },
    // evidence: milky.mjs:397-412 toUri 支持 http/base64/file/data；432-438 image uri + sub_type sticker
    image: { url: true, base64: true, dataUri: true, path: true, encoding: 'uri', stickerSubType: true },
    // evidence: milky.mjs:457-459 发送侧无 file 段（降级文本）；778 动作白名单含 upload_*（协议端能力，qq_send_file 目前仅 official 注册）
    file: { sendSegment: false, uploadAction: true },
    // evidence: milky.mjs:443-445 face -> face_id/is_large
    face: 'segment',
    markdown: false,
    markdownFallback: false,
    keyboard: false,
    typing: false,
    channelId: false,
    // evidence: milky.mjs:864 未知命令回 error 帧（无 stream 分支）
    stream: { private: false, group: false, needsMsgId: false },
    // evidence: milky.mjs:676-689 delete_msg 需要 message_scene/peer_id 缓存或参数补全
    recall: { action: 'delete_msg', needsScene: true },
    maxTextChars: 0,
    segmentKinds: { image: true, sticker: true, file: false, record: true, video: true, face: true },
    notes: [
      'reply_to 非整数会被适配器忽略并告警（milky.mjs:512-519），翻译器需按 int 处理',
      'mention/mention_all 后适配器自动补空格、相邻 text 合并（milky.mjs:475-501）',
      '文件段发送会降级文本（milky.mjs:457-459）；upload_* 动作只在显式 action 投递时使用',
    ],
  },
  'qq-official': {
    protocol: 'qq-official',
    // evidence: qq-official.mjs:977-985 send 帧 message 经 planSend 重组（但会重新排序，见 inlineOrder）
    segmentMessage: true,
    // evidence: qq-official.mjs:546-608 planSend 把 texts 先拼串、files 与 images 分开收集；709-805 sendMessage 固定顺序 markdown/text -> files -> images，无法单帧保序交错
    inlineOrder: 'none',
    // evidence: qq-official.mjs:559-560 at 段转文本 '@id ' / '@全体成员 '
    at: 'text',
    // evidence: qq-official.mjs:597-599,738-745,769-772 reply_to -> msg_id 被动回复（5 分钟窗口，msg_seq 递增）
    quote: { mode: 'msg_id', idType: 'number' },
    // evidence: qq-official.mjs:532-543 imageSourceOf 支持 url/base64:///data:/本地路径；793-804 图片 /files 上传后 msg_type=7
    image: { url: true, base64: true, dataUri: true, path: true, encoding: 'upload' },
    // evidence: qq-official.mjs:569-589 file/video/record 段带源 -> planSend files；779-790 上传后 msg_type=7；875-915 upload_* 动作实现
    file: { sendSegment: true, uploadAction: true },
    // evidence: qq-official.mjs:568 face 段降级为 '[表情]' 文本
    face: 'text',
    // evidence: qq-official.mjs:738-764 markdown -> msg_type=2；745-755 无 keyboard 且带 markdown_fallback_text 时降级 msg_type=0
    markdown: true,
    markdownFallback: true,
    // evidence: qq-official.mjs:738-744 keyboard 与 msg_type=2 绑定（带 keyboard 失败不回退）
    keyboard: true,
    // evidence: qq-official.mjs:725-731 typing -> msg_type=6 输入中提示（尽力而为）
    typing: true,
    channelId: false,
    // evidence: qq-official.mjs:819-828 streamMessage 仅 C2C 私聊且必须有 msg_id；963-975 stream 帧处理
    stream: { private: true, group: false, needsMsgId: true },
    // evidence: qq-official.mjs:870 SUPPORTED_ACTIONS(recall/delete_msg)；929-945 recallMessage 需 message_id 与 target_id
    recall: { action: 'recall', needsTarget: true },
    // evidence: qq-official.mjs:66 TEXT_CHUNK=1800 默认；766-777 文本按 1800 分块
    maxTextChars: 1800,
    segmentKinds: { image: true, sticker: true, file: true, record: true, video: true, face: false },
    notes: [
      '冻结适配器 sendMessage 固定先 texts、再 files、再 images（qq-official.mjs:738-804），行内混排需原地标签降级或有序多帧序列',
      '单媒体且无前后文本交错时可直接单帧 message:[image]（planSend 仅 images）',
      'markdown 与 keyboard 走 msg_type=2；带 keyboard 时 markdown 失败不回退（qq-official.mjs:745）',
      'maxTextChars=1800 为协议侧硬上限；配置 reply.maxChars 更小则按配置',
    ],
  },
  'acid-uds': {
    protocol: 'acid-uds',
    // evidence: acid-uds.mjs:294-300,316-333 message 段数组原样拷贝为 acidHost 段数组
    segmentMessage: true,
    inlineOrder: 'segments',
    at: 'segment',
    // evidence: acid-uds.mjs:327-330 reply_to -> 前置 reply 段 {sequence}
    quote: { mode: 'reply_seg_seq', idType: 'number' },
    // evidence: acid-uds.mjs:294-300 段透传（实现端即 OneBot 语义，支持 url/file）
    image: { url: true, base64: true, dataUri: true, path: true, encoding: 'pass' },
    // evidence: acid-uds.mjs:335-350 action 透传给 acidHost；无 upload 专用实现
    file: { sendSegment: false, uploadAction: false },
    // evidence: acid-uds.mjs:294-300 face 段透传
    face: 'segment',
    markdown: false,
    markdownFallback: false,
    keyboard: false,
    typing: false,
    channelId: false,
    // evidence: acid-uds.mjs:353-356 stream 明确回 send_result ok:false（本协议不支持流式私聊）
    stream: { private: false, group: false, needsMsgId: false },
    // evidence: acid-uds.mjs:335-350 delete_msg 动作透传
    recall: { action: 'delete_msg' },
    maxTextChars: 0,
    segmentKinds: { image: true, sticker: true, file: false, record: false, video: false, face: true },
    notes: [
      '段数组原样透传，顺序由数组保证（acid-uds.mjs:294-300）',
      'record/video 段适配器不映射，默认按文本标签降级',
      'stream 帧被适配器明确拒绝（acid-uds.mjs:353-356）',
    ],
  },
};

const UNKNOWN_TEMPLATE = {
  protocol: '',
  segmentMessage: false,
  inlineOrder: 'none',
  at: 'none',
  quote: { mode: 'none', idType: 'string' },
  image: { url: false, base64: false, dataUri: false, path: false, encoding: 'none' },
  file: { sendSegment: false, uploadAction: false },
  face: 'none',
  markdown: false,
  markdownFallback: false,
  keyboard: false,
  typing: false,
  channelId: false,
  stream: { private: false, group: false, needsMsgId: false },
  recall: { action: 'none' },
  maxTextChars: 0,
  segmentKinds: { image: false, sticker: false, file: false, record: false, video: false, face: false },
  notes: ['未知协议：翻译器只输出纯文本并降级所有特殊内容'],
};

/**
 * 取某协议的 ProtocolCapabilities（冻结对象；未知协议返回保守的纯文本能力表）。
 *
 * @param {string} protocol
 * @returns {any}
 */
export function capabilitiesFor(protocol) {
  const key = String(protocol === undefined || protocol === null ? '' : protocol).trim().toLowerCase();
  const entry = TABLE[key];
  if (entry !== undefined) return deepFreeze(JSON.parse(JSON.stringify(entry)));
  return deepFreeze({ ...JSON.parse(JSON.stringify(UNKNOWN_TEMPLATE)), protocol: key });
}

/** 已知协议列表（诊断/测试用）。 */
export function knownProtocols() {
  return Object.keys(TABLE);
}
