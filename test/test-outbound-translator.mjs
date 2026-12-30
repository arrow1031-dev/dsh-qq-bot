#!/usr/bin/env node
/**
 * 出站信封 / 能力表 / 翻译器自测：`node test/test-outbound-translator.mjs`
 *
 * 覆盖 REPORT.md §4.4：行内占位符单帧保序、qq-official 默认标签降级/可选有序多帧/单媒体单帧、
 * 转义/未绑定/失败降级、#n/FIFO、纯文本快路径逐字段等于旧 sendReply 帧、超长切条不切开媒体、
 * 引用只放首帧、卡片/流式/action 帧、气泡延迟与丢弃语义。
 */
import { createOutboundMessage, addPlaceholder, addPlaceholderBlocks } from '../lib/message/outbound/envelope.js';
import { capabilitiesFor, knownProtocols } from '../lib/message/outbound/capabilities.js';
import { compileOutbound } from '../lib/message/outbound/translator.js';
import { segmentsToContent } from '../lib/transport/adapters/satori.mjs';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const json = (v) => JSON.stringify(v);
const CFG = { reply: { maxChars: 1200, bubbleSplit: false, officialMarkdown: true, bubbleGapMinMs: 0, bubbleGapMaxMs: 0 } };
const INLINE_SOURCE = '这是一条消息a[/图片&表情包/]这是消息a的后半段';
const INLINE_TEXT = '这是一条消息a[图片&表情包]这是消息a的后半段';
const inlineEntries = () => [{ id: 'p1', label: '图片', kind: 'image', data: { file: 'base64://AAA' } }];

console.log('1. envelope：createOutboundMessage / addPlaceholder / addPlaceholderBlocks');
{
  const env = createOutboundMessage({
    to: { kind: 'group', id: 123456 },
    text: 'hi',
    reply: { messageId: 98765 },
    meta: { source: { kind: 'tool', toolName: 'qq_draw' } },
    id: 'om_test_1',
    now: 1700000000000,
  });
  check('schema/id/status/receipts', env.schema === 'qq.outbound/1' && env.id === 'om_test_1' && env.status === 'created' && json(env.receipts) === '[]');
  check('自动生成 om_ 前缀 id', /^om_/.test(createOutboundMessage({ to: { kind: 'group', id: '1' } }).id) !== false && /^om_/.test(createOutboundMessage({ to: { kind: 'group', id: '1' } }).id) === true);
  check('from 默认 bot', env.from.kind === 'bot' && env.from.id === '');
  check('to 归一化（conversation/messageType/targetId 字符串）', env.to.conversation === 'group-123456' && env.to.messageType === 'group' && env.to.targetId === '123456');
  check('reply 归一化（缺省 quote=true）', env.reply.messageId === 98765 && env.reply.quote === true);
  check('thread 默认 conversationKey 指向 to.conversation', env.thread.conversationKey === 'group-123456' && env.thread.seq === 0);
  check('meta 默认值与来源保留', env.meta.atomic === true && env.meta.markdown === true && env.meta.wantsStream === false && env.meta.source.kind === 'tool' && env.meta.source.toolName === 'qq_draw' && env.meta.createdAt === 1700000000000);
  check('content/text 缺省', env.content === null && env.text === 'hi' && json(env.placeholders) === '[]');
  const env2 = createOutboundMessage({
    to: { messageType: 'private', targetId: 999, conversation: 'private-999', channelId: 'private:999' },
    content: [{ type: 'text', text: 'x' }],
    reply: { messageId: 'm1', quote: false },
    meta: { atomic: false, markdown: false, source: { kind: 'bogus' } },
    now: 42,
  });
  check('to 兼容 messageType/targetId/channelId', env2.to.messageType === 'private' && env2.to.targetId === '999' && env2.to.channelId === 'private:999');
  check('reply quote=false 保留、非法 source.kind 回落 reply', env2.reply.quote === false && env2.meta.source.kind === 'reply');
  check('meta.atomic/markdown=false 保留', env2.meta.atomic === false && env2.meta.markdown === false);
  check('无 reply 时不带 reply 字段', !('reply' in createOutboundMessage({ to: { kind: 'private', id: '1' }, text: 'x' })));
  check('content 被复制（不与入参同引用）', env2.content !== null && env2.content[0].text === 'x');

  const env3 = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'a[/图片/]b' });
  const token1 = addPlaceholder(env3, { kind: 'image', data: { file: 'base64://A' } });
  check('addPlaceholder 返回规范 [/label/] token', token1 === '[/图片/]');
  check('addPlaceholder 分配 id/label/order', env3.placeholders.length === 1 && env3.placeholders[0].id === 'ph_1' && env3.placeholders[0].label === '图片' && env3.placeholders[0].order === 0);
  const token2 = addPlaceholder(env3, { kind: 'file', data: { name: 'a.txt', path: '/tmp/a' } });
  check('file 默认标签带文件名', token2 === '[/文件:a.txt/]' && env3.placeholders[1].id === 'ph_2' && env3.placeholders[1].order === 1);
  const token3 = addPlaceholder(env3, { id: 'custom', label: '表情包', kind: 'sticker', data: { file: 'base64://S' } });
  check('显式 id/label 保留', token3 === '[/表情包/]' && env3.placeholders[2].id === 'custom');
  addPlaceholderBlocks(env3, [{ type: 'text', text: 'x' }, { type: 'image', data: { file: 'base64://A' } }]);
  check('addPlaceholderBlocks 追加到 content', Array.isArray(env3.content) && env3.content.length === 2 && env3.content[0].text === 'x');
  addPlaceholderBlocks(env3, [{ type: 'text', text: 'head' }], 0);
  check('addPlaceholderBlocks 支持 atIndex 插入', env3.content.length === 3 && env3.content[0].text === 'head');
}

