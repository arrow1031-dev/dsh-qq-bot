#!/usr/bin/env node
/**
 * P2-1 ProtocolCapabilities 能力矩阵单测：node test/test-protocol-capabilities.mjs
 * 覆盖 shared/protocol-capabilities.js 的 6 协议矩阵、config 派生能力、薄包装兼容
 * （officialMarkdownEnabled / shouldStream / reply-hints）与「协议判断收口」源码守卫。
 */
import { readFileSync } from 'node:fs';
import { capabilitiesFor, knownProtocols } from '../lib/message/outbound/capabilities.js';
import {
  DEFAULT_PROTOCOL, capabilitiesOf, protocolCapabilitiesOf, protocolCapabilitiesFor,
  officialMarkdownEnabledFor, supportsApprovalCards, supportsSendFileTool,
  streamingEnabledFor, inlineMediaStrategyOf, shouldStreamFor,
} from '../lib/shared/protocol-capabilities.js';
import { officialMarkdownEnabled } from '../lib/gateway/official-markdown.js';
import { shouldStream } from '../lib/message/stream.js';
import { buildReplyHints } from '../lib/gateway/reply-hints.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  [PASS] ' + name); }
  else { fail += 1; console.log('  [FAIL] ' + name + (detail === '' ? '' : '：' + detail)); }
}
const json = (v) => JSON.stringify(v);
const PROTOCOLS = ['onebot11', 'onebot12', 'satori', 'milky', 'qq-official', 'acid-uds'];

console.log('1. 事实表复用：protocolCapabilitiesFor 与 capabilitiesFor 逐字段一致');
for (const protocol of PROTOCOLS) {
  const fact = capabilitiesFor(protocol);
  const caps = protocolCapabilitiesFor(protocol);
  check(protocol + '：描述符携带完整事实表且关键字段一致',
    caps.protocol === protocol && json(caps.outbound) === json(fact)
      && caps.inlineOrder === fact.inlineOrder && caps.segmentMessage === facts(caps, fact).segmentMessage
      && caps.markdown === fact.markdown && caps.keyboard === fact.keyboard && caps.typing === fact.typing
      && caps.channelId === fact.channelId && caps.maxTextChars === fact.maxTextChars
      && json(caps.stream) === json(fact.stream) && caps.at === fact.at && caps.face === fact.face
      && json(caps.file) === json(fact.file) && json(caps.image) === json(fact.image),
    json({ protocol, caps: { inlineOrder: caps.inlineOrder, stream: caps.stream, maxTextChars: caps.maxTextChars } }));
}
function facts(caps, fact) { return { segmentMessage: fact.segmentMessage, ...caps }; }

console.log('\n2. 6 协议能力矩阵（期望值对照冻结适配器事实表）');
const EXPECTED = {
  onebot11: { inlineOrder: 'segments', streamPrivate: false, markdown: false, keyboard: false, approvalCards: false, sendFileTool: false },
  onebot12: { inlineOrder: 'segments', streamPrivate: false, markdown: false, keyboard: false, approvalCards: false, sendFileTool: false },
  satori: { inlineOrder: 'xml', streamPrivate: false, markdown: false, keyboard: false, approvalCards: false, sendFileTool: false },
  milky: { inlineOrder: 'segments', streamPrivate: false, markdown: false, keyboard: false, approvalCards: false, sendFileTool: false },
  'qq-official': { inlineOrder: 'none', streamPrivate: true, markdown: true, keyboard: true, approvalCards: true, sendFileTool: true },
  'acid-uds': { inlineOrder: 'segments', streamPrivate: false, markdown: false, keyboard: false, approvalCards: false, sendFileTool: false },
};
for (const protocol of PROTOCOLS) {
  const caps = protocolCapabilitiesFor(protocol);
  const want = EXPECTED[protocol];
  check(protocol + '：矩阵行 ' + json(want),
    caps.inlineOrder === want.inlineOrder && caps.stream.private === want.streamPrivate
      && caps.markdown === want.markdown && caps.keyboard === want.keyboard
      && caps.approvalCards === want.approvalCards && caps.sendFileTool === want.sendFileTool,
    json({ got: { inlineOrder: caps.inlineOrder, streamPrivate: caps.stream.private, markdown: caps.markdown, keyboard: caps.keyboard, approvalCards: caps.approvalCards, sendFileTool: caps.sendFileTool } }));
}
check('knownProtocols 仍是 6 个已知协议', knownProtocols().length === 6 && PROTOCOLS.every((p) => knownProtocols().includes(p)), json(knownProtocols()));