console.log('\n2. capabilitiesFor：6 协议能力快照（逐项对照冻结适配器）');
{
  const pick = (caps) => ({
    protocol: caps.protocol,
    segmentMessage: caps.segmentMessage,
    inlineOrder: caps.inlineOrder,
    at: caps.at,
    quote: caps.quote,
    image: caps.image,
    file: caps.file,
    face: caps.face,
    markdown: caps.markdown,
    markdownFallback: caps.markdownFallback,
    keyboard: caps.keyboard,
    typing: caps.typing,
    channelId: caps.channelId,
    stream: caps.stream,
    recall: caps.recall,
    maxTextChars: caps.maxTextChars,
    segmentKinds: caps.segmentKinds,
  });
  const expected = {
    onebot11: { protocol: 'onebot11', segmentMessage: true, inlineOrder: 'segments', at: 'segment', quote: { mode: 'reply_seg_id', idType: 'number' }, image: { url: true, base64: true, dataUri: true, path: true, encoding: 'pass' }, file: { sendSegment: false, uploadAction: false }, face: 'segment', markdown: false, markdownFallback: false, keyboard: false, typing: false, channelId: false, stream: { private: false, group: false, needsMsgId: false }, recall: { action: 'delete_msg' }, maxTextChars: 0, segmentKinds: { image: true, sticker: true, file: false, record: false, video: false, face: true } },
    onebot12: { protocol: 'onebot12', segmentMessage: true, inlineOrder: 'segments', at: 'segment', quote: { mode: 'reply_seg_str', idType: 'number' }, image: { url: true, base64: true, dataUri: false, path: false, encoding: 'file_id' }, file: { sendSegment: false, uploadAction: false }, face: 'none', markdown: false, markdownFallback: false, keyboard: false, typing: false, channelId: false, stream: { private: false, group: false, needsMsgId: false }, recall: { action: 'delete_msg' }, maxTextChars: 0, segmentKinds: { image: true, sticker: true, file: false, record: false, video: false, face: false } },
    satori: { protocol: 'satori', segmentMessage: true, inlineOrder: 'xml', at: 'segment', quote: { mode: 'quote_tag', idType: 'number' }, image: { url: true, base64: true, dataUri: true, path: false, encoding: 'src' }, file: { sendSegment: true, uploadAction: false }, face: 'segment', markdown: false, markdownFallback: false, keyboard: false, typing: false, channelId: true, stream: { private: false, group: false, needsMsgId: false }, recall: { action: 'delete_msg', needsChannel: true }, maxTextChars: 0, segmentKinds: { image: true, sticker: true, file: true, record: true, video: true, face: true } },
    milky: { protocol: 'milky', segmentMessage: true, inlineOrder: 'segments', at: 'segment', quote: { mode: 'reply_seg_seq', idType: 'int' }, image: { url: true, base64: true, dataUri: true, path: true, encoding: 'uri', stickerSubType: true }, file: { sendSegment: false, uploadAction: true }, face: 'segment', markdown: false, markdownFallback: false, keyboard: false, typing: false, channelId: false, stream: { private: false, group: false, needsMsgId: false }, recall: { action: 'delete_msg', needsScene: true }, maxTextChars: 0, segmentKinds: { image: true, sticker: true, file: false, record: true, video: true, face: true } },
    'qq-official': { protocol: 'qq-official', segmentMessage: true, inlineOrder: 'none', at: 'text', quote: { mode: 'msg_id', idType: 'number' }, image: { url: true, base64: true, dataUri: true, path: true, encoding: 'upload' }, file: { sendSegment: true, uploadAction: true }, face: 'text', markdown: true, markdownFallback: true, keyboard: true, typing: true, channelId: false, stream: { private: true, group: false, needsMsgId: true }, recall: { action: 'recall', needsTarget: true }, maxTextChars: 1800, segmentKinds: { image: true, sticker: true, file: true, record: true, video: true, face: false } },
    'acid-uds': { protocol: 'acid-uds', segmentMessage: true, inlineOrder: 'segments', at: 'segment', quote: { mode: 'reply_seg_seq', idType: 'number' }, image: { url: true, base64: true, dataUri: true, path: true, encoding: 'pass' }, file: { sendSegment: false, uploadAction: false }, face: 'segment', markdown: false, markdownFallback: false, keyboard: false, typing: false, channelId: false, stream: { private: false, group: false, needsMsgId: false }, recall: { action: 'delete_msg' }, maxTextChars: 0, segmentKinds: { image: true, sticker: true, file: false, record: false, video: false, face: true } },
  };
  check('knownProtocols 为 6 个协议', knownProtocols().length === 6 && ['onebot11', 'onebot12', 'satori', 'milky', 'qq-official', 'acid-uds'].every((p) => knownProtocols().includes(p)));
  for (const protocol of Object.keys(expected)) {
    const caps = capabilitiesFor(protocol);
    check(protocol + ' 能力表与冻结适配器一致', json(pick(caps)) === json(expected[protocol]), json(pick(caps)));
    check(protocol + ' notes 非空且能力对象被冻结', Array.isArray(caps.notes) && caps.notes.length > 0 && Object.isFrozen(caps) === true && Object.isFrozen(caps.image) === true);
  }
  const unknown = capabilitiesFor('mystery-proto');
  check('未知协议回退保守纯文本能力表', unknown.protocol === 'mystery-proto' && unknown.segmentMessage === false && unknown.inlineOrder === 'none' && unknown.face === 'none' && unknown.markdown === false && unknown.quote.mode === 'none' && unknown.image.url === false && unknown.stream.private === false);
  check('capabilitiesFor 对非字符串输入安全', capabilitiesFor(null).protocol === '' && capabilitiesFor(undefined).inlineOrder === 'none');
}

console.log('\n3. 行内混排：同一条 send 帧 message=[text,image,text] 保序');
{
  const segmentProtocols = [
    ['onebot11', { file: 'base64://AAA' }],
    ['onebot12', { file: 'base64://AAA' }],
    ['milky', { file: 'base64://AAA' }],
    ['acid-uds', { file: 'base64://AAA' }],
    ['satori', { file: 'data:image/png;base64,AAA' }],
  ];
  for (const [protocol, expectedImage] of segmentProtocols) {
    const env = createOutboundMessage({
      to: { kind: 'group', id: '123456' },
      text: INLINE_SOURCE,
      placeholders: inlineEntries(),
      reply: { messageId: 98765, quote: true },
    });
    const plan = compileOutbound(env, { protocol, config: CFG });
    const frame = plan.frames[0];
    check(protocol + ' 单帧 send（不拆成文本一条+图片一条）', plan.status === 'compiled' && plan.parts.length === 1 && plan.frames.length === 1 && frame.type === 'send' && frame.message_type === 'group' && frame.target_id === '123456');
    check(protocol + ' message 段数与顺序精确 text,image,text', Array.isArray(frame.message) && frame.message.length === 3 && frame.message.map((s) => s.type).join(',') === 'text,image,text', json(frame && frame.message));
    check(protocol + ' 前后文本与图片数据精确', frame.message[0].data.text === '这是一条消息a' && frame.message[2].data.text === '这是消息a的后半段' && json(frame.message[1].data) === json(expectedImage));
    check(protocol + ' text 兜底保留原占位标签、reply_to 取 idValue', frame.text === INLINE_TEXT && frame.reply_to === 98765);
    check(protocol + ' 无降级、echo 按信封编号', plan.degradations.length === 0 && plan.parts[0].echo === 'qqo-' + env.id + '-0');
    if (protocol === 'satori') {
      const xml = segmentsToContent(frame.message);
      check('satori 单串 content 顺序断言', xml === '这是一条消息a<img src="data:image/png;base64,AAA"/>这是消息a的后半段', xml);
    }
  }
  const envSticker = createOutboundMessage({
    to: { kind: 'group', id: '123456' },
    text: '晚安[/表情包/]',
    placeholders: [{ kind: 'sticker', label: '表情包', data: { file: 'base64://S' } }],
  });
  const planMilky = compileOutbound(envSticker, { protocol: 'milky', config: CFG });
  const stickerSeg = planMilky.frames[0].message[1];
  check('milky 表情包条目走 image 段 + sub_type=sticker', stickerSeg.type === 'image' && stickerSeg.data.sub_type === 'sticker' && stickerSeg.data.file === 'base64://S');
  const plan11 = compileOutbound(envSticker, { protocol: 'onebot11', config: CFG });
  check('onebot11 表情包条目仍走 image 段（无 sticker 类型）', plan11.frames[0].message[1].type === 'image' && plan11.frames[0].message[1].data.file === 'base64://S');
}

console.log('\n4. qq-official：默认原地标签降级 / 可选有序多帧 / 单媒体单帧');
{
  const env = createOutboundMessage({
    to: { kind: 'group', id: '123456' },
    text: INLINE_SOURCE,
    placeholders: inlineEntries(),
    reply: { messageId: 98765, quote: true },
  });
  const plan = compileOutbound(env, { protocol: 'qq-official', config: CFG });
  const frame = plan.frames[0];
  check('默认：单帧纯文本消息', plan.status === 'compiled' && plan.parts.length === 1 && frame.type === 'send' && frame.message_type === 'group' && frame.target_id === '123456');
  check('默认：text/markdown/markdown_fallback_text 保留原标签顺序', frame.text === INLINE_TEXT && frame.markdown === INLINE_TEXT && frame.markdown_fallback_text === INLINE_TEXT);
  check('默认：不带 message 字段、引用仍生效', !('message' in frame) && frame.reply_to === 98765);
  check('默认：degraded=text_label 且 degradations 1 条', plan.degraded === 'text_label' && plan.degradations.length === 1 && plan.degradations[0].from === 'inline_image' && plan.degradations[0].to === 'text_label' && plan.degradations[0].protocol === 'qq-official' && /qq-official/.test(plan.degradations[0].reason));

  const envNoMd = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: INLINE_SOURCE, placeholders: inlineEntries() });
  const planNoMd = compileOutbound(envNoMd, { protocol: 'qq-official', config: { reply: { maxChars: 1200, officialMarkdown: false } } });
  check('关闭官方 markdown 时不带 markdown 字段', !('markdown' in planNoMd.frames[0]) && !('markdown_fallback_text' in planNoMd.frames[0]) && planNoMd.frames[0].text === INLINE_TEXT);

  const envSeq = createOutboundMessage({
    to: { kind: 'group', id: '123456' },
    text: INLINE_SOURCE,
    placeholders: inlineEntries(),
    reply: { messageId: 98765, quote: true },
    meta: { atomic: false },
  });
  const planSeq = compileOutbound(envSeq, { protocol: 'qq-official', config: CFG });
  const seq = planSeq.frames;
  check('atomic:false → 同信封有序多帧（3 帧）', planSeq.parts.length === 3 && planSeq.frames.length === 3);
  check('有序多帧 frame0 为前文本', seq[0].type === 'send' && seq[0].text === '这是一条消息a' && seq[0].message_type === 'group' && seq[0].target_id === '123456' && seq[0].reply_to === 98765);
  check('有序多帧 frame1 为单媒体 message:[image]', Array.isArray(seq[1].message) && seq[1].message.length === 1 && seq[1].message[0].type === 'image' && seq[1].message[0].data.file === 'base64://AAA' && seq[1].reply_to === undefined);
  check('有序多帧 frame2 为后文本且只有首帧带引用', seq[2].text === '这是消息a的后半段' && seq[2].reply_to === undefined && ('message' in seq[2]) === false);
  check('有序多帧标 degraded=inline_sequence', planSeq.degraded === 'inline_sequence' && planSeq.degradations.some((d) => d.from === 'inline_image' && d.to === 'sequence'));
  check('有序多帧每帧独立 echo', planSeq.parts.map((p, i) => p.echo === 'qqo-' + envSeq.id + '-' + i).every(Boolean));

  const envSeqFlag = createOutboundMessage({
    to: { kind: 'group', id: '123456' },
    text: INLINE_SOURCE,
    placeholders: inlineEntries(),
    meta: { inlineOrder: 'sequence' },
  });
  const planSeqFlag = compileOutbound(envSeqFlag, { protocol: 'qq-official', config: CFG });
  check('meta.inlineOrder=sequence 同样产 3 帧并标 degraded', planSeqFlag.parts.length === 3 && planSeqFlag.degraded === 'inline_sequence');

  const envSingle = createOutboundMessage({ to: { kind: 'group', id: 'openid-1' }, content: [{ type: 'image', data: { file: 'base64://ONE' } }] });
  const planSingle = compileOutbound(envSingle, { protocol: 'qq-official', config: CFG });
  check('单媒体无前后文本 → 单帧 message:[image]', planSingle.parts.length === 1 && planSingle.frames[0].message.length === 1 && planSingle.frames[0].message[0].data.file === 'base64://ONE');
  check('单媒体无降级、content 源不额外传 text', planSingle.degradations.length === 0 && planSingle.degraded === undefined && ('text' in planSingle.frames[0]) === false);
  const envSingleInline = createOutboundMessage({ to: { kind: 'group', id: 'openid-2' }, text: '[/图片/]', placeholders: inlineEntries() });
  const planSingleInline = compileOutbound(envSingleInline, { protocol: 'qq-official', config: CFG });
  check('行内单媒体占位符也走单帧 message:[image]', planSingleInline.parts.length === 1 && planSingleInline.frames[0].message.length === 1 && planSingleInline.degradations.length === 0 && planSingleInline.frames[0].text === '[图片]');
  const envStickerOnly = createOutboundMessage({ to: { kind: 'private', id: 'openid-3' }, content: [{ type: 'sticker', data: { file: 'base64://S' } }] });
  const planStickerOnly = compileOutbound(envStickerOnly, { protocol: 'qq-official', config: CFG });
  check('qq-official 纯 sticker 单帧 message:[image]', planStickerOnly.frames[0].message.length === 1 && planStickerOnly.frames[0].message[0].type === 'image' && planStickerOnly.frames[0].message[0].data.file === 'base64://S');
}

console.log('\n5. 转义 / 未绑定 / 失败条目原地 alt 降级（绝不抛错）');
{
  const envEsc = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '字面 \\[/图片/] 和 [1/2]', placeholders: inlineEntries() });
  const planEsc = compileOutbound(envEsc, { protocol: 'onebot11', config: CFG });
  check('转义 \\[/图片/] 不绑定，纯文本快路径输出原文（去反斜杠）', planEsc.parts.length === 1 && planEsc.frames[0].text === '字面 [/图片/] 和 [1/2]' && !('message' in planEsc.frames[0]) && planEsc.degradations.length === 0);
  const envUnknown = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '普通 [图片] 未知 [1/2]' });
  const planUnknown = compileOutbound(envUnknown, { protocol: 'onebot11', config: CFG });
  check('无条目表时旧 [图片]/[1/2] 按字面保留为纯文本', planUnknown.frames[0].text === '普通 [图片] 未知 [1/2]' && !('message' in planUnknown.frames[0]) && planUnknown.degradations.length === 0);
  const envNoMatch = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '[/图片/]', placeholders: [{ kind: 'file', data: { path: '/tmp/a' } }] });
  const planNoMatch = compileOutbound(envNoMatch, { protocol: 'onebot11', config: CFG });
  check('有条目但无同类时丢弃 token（不抛错、无降级）', planNoMatch.status === 'dropped' && planNoMatch.frames.length === 0 && planNoMatch.degradations.length === 0);
  const envFail = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '前[/图片/]后', placeholders: [{ id: 'bad', kind: 'image', data: {} }] });
  const planFail = compileOutbound(envFail, { protocol: 'onebot11', config: CFG });
  check('失败条目原位 alt 文本且不抛错', planFail.status === 'compiled' && planFail.frames[0].text === '前[图片]后' && !('message' in planFail.frames[0]));
  check('失败降级记录带 protocol/placeholderId', planFail.degradations.length === 1 && planFail.degradations[0].protocol === 'onebot11' && planFail.degradations[0].placeholderId === 'bad' && planFail.degradations[0].from === 'image');
  const envAlt = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '前[/图片/]后', placeholders: [{ kind: 'image', data: {}, alt: '[图丢了]' }] });
  const planAlt = compileOutbound(envAlt, { protocol: 'onebot11', config: CFG });
  check('自定义 alt 在原位置生效', planAlt.frames[0].text === '前[图丢了]后');
  const envCapsFail = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'A[/图片/]B', placeholders: [{ kind: 'image', data: { file: '/tmp/a.png' } }] });
  const planCapsFail = compileOutbound(envCapsFail, { protocol: 'onebot12', config: CFG });
  check('协议不支持的数据源原地降级为文本而非丢消息', planCapsFail.parts.length === 1 && planCapsFail.frames[0].text === 'A[图片]B' && !('message' in planCapsFail.frames[0]) && planCapsFail.degradations.some((d) => d.from === 'image' && d.to === 'text_label'));
}

console.log('\n6. #n / FIFO 端到端绑定');
{
  const entries = [
    { id: 'p1', label: '图片', kind: 'image', data: { file: 'base64://A' } },
    { id: 'p2', label: '图片', kind: 'image', data: { file: 'base64://B' } },
  ];
  const envN = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'A[/图片#2/]B', placeholders: entries });
  const planN = compileOutbound(envN, { protocol: 'onebot11', config: CFG });
  check('#2 绑定第二个条目并原位置入', planN.frames[0].message.map((s) => s.type).join(',') === 'text,image,text' && planN.frames[0].message[1].data.file === 'base64://B');
  const envFifo = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '[/图片/][/图片/]', placeholders: entries });
  const planFifo = compileOutbound(envFifo, { protocol: 'onebot11', config: CFG });
  check('FIFO 两张图各自消费一次同帧保序', planFifo.frames[0].message.map((s) => s.type).join(',') === 'image,image' && planFifo.frames[0].message[0].data.file === 'base64://A' && planFifo.frames[0].message[1].data.file === 'base64://B');
  const envDup = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '[/图片/][/图片/][/图片/]', placeholders: entries });
  const planDup = compileOutbound(envDup, { protocol: 'onebot11', config: CFG });
  check('第三次重复标签丢弃 token，不留下字面段', planDup.frames[0].message.map((s) => s.type).join(',') === 'image,image' && planDup.frames[0].text === '[图片][图片]');
}