console.log('\n3. config 派生：官方原生 markdown');
check('qq-official + reply {} → 开', officialMarkdownEnabledFor({ protocol: 'qq-official', reply: {} }) === true);
check('qq-official + officialMarkdown:false → 关', officialMarkdownEnabledFor({ protocol: 'qq-official', reply: { officialMarkdown: false } }) === false);
check('非官方协议即使开关残留也关',
  ['onebot11', 'onebot12', 'satori', 'milky', 'acid-uds'].every((p) => officialMarkdownEnabledFor({ protocol: p, reply: { officialMarkdown: true } }) === false));
check('缺 reply / 缺配置 / null 都安全返回 false',
  officialMarkdownEnabledFor({ protocol: 'qq-official' }) === false
    && officialMarkdownEnabledFor({}) === false && officialMarkdownEnabledFor(null) === false
    && officialMarkdownEnabledFor(undefined) === false);
check('旧包装 officialMarkdownEnabled 与 officialMarkdownEnabledFor 等价', (() => {
  const cases = [
    { protocol: 'qq-official', reply: {} },
    { protocol: 'qq-official', reply: { officialMarkdown: false } },
    { protocol: 'qq-official' },
    { protocol: 'onebot11', reply: { officialMarkdown: true } },
    { protocol: 'satori', reply: {} },
    { protocol: 'milky', reply: {} },
    null,
  ];
  return cases.every((c) => officialMarkdownEnabled(c) === officialMarkdownEnabledFor(c));
})());

console.log('\n4. config 派生：按钮卡 / 发送文件工具 / 流式开关');
check('approvalCards：只有 qq-official 为真，其余协议与未知/空配置为假',
  supportsApprovalCards({ protocol: 'qq-official' }) === true
    && ['onebot11', 'onebot12', 'satori', 'milky', 'acid-uds', 'mystery'].every((p) => supportsApprovalCards({ protocol: p }) === false)
    && supportsApprovalCards(null) === false);
check('sendFileTool：只有 qq-official 为真',
  supportsSendFileTool({ protocol: 'qq-official' }) === true
    && ['onebot11', 'onebot12', 'satori', 'milky', 'acid-uds', 'mystery'].every((p) => supportsSendFileTool({ protocol: p }) === false)
    && supportsSendFileTool(null) === false);
check('milky 虽事实表 uploadAction=true，但 qq_send_file 工具仍只在官方协议开放',
  capabilitiesFor('milky').file.uploadAction === true && supportsSendFileTool({ protocol: 'milky' }) === false);
check('streamingEnabled：qq-official + protocols.qqOfficial.streaming=true → true',
  streamingEnabledFor({ protocol: 'qq-official', protocols: { qqOfficial: { streaming: true } } }) === true);
check('streamingEnabled：开关 false / 缺 protocols 块 → false',
  streamingEnabledFor({ protocol: 'qq-official', protocols: { qqOfficial: { streaming: false } } }) === false
    && streamingEnabledFor({ protocol: 'qq-official', protocols: {} }) === false
    && streamingEnabledFor({ protocol: 'qq-official' }) === false);
check('streamingEnabled：非官方协议即使带 streaming 也不开',
  ['onebot11', 'onebot12', 'satori', 'milky', 'acid-uds'].every((p) => streamingEnabledFor({ protocol: p, protocols: { qqOfficial: { streaming: true }, satori: { streaming: true }, [p === 'acid-uds' ? 'acidUds' : p]: { streaming: true } } }) === false)
    && streamingEnabledFor(null) === false);