console.log('\n7. 纯文本快路径：与旧 sendReply 帧逐字段一致（不新增 message 字段）');
{
  const env = createOutboundMessage({ to: { kind: 'group', id: '123456' }, text: 'hello', reply: { messageId: 98765, quote: true } });
  const plan = compileOutbound(env, { protocol: 'onebot11', config: CFG });
  const expected = { type: 'send', message_type: 'group', target_id: '123456', text: 'hello', reply_to: 98765 };
  check('onebot11 群聊引用帧与 sendReply 逐字段相等', json(plan.frames[0]) === json(expected), json(plan.frames[0]));
  check('快路径只有单帧、无 message 字段、kind=text', plan.parts.length === 1 && plan.parts[0].kind === 'text' && !('message' in plan.frames[0]));

  const envNoQuote = createOutboundMessage({ to: { kind: 'group', id: '123456' }, text: 'hello', reply: { messageId: 98765, quote: false } });
  check('group + quote=false 不带 reply_to', json(compileOutbound(envNoQuote, { protocol: 'onebot11', config: CFG }).frames[0]) === json({ type: 'send', message_type: 'group', target_id: '123456', text: 'hello' }));
  const envPrivate = createOutboundMessage({ to: { kind: 'private', id: '88888' }, text: 'hello', reply: { messageId: 98765, quote: true } });
  check('私聊即使 quote=true 也不带 reply_to', json(compileOutbound(envPrivate, { protocol: 'onebot11', config: CFG }).frames[0]) === json({ type: 'send', message_type: 'private', target_id: '88888', text: 'hello' }));

  const envQq = createOutboundMessage({ to: { kind: 'group', id: '123456' }, text: 'hello', reply: { messageId: 98765, quote: true } });
  const expectedQq = { type: 'send', message_type: 'group', target_id: '123456', text: 'hello', markdown: 'hello', markdown_fallback_text: 'hello', reply_to: 98765 };
  check('qq-official 快路径带 markdown + 回退正文，与 sendReply 一致', json(compileOutbound(envQq, { protocol: 'qq-official', config: CFG }).frames[0]) === json(expectedQq), json(compileOutbound(envQq, { protocol: 'qq-official', config: CFG }).frames[0]));
  const planQqOff = compileOutbound(envQq, { protocol: 'qq-official', config: { reply: { maxChars: 1200, bubbleSplit: false, officialMarkdown: false } } });
  check('qq-official officialMarkdown=false 不带 markdown 字段', json(planQqOff.frames[0]) === json({ type: 'send', message_type: 'group', target_id: '123456', text: 'hello', reply_to: 98765 }));
  const envQqMeta = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'hello', meta: { markdown: false } });
  check('meta.markdown=false 关闭 markdown', !('markdown' in compileOutbound(envQqMeta, { protocol: 'qq-official', config: CFG }).frames[0]));
  const env11Md = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'hello' });
  check('非官方协议即使 officialMarkdown=true 也不带 markdown 字段', json(compileOutbound(env11Md, { protocol: 'onebot11', config: CFG }).frames[0]) === json({ type: 'send', message_type: 'group', target_id: '1', text: 'hello' }));

  const envStrId = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'hi', reply: { messageId: '98765', quote: true } });
  check('数字字符串 message_id 转 number（idValue 口径）', compileOutbound(envStrId, { protocol: 'onebot11', config: CFG }).frames[0].reply_to === 98765);
  const envAlphaId = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'hi', reply: { messageId: 'ROBOT1.0_x', quote: true } });
  check('非数字 message_id 保持字符串', compileOutbound(envAlphaId, { protocol: 'onebot11', config: CFG }).frames[0].reply_to === 'ROBOT1.0_x');
  const envMilkyAlpha = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'hi', reply: { messageId: 'MSG1', quote: true } });
  const planMilkyAlpha = compileOutbound(envMilkyAlpha, { protocol: 'milky', config: CFG });
  check('milky 非整数 reply id 丢弃引用并记降级', planMilkyAlpha.frames[0].reply_to === undefined && planMilkyAlpha.degradations.some((d) => d.from === 'quote' && d.to === 'dropped'));
  const envMilkyNum = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'hi', reply: { messageId: '98765', quote: true } });
  check('milky 数字 reply id 输出整数', compileOutbound(envMilkyNum, { protocol: 'milky', config: CFG }).frames[0].reply_to === 98765);

  const long = '一'.repeat(25);
  const envLong = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: long, reply: { messageId: 5, quote: true } });
  const planLong = compileOutbound(envLong, { protocol: 'onebot11', config: { reply: { maxChars: 10, bubbleSplit: false } } });
  check('超长纯文本按 maxChars 分条', planLong.parts.length === 3 && planLong.frames.every((f) => f.text.length <= 10) && planLong.frames.map((f) => f.text).join('') === long);
  check('分条时 reply_to 只在首帧', planLong.frames[0].reply_to === 5 && planLong.frames[1].reply_to === undefined && planLong.frames[2].reply_to === undefined && planLong.frames.every((f) => !('message' in f)));
}

console.log('\n8. 气泡拆分与延迟入队（纯文本才拆，占位符消息不拆）');
{
  const envBubble = createOutboundMessage({
    to: { kind: 'group', id: '1' },
    text: '第一句\n\n第二句',
    reply: { messageId: 98765, quote: true },
  });
  const cfgBubble = { reply: { maxChars: 1200, bubbleSplit: true, bubbleGapMinMs: 100, bubbleGapMaxMs: 100, officialMarkdown: true } };
  const plan = compileOutbound(envBubble, { protocol: 'onebot11', config: cfgBubble, random: () => 0 });
  check('两段短句拆成两个气泡', plan.parts.length === 2 && plan.frames[0].text === '第一句' && plan.frames[1].text === '第二句');
  check('首气泡带引用、后续气泡不带', plan.frames[0].reply_to === 98765 && plan.frames[1].reply_to === undefined);
  check('后续气泡带 scheduledDelayMs（首气泡无）', plan.parts[0].scheduledDelayMs === undefined && plan.parts[1].scheduledDelayMs === 100);
  const planRand = compileOutbound(envBubble, { protocol: 'onebot11', config: { reply: { maxChars: 1200, bubbleSplit: true, bubbleGapMinMs: 10, bubbleGapMaxMs: 20 } }, random: () => 0.5 });
  check('气泡间隔按 [min,max] 随机并向下取整', planRand.parts[1].scheduledDelayMs === 15, String(planRand.parts[1].scheduledDelayMs));
  const planOff = compileOutbound(envBubble, { protocol: 'onebot11', config: { reply: { maxChars: 1200, bubbleSplit: false } } });
  check('bubbleSplit=false 不拆气泡', planOff.parts.length === 1 && planOff.frames[0].text === '第一句\n\n第二句' && planOff.parts[0].scheduledDelayMs === undefined);
  const envSplitOff = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '第一句\n\n第二句', split: { bubbles: false } });
  check('envelope.split.bubbles=false 覆盖配置', compileOutbound(envSplitOff, { protocol: 'onebot11', config: cfgBubble, random: () => 0 }).parts.length === 1);
  const envPlaceholderBubble = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '图[/图片/]\n\n第二句', placeholders: [{ kind: 'image', data: { file: 'base64://A' } }] });
  const planPh = compileOutbound(envPlaceholderBubble, { protocol: 'onebot11', config: cfgBubble, random: () => 0 });
  check('含占位符的消息不拆气泡，走单条混排帧', planPh.parts.length === 1 && planPh.frames[0].message.map((s) => s.type).join(',') === 'text,image,text' && planPh.frames[0].text === '图[图片]\n\n第二句');
}

console.log('\n9. 富内容超长切条：不切开媒体/占位符、引用只放首帧');
{
  const text = '甲'.repeat(30) + '[/图片/]' + '乙'.repeat(30);
  const fallbackText = '甲'.repeat(30) + '[图片]' + '乙'.repeat(30);
  const env = createOutboundMessage({
    to: { kind: 'group', id: '1' },
    text,
    placeholders: [{ id: 'p1', label: '图片', kind: 'image', data: { file: 'base64://M' } }],
    reply: { messageId: 77, quote: true },
  });
  const plan = compileOutbound(env, { protocol: 'onebot11', config: { reply: { maxChars: 20, bubbleSplit: true } } });
  check('切出多帧', plan.frames.length >= 3, 'n=' + plan.frames.length);
  check('帧文本拼回等于降级标签原文（顺序无损）', plan.frames.map((f) => f.text).join('') === fallbackText, json(plan.frames.map((f) => f.text)));
  const mediaFrames = plan.frames.filter((f) => Array.isArray(f.message) && f.message.some((s) => s.type === 'image'));
  check('媒体只出现在一帧且为原子段', mediaFrames.length === 1 && mediaFrames[0].message.filter((s) => s.type === 'image').length === 1 && mediaFrames[0].message.find((s) => s.type === 'image').data.file === 'base64://M');
  check('引用只放首帧', plan.frames[0].reply_to === 77 && plan.frames.slice(1).every((f) => f.reply_to === undefined));
  check('纯文本帧不带 message 字段', plan.frames.filter((f) => !('message' in f)).every((f) => typeof f.text === 'string' && f.text.length <= 20));
  check('多帧共享同一信封 echo 前缀且序号递增', plan.parts.every((p, i) => p.echo === 'qqo-' + env.id + '-' + i));
  check('富内容帧 placeholderKinds 记录了 image', plan.parts.some((p) => Array.isArray(p.placeholderKinds) && p.placeholderKinds.includes('image')));
}

console.log('\n10. 引用占位符 [/引用:id/] 与 reply 规则');
{
  const env = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '你好[/引用:98765/]', placeholders: [{ kind: 'quote' }] });
  const plan = compileOutbound(env, { protocol: 'onebot11', config: CFG });
  check('[/引用:98765/] 填 frame.reply_to 且不进正文', plan.frames.length === 1 && plan.frames[0].text === '你好' && plan.frames[0].reply_to === 98765 && !('message' in plan.frames[0]));
  check('[/引用/] 不产生降级记录', plan.degradations.length === 0);
  const envQuoteOnly = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '[/引用:1/]', placeholders: [{ kind: 'quote' }] });
  const planQuoteOnly = compileOutbound(envQuoteOnly, { protocol: 'onebot11', config: CFG });
  check('只有引用没有正文 → dropped', planQuoteOnly.status === 'dropped' && planQuoteOnly.frames.length === 0);
  const envQuotePrivate = createOutboundMessage({ to: { kind: 'private', id: '2' }, text: '你好[/引用:98765/]', placeholders: [{ kind: 'quote' }] });
  const planQuotePrivate = compileOutbound(envQuotePrivate, { protocol: 'onebot11', config: CFG });
  check('私聊引用遵循旧规则不带 reply_to', planQuotePrivate.frames[0].reply_to === undefined && planQuotePrivate.frames[0].text === '你好');
  const envQuoteMixed = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '看[/引用:5/][/图片/]', placeholders: [{ kind: 'quote' }, { kind: 'image', data: { file: 'base64://Q', url: 'https://x/q.png' } }] });
  const planQuoteMixed = compileOutbound(envQuoteMixed, { protocol: 'onebot11', config: CFG });
  check('引用+媒体混排：引用仅首帧生效、媒体仍在 message', planQuoteMixed.parts.length === 1 && planQuoteMixed.frames[0].reply_to === 5 && planQuoteMixed.frames[0].message.map((s) => s.type).join(',') === 'text,image');
}

console.log('\n11. 卡片（card）块：官方 markdown+keyboard / 其它协议纯文本降级');
{
  const envCard = createOutboundMessage({
    to: { kind: 'private', id: 'openid-1' },
    content: [{ type: 'card', data: { markdown: '# 标题', plainText: '标题', keyboard: { rows: [] }, fallbackText: '标题' } }],
  });
  const planQq = compileOutbound(envCard, { protocol: 'qq-official', config: CFG });
  const frame = planQq.frames[0];
  check('qq-official 卡片单帧带 text/markdown/keyboard', planQq.parts.length === 1 && frame.type === 'send' && frame.message_type === 'private' && frame.target_id === 'openid-1' && frame.text === '标题' && frame.markdown === '# 标题' && json(frame.keyboard) === json({ rows: [] }));
  check('带 keyboard 的卡片不带 markdown_fallback_text', !('markdown_fallback_text' in frame) && !('message' in frame) && planQq.degradations.length === 0);
  const envCardNoKb = createOutboundMessage({ to: { kind: 'private', id: 'openid-1' }, content: [{ type: 'card', data: { markdown: '# md', plainText: 'md' } }] });
  const planNoKb = compileOutbound(envCardNoKb, { protocol: 'qq-official', config: CFG });
  check('无 keyboard 卡片带 markdown_fallback_text', planNoKb.frames[0].markdown === '# md' && planNoKb.frames[0].markdown_fallback_text === 'md' && !('keyboard' in planNoKb.frames[0]));
  const envCard11 = createOutboundMessage({ to: { kind: 'private', id: '1' }, content: [{ type: 'card', data: { markdown: '# 标题', plainText: '标题', keyboard: { rows: [] } } }] });
  const plan11 = compileOutbound(envCard11, { protocol: 'onebot11', config: CFG });
  check('非官方卡片降级为纯文本帧', plan11.frames[0].text === '标题' && !('markdown' in plan11.frames[0]) && !('keyboard' in plan11.frames[0]));
  check('卡片降级记入 degradations', plan11.degradations.some((d) => d.from === 'card' && d.to === 'text'));
}

console.log('\n12. 流式（仅 qq-official 私聊 + msg_id + 纯文本）');
{
  const envStream = createOutboundMessage({ to: { kind: 'private', id: 'u1' }, text: 'hi', reply: { messageId: 'MSG1', quote: false }, meta: { wantsStream: true } });
  const plan = compileOutbound(envStream, { protocol: 'qq-official', config: CFG });
  const expected = { type: 'stream', message_type: 'private', target_id: 'u1', msg_id: 'MSG1', text: 'hi', done: true };
  check('wantsStream 纯文本私聊 → stream 帧', plan.parts.length === 1 && plan.parts[0].kind === 'stream' && json(plan.frames[0]) === json(expected), json(plan.frames[0]));
  const planGroup = compileOutbound(createOutboundMessage({ to: { kind: 'group', id: 'g1' }, text: 'hi', reply: { messageId: 'MSG1' }, meta: { wantsStream: true } }), { protocol: 'qq-official', config: CFG });
  check('群聊不发 stream（退普通 send）', planGroup.frames[0].type === 'send' && planGroup.frames[0].reply_to === 'MSG1');
  const planNoId = compileOutbound(createOutboundMessage({ to: { kind: 'private', id: 'u1' }, text: 'hi', meta: { wantsStream: true } }), { protocol: 'qq-official', config: CFG });
  check('缺 msg_id 不发 stream', planNoId.frames[0].type === 'send' && planNoId.frames[0].text === 'hi');
  const planNoWant = compileOutbound(createOutboundMessage({ to: { kind: 'private', id: 'u1' }, text: 'hi', reply: { messageId: 'MSG1' } }), { protocol: 'qq-official', config: CFG });
  check('未要求流式不发 stream', planNoWant.frames[0].type === 'send' && planNoWant.frames[0].text === 'hi');
  const planOther = compileOutbound(createOutboundMessage({ to: { kind: 'private', id: 'u1' }, text: 'hi', reply: { messageId: 'MSG1' }, meta: { wantsStream: true } }), { protocol: 'onebot11', config: CFG });
  check('非官方协议不发 stream', planOther.frames[0].type === 'send' && planOther.frames[0].text === 'hi');
  const planMedia = compileOutbound(createOutboundMessage({ to: { kind: 'private', id: 'u1' }, text: 'hi[/图片/]', placeholders: [{ kind: 'image', data: { file: 'base64://A' } }], reply: { messageId: 'MSG1' }, meta: { wantsStream: true } }), { protocol: 'qq-official', config: CFG });
  check('含媒体占位符自动关闭 stream', planMedia.frames.every((f) => f.type === 'send') && planMedia.degraded === 'text_label');
  const planAt = compileOutbound(createOutboundMessage({ to: { kind: 'private', id: 'u1' }, text: 'hi[/@123/]', placeholders: [{ kind: 'at' }], reply: { messageId: 'MSG1' }, meta: { wantsStream: true } }), { protocol: 'qq-official', config: CFG });
  check('含 @ 占位符自动关闭 stream', planAt.frames.every((f) => f.type === 'send') && planAt.frames[0].text === 'hi@123 ');
}