check('inlineSequence 从 reply.inlineSequence 派生',
  capabilitiesOf({ protocol: 'qq-official', reply: { inlineSequence: true } }).inlineSequence === true
    && capabilitiesOf({ protocol: 'qq-official', reply: { inlineSequence: false } }).inlineSequence === false
    && capabilitiesOf({ protocol: 'qq-official' }).inlineSequence === false);
check('inlineMediaStrategyOf：inline / text_label / sequence 三态',
  inlineMediaStrategyOf({ protocol: 'onebot11', reply: { inlineSequence: false } }) === 'inline'
    && inlineMediaStrategyOf({ protocol: 'satori' }) === 'inline'
    && inlineMediaStrategyOf({ protocol: 'qq-official', reply: { inlineSequence: false } }) === 'text_label'
    && inlineMediaStrategyOf({ protocol: 'qq-official', reply: { inlineSequence: true } }) === 'sequence'
    && inlineMediaStrategyOf({ protocol: 'mystery' }) === 'text_label');

console.log('\n5. 默认协议 / 未知协议 / 冻结');
check('capabilitiesOf 缺省协议 = onebot11', DEFAULT_PROTOCOL === 'onebot11'
  && capabilitiesOf({}).protocol === 'onebot11' && capabilitiesOf(null).protocol === 'onebot11'
  && capabilitiesOf({}).inlineOrder === 'segments');
check('capabilitiesOf 归一 protocol 大小写/空白', capabilitiesOf({ protocol: '  QQ-Official ', reply: {} }).protocol === 'qq-official'
  && capabilitiesOf({ protocol: '  QQ-Official ', reply: {} }).officialMarkdownEnabled === true);
check('protocolCapabilitiesFor 空串走未知协议保守表', protocolCapabilitiesFor('').protocol === ''
  && protocolCapabilitiesFor('').inlineOrder === 'none' && protocolCapabilitiesFor('').approvalCards === false
  && protocolCapabilitiesFor('').sendFileTool === false && protocolCapabilitiesFor('').markdown === false);
check('未知协议：所有派生能力为假、inlineMediaStrategy=text_label',
  (() => {
    const caps = protocolCapabilitiesFor('mystery-proto');
    return caps.protocol === 'mystery-proto' && caps.inlineOrder === 'none' && caps.stream.private === false
      && caps.officialMarkdownEnabled === false && caps.approvalCards === false && caps.sendFileTool === false
      && caps.streamingEnabled === false && caps.inlineSequence === false && caps.maxTextChars === 0
      && inlineMediaStrategyOf({ protocol: 'mystery-proto' }) === 'text_label';
  })());
check('描述符与嵌套 stream 均冻结，outbound 复用同一冻结事实表', (() => {
  const caps = protocolCapabilitiesFor('qq-official');
  return Object.isFrozen(caps) === true && Object.isFrozen(caps.stream) === true
    && Object.isFrozen(caps.outbound) === true && caps.outbound === caps.outbound && Object.isFrozen(capsIMAGE(caps));
})());
function capsIMAGE(caps) { return caps.image || {}; }
check('protocolCapabilitiesOf 是 capabilitiesOf 的别名', protocolCapabilitiesOf === capabilitiesOf);