console.log('\n13. action 帧（显式 upload 投递）与文件块');
{
  const envAct = createOutboundMessage({ to: { kind: 'private', id: 'openid-1' }, content: [{ type: 'file', data: { path: '/tmp/a.zip', name: 'a.zip', delivery: 'action' } }] });
  const planAct = compileOutbound(envAct, { protocol: 'qq-official', config: CFG });
  const expected = { type: 'action', action: 'upload_private_file', params: { user_id: 'openid-1', file: '/tmp/a.zip', name: 'a.zip' } };
  check('qq-official 私聊显式 action 输出 upload_private_file 帧', planAct.parts.length === 1 && planAct.parts[0].kind === 'action' && json(planAct.frames[0]) === json(expected), json(planAct.frames[0]));
  const envActGroup = createOutboundMessage({ to: { kind: 'group', id: 'g1' }, content: [{ type: 'file', data: { path: '/tmp/a.zip', name: 'a.zip', delivery: 'action' } }] });
  const planActGroup = compileOutbound(envActGroup, { protocol: 'qq-official', config: CFG });
  check('qq-official 群聊 action 输出 upload_group_file', planActGroup.frames[0].action === 'upload_group_file' && planActGroup.frames[0].params.group_id === 'g1');
  const envAct11 = createOutboundMessage({ to: { kind: 'private', id: '1' }, content: [{ type: 'file', data: { path: '/tmp/a.zip', name: 'a.zip', delivery: 'action' } }] });
  const planAct11 = compileOutbound(envAct11, { protocol: 'onebot11', config: CFG });
  check('不支持 upload 的协议降级为文件标签文本', planAct11.frames[0].type === 'send' && planAct11.frames[0].text === '[文件:a.zip]' && planAct11.degradations.some((d) => d.from === 'file'));
  const envFileSend = createOutboundMessage({ to: { kind: 'group', id: 'g1' }, content: [{ type: 'file', data: { path: '/tmp/a.zip', name: 'a.zip' } }] });
  const planFileSend = compileOutbound(envFileSend, { protocol: 'qq-official', config: CFG });
  check('qq-official 普通文件块走 send 帧 message:[file]', Array.isArray(planFileSend.frames[0].message) && planFileSend.frames[0].message.length === 1 && planFileSend.frames[0].message[0].type === 'file' && planFileSend.frames[0].message[0].data.file === '/tmp/a.zip');
}

console.log('\n14. channel_id / typing 与丢弃语义');
{
  const envChan = createOutboundMessage({ to: { kind: 'group', id: '123', channelId: 'group:123' }, text: 'hi' });
  check('satori 透传 channel_id', compileOutbound(envChan, { protocol: 'satori', config: CFG }).frames[0].channel_id === 'group:123');
  check('非 channelId 协议忽略 channel_id', !('channel_id' in compileOutbound(envChan, { protocol: 'onebot11', config: CFG }).frames[0]));
  const envTyping = createOutboundMessage({ to: { kind: 'private', id: 'u1' }, text: 'hi', meta: { typing: true } });
  check('qq-official meta.typing 透传 typing=true', compileOutbound(envTyping, { protocol: 'qq-official', config: CFG }).frames[0].typing === true);
  check('非 typing 协议/未开启不加 typing 字段', !('typing' in compileOutbound(envTyping, { protocol: 'onebot11', config: CFG }).frames[0]) && !('typing' in compileOutbound(createOutboundMessage({ to: { kind: 'private', id: 'u1' }, text: 'hi' }), { protocol: 'qq-official', config: CFG }).frames[0]));

  check('null 信封 → dropped', compileOutbound(null, {}).status === 'dropped' && compileOutbound(null, {}).frames.length === 0);
  const noTarget = createOutboundMessage({ text: 'hi' });
  const planNoTarget = compileOutbound(noTarget, { protocol: 'onebot11', config: CFG });
  check('缺目标 → dropped 且 notes 说明', planNoTarget.status === 'dropped' && planNoTarget.notes.includes('missing target'));
  const emptyText = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '' });
  const planEmpty = compileOutbound(emptyText, { protocol: 'onebot11', config: CFG });
  check('空文本 → dropped', planEmpty.status === 'dropped' && planEmpty.notes.includes('empty message'));
  const emptyContent = createOutboundMessage({ to: { kind: 'group', id: '1' }, content: [] });
  check('空 content → dropped', compileOutbound(emptyContent, { protocol: 'onebot11', config: CFG }).status === 'dropped');
  const droppedPlan = compileOutbound(null, {});
  check('Plan 字段齐全（frames/degradations/notes 均为数组）', Array.isArray(droppedPlan.parts) && Array.isArray(droppedPlan.frames) && Array.isArray(droppedPlan.degradations) && Array.isArray(droppedPlan.notes));
}

console.log('\n15. [/br/] 分气泡占位符（独立 send 帧 / 延迟元数据 / 与媒体混排 / 协议降级）');
{
  const cfgGap = { reply: { maxChars: 1200, bubbleSplit: false, officialMarkdown: true, bubbleGapMinMs: 100, bubbleGapMaxMs: 100 } };
  const three = compileOutbound(createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '消息1[/br/]\n消息2[/br/]\n消息3' }), { protocol: 'onebot11', config: CFG });
  check('[/br/] 切成 3 条独立 send 帧且顺序正确', three.parts.length === 3 && three.frames.map((f) => f.text).join('|') === '消息1|消息2|消息3' && three.frames.every((f) => f.type === 'send' && !('message' in f)));
  check('切分后无空消息、无 [/br/] 残留', three.frames.every((f) => f.text !== '' && f.text.includes('[/br/]') === false));
  check('切分语义记入 degradations/notes', three.degradations.some((d) => d.from === 'split_placeholder' && d.to === 'messages' && d.count === 3) && three.notes.includes('explicit_split:3'));
  check('配置 gap=0 时无延迟（首条无 scheduledDelayMs）', three.parts[0].scheduledDelayMs === undefined && three.parts[1].scheduledDelayMs === 0 && three.parts[2].scheduledDelayMs === 0);
  const gapPlan = compileOutbound(createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '消息1[/br/]\n消息2[/br/]\n消息3' }), { protocol: 'onebot11', config: cfgGap, random: () => 0 });
  check('消息间延迟按 bubbleGapMin/Max 累积', gapPlan.parts[0].scheduledDelayMs === undefined && gapPlan.parts[1].scheduledDelayMs === 100 && gapPlan.parts[2].scheduledDelayMs === 200, json(gapPlan.parts.map((p) => p.scheduledDelayMs)));
  const values = [0, 0.5];
  const randPlan = compileOutbound(createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '一[/br/]\n二[/br/]\n三' }), { protocol: 'onebot11', config: { reply: { maxChars: 1200, bubbleSplit: false, bubbleGapMinMs: 10, bubbleGapMaxMs: 20 } }, random: () => values.shift() });
  check('每段间隔各自随机取值并累积', randPlan.parts[1].scheduledDelayMs === 10 && randPlan.parts[2].scheduledDelayMs === 25, json(randPlan.parts.map((p) => p.scheduledDelayMs)));
  const swapPlan = compileOutbound(createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '一[/br/]\n二' }), { protocol: 'onebot11', config: { reply: { maxChars: 1200, bubbleSplit: false, bubbleGapMinMs: 30, bubbleGapMaxMs: 10 } }, random: () => 0 });
  check('min/max 写反时交换', swapPlan.parts[1].scheduledDelayMs === 10);
  const cfgBubble = { reply: { maxChars: 1200, bubbleSplit: true, officialMarkdown: true, bubbleGapMinMs: 100, bubbleGapMaxMs: 100 } };
  const explicit = compileOutbound(createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '第一句\n\n第二句[/br/]\n第三句\n\n第四句' }), { protocol: 'onebot11', config: cfgBubble, random: () => 0 });
  check('显式 [/br/] 不受 bubbleSplit 影响且不再套自动气泡拆分', explicit.parts.length === 2 && explicit.frames[0].text === '第一句\n\n第二句' && explicit.frames[1].text === '第三句\n\n第四句');
  check('显式切分消息间仍按 gap 延迟', explicit.parts[1].scheduledDelayMs === 100);
}

console.log('\n16. [/br/] 空段丢弃 / 行中可用 / 转义');
{
  const cases = [
    ['消息1[/br/]\n', ['消息1']],
    ['消息1[/br/][/br/]\n消息2', ['消息1', '消息2']],
    ['消息1[/br/]\n[/br/]\n消息2', ['消息1', '消息2']],
    ['消息1[/br/]\n   \n[/br/]\n消息2', ['消息1', '消息2']],
    ['消息1[/br/]   \n消息2', ['消息1', '消息2']],
  ];
  for (const [text, expected] of cases) {
    const plan = compileOutbound(createOutboundMessage({ to: { kind: 'group', id: '1' }, text }), { protocol: 'onebot11', config: CFG });
    check('空段丢弃：' + JSON.stringify(text), plan.parts.length === expected.length && plan.frames.map((f) => f.text).join('|') === expected.join('|'), json(plan.frames.map((f) => f.text)));
  }
  const only = compileOutbound(createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '[/br/]\n[/br/]' }), { protocol: 'onebot11', config: CFG });
  check('只有切分标记 → dropped', only.status === 'dropped' && only.parts.length === 0);
  const mid = compileOutbound(createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '消息1[/br/]后面' }), { protocol: 'onebot11', config: CFG });
  check('行中 [/br/] 也切成两条纯文本消息（不要求行末）', mid.parts.length === 2 && mid.frames.map((f) => f.text).join('|') === '消息1|后面' && mid.frames.every((f) => f.type === 'send' && !('message' in f)));
  const esc = compileOutbound(createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '正文\\[/br/]\n后半' }), { protocol: 'onebot11', config: CFG });
  check('转义 \\[/br/] 输出字面 [/br/] 且不切分', esc.parts.length === 1 && esc.frames[0].text === '正文[/br/]\n后半' && !esc.degradations.some((d) => d.from === 'split_placeholder'));
}

console.log('\n17. [/br/] 与行内媒体混排（同 part 保序、切点前后/媒体单独成条）');
{
  const entries = [
    { id: 'p1', label: '图片', kind: 'image', data: { file: 'base64://A' } },
    { id: 'p2', label: '图片', kind: 'image', data: { file: 'base64://B' } },
  ];
  const cfgGap = { reply: { maxChars: 1200, bubbleSplit: false, officialMarkdown: true, bubbleGapMinMs: 100, bubbleGapMaxMs: 100 } };
  const env = createOutboundMessage({
    to: { kind: 'group', id: '123456' },
    text: '消息a[/图片&表情包/]后半[/br/]\n第二段[/图片/]',
    placeholders: entries,
    reply: { messageId: 77, quote: true },
  });
  const plan = compileOutbound(env, { protocol: 'onebot11', config: cfgGap, random: () => 0 });
  const f0 = plan.frames[0];
  const f1 = plan.frames[1];
  check('两条消息各一帧且不拆散段内顺序', plan.parts.length === 2 && plan.frames.length === 2);
  check('第1条同帧 [text,image,text] 保序', Array.isArray(f0.message) && f0.message.map((s) => s.type).join(',') === 'text,image,text' && f0.message[0].data.text === '消息a' && f0.message[1].data.file === 'base64://A' && f0.message[2].data.text === '后半', json(f0));
  check('第1条带 text 兜底与引用', f0.text === '消息a[图片&表情包]后半' && f0.reply_to === 77);
  check('第2条同帧 [text,image] 保序且不吃第一条图片', Array.isArray(f1.message) && f1.message.map((s) => s.type).join(',') === 'text,image' && f1.message[0].data.text === '第二段' && f1.message[1].data.file === 'base64://B', json(f1));
  check('第2条无引用、带自身 text 兜底', f1.reply_to === undefined && f1.text === '第二段[图片]');
  check('消息间延迟只挂第二条首帧', plan.parts[0].scheduledDelayMs === undefined && plan.parts[1].scheduledDelayMs === 100);
  check('帧内不残留 [/br/] 文案', json(plan.frames).includes('[/br/]') === false);

  const satoriPlan = compileOutbound(env, { protocol: 'satori', config: cfgGap, random: () => 0 });
  const xml0 = segmentsToContent(satoriPlan.frames[0].message);
  const xml1 = segmentsToContent(satoriPlan.frames[1].message);
  check('satori 每条消息各自单串保序', xml0 === '消息a<img src="data:image/png;base64,A"/>后半' && xml1 === '第二段<img src="data:image/png;base64,B"/>', xml0 + ' || ' + xml1);

  const envBefore = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '后续文字[/br/]\n[/图片&表情包/]', placeholders: [{ kind: 'image', data: { file: 'base64://Q' } }] });
  const planBefore = compileOutbound(envBefore, { protocol: 'onebot11', config: CFG });
  check('切点在媒体前：[图片] 落第二条独立消息', planBefore.parts.length === 2 && planBefore.frames[0].text === '后续文字' && planBefore.frames[1].message.map((s) => s.type).join(',') === 'image' && planBefore.frames[1].message[0].data.file === 'base64://Q');
  check('切点在媒体前：第二条兜底文本也按本条', planBefore.frames[1].text === '[图片&表情包]');
  const envAfter = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '前置[/图片&表情包/][/br/]\n后续', placeholders: [{ kind: 'image', data: { file: 'base64://P' } }] });
  const planAfter = compileOutbound(envAfter, { protocol: 'onebot11', config: CFG });
  check('切点在媒体后：第1条 [text,image]，第2条纯文本', planAfter.frames[0].message.map((s) => s.type).join(',') === 'text,image' && planAfter.frames[0].message[0].data.text === '前置' && planAfter.frames[1].text === '后续' && !('message' in planAfter.frames[1]));
  const envCaptainBefore = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '[/图片&表情包/][/br/]\n后续', placeholders: [{ kind: 'image', data: { file: 'base64://C1' } }] });
  const planCaptainBefore = compileOutbound(envCaptainBefore, { protocol: 'onebot11', config: CFG });
  check('媒体占位符紧跟 [/br/]：[图片&表情包][/br/]\\n后续 → 第1条单媒体、第2条纯文本', planCaptainBefore.parts.length === 2 && planCaptainBefore.frames[0].message.length === 1 && planCaptainBefore.frames[0].message[0].data.file === 'base64://C1' && planCaptainBefore.frames[1].text === '后续' && !('message' in planCaptainBefore.frames[1]));
  const envCaptainAfter = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '前置[/br/]\n[/图片&表情包/]', placeholders: [{ kind: 'image', data: { file: 'base64://C2' } }] });
  const planCaptainAfter = compileOutbound(envCaptainAfter, { protocol: 'onebot11', config: CFG });
  check('前置 [/br/] 后接媒体：前置[/br/]\\n[图片&表情包] → 第1条纯文本、第2条单媒体', planCaptainAfter.parts.length === 2 && planCaptainAfter.frames[0].text === '前置' && planCaptainAfter.frames[1].message.length === 1 && planCaptainAfter.frames[1].message[0].data.file === 'base64://C2');
  const envMediaOnly = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '[/图片&表情包/][/br/]\n文字', placeholders: [{ kind: 'image', data: { file: 'base64://M' } }] });
  const planMediaOnly = compileOutbound(envMediaOnly, { protocol: 'onebot11', config: CFG });
  check('媒体单独成条时不产生空 text 段', planMediaOnly.frames[0].message.map((s) => s.type).join(',') === 'image' && planMediaOnly.frames[1].text === '文字');
  const envFifo = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'A[/图片/][/br/]\nB[/图片/]', placeholders: [{ kind: 'image', data: { file: 'base64://A' } }, { kind: 'image', data: { file: 'base64://B' } }] });
  const planFifo = compileOutbound(envFifo, { protocol: 'onebot11', config: CFG });
  check('跨切分的重复占位符按 FIFO 各自消费一次', planFifo.frames[0].message.map((s) => s.type).join(',') === 'text,image' && planFifo.frames[0].message[1].data.file === 'base64://A' && planFifo.frames[1].message.map((s) => s.type).join(',') === 'text,image' && planFifo.frames[1].message[1].data.file === 'base64://B');
}