console.log('\n6. shouldStreamFor 真值表（与旧 shouldStream 完整等价）');
{
  let mismatches = 0;
  let legacyMismatches = 0;
  let trues = 0;
  for (const protocol of [...PROTOCOLS, 'mystery']) {
    for (const streaming of [true, false]) {
      for (const isGroup of [true, false]) {
        for (const messageId of ['m1', '']) {
          for (const flag of ['none', 'hasMedia', 'hasPlaceholders', 'hasSplit']) {
            const input = { protocol, streaming, isGroup, messageId, [flag]: flag !== 'none' ? true : undefined };
            const expected = protocol === 'qq-official' && streaming === true && isGroup === false && messageId === 'm1' && flag === 'none';
            const got = shouldStreamFor(input);
            const legacy = shouldStream(input);
            if (got !== expected) mismatches += 1;
            if (legacy !== got) legacyMismatches += 1;
            if (got === true) trues += 1;
          }
        }
      }
    }
  }
  check('shouldStreamFor 真值表：仅 qq-official + streaming + 私聊 + msg_id + 无媒体/占位符/[/br/] 为真', mismatches === 0 && trues === 1, 'mismatches=' + mismatches + ' trues=' + trues);
  check('旧包装 shouldStream 与 shouldStreamFor 在全部组合上逐项一致', legacyMismatches === 0, 'legacyMismatches=' + legacyMismatches);
  check('shouldStreamFor(null/非对象) 安全返回 false', shouldStreamFor(null) === false && shouldStreamFor('x') === false && shouldStream(null) === false);
  check('qq-official + 私聊 + 开关 + msg_id → true', shouldStream({ protocol: 'qq-official', streaming: true, isGroup: false, messageId: 'm1' }) === true);
  check('非官方协议 / 群聊 / 无 msg_id / 开关关 → false',
    shouldStream({ protocol: 'onebot11', streaming: true, messageId: 'm1' }) === false
      && shouldStream({ protocol: 'qq-official', streaming: true, isGroup: true, messageId: 'm1' }) === false
      && shouldStream({ protocol: 'qq-official', streaming: true, messageId: '' }) === false
      && shouldStream({ protocol: 'qq-official', streaming: false, messageId: 'm1' }) === false);
}

console.log('\n7. reply-hints 经 ProtocolCapabilities 派生（行为不变）');
{
  const onebot = buildReplyHints({ protocol: 'onebot11', reply: { inlineSequence: false } });
  const qqDefault = buildReplyHints({ protocol: 'qq-official', reply: { inlineSequence: false } });
  const qqSeq = buildReplyHints({ protocol: 'qq-official', reply: { inlineSequence: true } });
  check('onebot11：行内占位符同一条消息保序提示', onebot.includes('同一条消息') && onebot.includes('不要另起一条只发媒体'));
  check('qq-official 默认：原地降级文字标签提示', qqDefault.includes('原地降级为文字标签'));
  check('qq-official + inlineSequence：按顺序拆多条提示', qqSeq.includes('按顺序拆成多条消息') && qqSeq !== qqDefault);
  check('缺省 protocol 沿用 onebot11 口径', buildReplyHints({ reply: {} }).includes('同一条消息'));
}

console.log('\n8. 协议判断收口守卫（消费方不再手写 qq-official 比较）');
{
  const files = [
    'lib/gateway/official-markdown.js',
    'lib/gateway/qq-approval.js',
    'lib/gateway/reply-hints.js',
    'lib/gateway/turn-runtime.js',
    'lib/message/stream.js',
    'lib/tools/registry.js',
    'lib/tools/defs/qq_send_file.js',
  ];
  const offenders = [];
  const compareRe = /[!=]==?\s*['"]qq-official['"]|['"]qq-official['"]\s*[!=]==?/;
  for (const rel of files) {
    const src = readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
    if (compareRe.test(src)) offenders.push(rel);
  }
  check('7 个消费方文件里没有手写 qq-official 比较', offenders.length === 0, JSON.stringify(offenders));
  const pcSrc = readFileSync(new URL('../lib/shared/protocol-capabilities.js', import.meta.url), 'utf8');
  check('protocol-capabilities.js 复用 outbound/capabilities.js 事实表',
    /import\s*\{[^}]*capabilitiesFor[^}]*\}\s*from\s*'..\/message\/outbound\/capabilities\.js'/.test(pcSrc));
}

console.log('\n' + pass + '/' + (pass + fail) + ' 项通过');
if (fail > 0) { console.log('ProtocolCapabilities 自测失败'); process.exit(1); }
console.log('ProtocolCapabilities 自测通过');