console.log('\n18. [/br/] 下每条消息独立套协议降级 / 引用只在首条 / stream 关闭');
{
  const cfgGap = { reply: { maxChars: 1200, bubbleSplit: false, officialMarkdown: true, bubbleGapMinMs: 100, bubbleGapMaxMs: 100 } };
  const envQq = createOutboundMessage({
    to: { kind: 'group', id: '123' },
    text: '消息a[/图片&表情包/]后半[/br/]\n第二段',
    placeholders: [{ id: 'p1', kind: 'image', data: { file: 'base64://A' } }],
    reply: { messageId: 5, quote: true },
  });
  const planQq = compileOutbound(envQq, { protocol: 'qq-official', config: cfgGap, random: () => 0 });
  const q0 = planQq.frames[0];
  const q1 = planQq.frames[1];
  check('qq-official 默认：每条消息各自原地标签降级', planQq.parts.length === 2 && q0.text === '消息a[图片&表情包]后半' && q0.markdown === '消息a[图片&表情包]后半' && q1.text === '第二段' && !('message' in q0) && !('message' in q1));
  check('qq-official 默认：引用只在首条、第2条带延迟', q0.reply_to === 5 && q1.reply_to === undefined && planQq.parts[1].scheduledDelayMs === 100);
  check('qq-official 默认：degraded=text_label 且两条降级语义都记录', planQq.degraded === 'text_label' && planQq.degradations.some((d) => d.from === 'inline_image' && d.to === 'text_label') && planQq.degradations.some((d) => d.from === 'split_placeholder'));

  const envSeq = createOutboundMessage({
    to: { kind: 'group', id: '123' },
    text: '消息a[/图片&表情包/]后半[/br/]\n第二段',
    placeholders: [{ id: 'p1', kind: 'image', data: { file: 'base64://A' } }],
    reply: { messageId: 5, quote: true },
    meta: { atomic: false },
  });
  const planSeq = compileOutbound(envSeq, { protocol: 'qq-official', config: cfgGap, random: () => 0 });
  check('qq-official 可选有序多帧：第1条 3 帧 + 第2条 1 帧', planSeq.parts.length === 4 && planSeq.frames.length === 4);
  check('有序多帧序列保持 text→image→text 顺序', planSeq.frames[0].text === '消息a' && planSeq.frames[1].message.length === 1 && planSeq.frames[1].message[0].type === 'image' && planSeq.frames[2].text === '后半' && planSeq.frames[3].text === '第二段');
  check('有序多帧：引用只在全信封首帧，第2条消息首帧带累积延迟', planSeq.frames[0].reply_to === 5 && planSeq.frames.slice(1).every((f) => f.reply_to === undefined) && planSeq.parts[3].scheduledDelayMs === 100 && planSeq.parts[1].scheduledDelayMs === undefined);
  check('有序多帧 degraded=inline_sequence 且记录切分语义', planSeq.degraded === 'inline_sequence' && planSeq.degradations.some((d) => d.from === 'inline_image' && d.to === 'sequence') && planSeq.degradations.some((d) => d.from === 'split_placeholder'));

  const envQqMediaSeg = createOutboundMessage({
    to: { kind: 'group', id: '1' },
    text: '[/图片&表情包/][/br/]\n文字',
    placeholders: [{ kind: 'image', data: { file: 'base64://M' } }],
  });
  const planQqMediaSeg = compileOutbound(envQqMediaSeg, { protocol: 'qq-official', config: CFG });
  check('qq-official 单媒体片段走单帧 message:[image]，纯文本段保持文本', planQqMediaSeg.frames[0].message.length === 1 && planQqMediaSeg.frames[0].message[0].data.file === 'base64://M' && planQqMediaSeg.frames[1].text === '文字');
  check('qq-official 单媒体片段不产生 inline_image 降级，仅记切分语义', planQqMediaSeg.degradations.some((d) => d.from === 'split_placeholder') && !planQqMediaSeg.degradations.some((d) => d.from === 'inline_image') && planQqMediaSeg.degraded === undefined);

  const envQqBoth = createOutboundMessage({
    to: { kind: 'group', id: '123' },
    text: '甲[/图片/]乙[/br/]\n丙[/图片/]丁',
    placeholders: [{ kind: 'image', data: { file: 'base64://A' } }, { kind: 'image', data: { file: 'base64://B' } }],
    reply: { messageId: 9, quote: true },
  });
  const planQqBoth = compileOutbound(envQqBoth, { protocol: 'qq-official', config: cfgGap, random: () => 0 });
  const inlineDegs = planQqBoth.degradations.filter((d) => d.from === 'inline_image' && d.to === 'text_label');
  check('qq-official 默认：两条含媒体消息各自独立原地降级', planQqBoth.parts.length === 2 && planQqBoth.frames[0].text === '甲[图片]乙' && planQqBoth.frames[1].text === '丙[图片]丁' && inlineDegs.length === 2 && planQqBoth.frames[0].reply_to === 9 && planQqBoth.frames[1].reply_to === undefined);
  const envQqBothSeq = createOutboundMessage({
    to: { kind: 'group', id: '123' },
    text: '甲[/图片/]乙[/br/]\n丙[/图片/]丁',
    placeholders: [{ kind: 'image', data: { file: 'base64://A' } }, { kind: 'image', data: { file: 'base64://B' } }],
    reply: { messageId: 9, quote: true },
    meta: { atomic: false },
  });
  const planQqBothSeq = compileOutbound(envQqBothSeq, { protocol: 'qq-official', config: cfgGap, random: () => 0 });
  const seqDegs = planQqBothSeq.degradations.filter((d) => d.from === 'inline_image' && d.to === 'sequence');
  check('qq-official 可选序列：两条含媒体消息各自展开为 text→image→text', planQqBothSeq.frames.length === 6 && planQqBothSeq.frames[0].text === '甲' && planQqBothSeq.frames[1].message[0].data.file === 'base64://A' && planQqBothSeq.frames[2].text === '乙' && planQqBothSeq.frames[3].text === '丙' && planQqBothSeq.frames[4].message[0].data.file === 'base64://B' && planQqBothSeq.frames[5].text === '丁');
  check('qq-official 可选序列：引用只在首帧、第2条首帧延迟、两条序列降级各自记录', planQqBothSeq.frames[0].reply_to === 9 && planQqBothSeq.frames.slice(1).every((f) => f.reply_to === undefined) && planQqBothSeq.parts[3].scheduledDelayMs === 100 && seqDegs.length === 2 && planQqBothSeq.degraded === 'inline_sequence');

  const envQuote = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '你好[/引用:5/][/br/]\n第二段', placeholders: [{ kind: 'quote' }] });
  const planQuote = compileOutbound(envQuote, { protocol: 'onebot11', config: CFG });
  check('[/br/] 下 [引用] 只作用于首条消息', planQuote.parts.length === 2 && planQuote.frames[0].text === '你好' && planQuote.frames[0].reply_to === 5 && planQuote.frames[1].text === '第二段' && planQuote.frames[1].reply_to === undefined);

  const envStreamSplit = createOutboundMessage({ to: { kind: 'private', id: 'u1' }, text: '第一[/br/]\n第二', reply: { messageId: 'MSG1', quote: false }, meta: { wantsStream: true } });
  const planStreamSplit = compileOutbound(envStreamSplit, { protocol: 'qq-official', config: CFG });
  check('stream 遇 [/br/] 关闭，改走分条 send 帧', planStreamSplit.frames.length === 2 && planStreamSplit.frames.every((f) => f.type === 'send') && planStreamSplit.frames.map((f) => f.text).join('|') === '第一|第二' && planStreamSplit.degradations.some((d) => d.from === 'split_placeholder'));
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
