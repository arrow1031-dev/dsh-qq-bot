#!/usr/bin/env node
/**
 * 内部消息编解码（入站侧）自测：`node test/test-message-codec.mjs`
 *
 * 守的是 renderParts 四种 style 的内联保序口径、labelImagePlaceholders 的
 * 「只替换 min(图片数, 出现次数) + 剩余文件名补尾 + 字面占位符转义」语义，以及摘要统一入口。
 */
import {
  renderParts,
  labelImagePlaceholders,
  escapeLiteralPlaceholders,
  summarizeSegments,
  summarizeHistoryMessage,
} from '../lib/message/codec.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

console.log('1. renderParts model（入站给模型看，内联保序）');
{
  const parts = [
    { type: 'text', text: '你好' },
    { type: 'image', data: { url: 'https://x/1.png' } },
    { type: 'at', data: { qq: 'all' } },
    { type: 'file', data: { name: '报告.pdf' } },
    { type: 'reply', data: { id: '1' } },
    { type: 'face', data: { id: '1' } },
    { type: 'video', data: {} },
  ];
  const expected = '你好[图片]@全体成员 [文件:报告.pdf][表情][视频]';
  check('model 风格按段顺序内联渲染（reply 跳过、at 带尾空格、file 带名字）', renderParts(parts, { style: 'model' }) === expected, renderParts(parts, { style: 'model' }));
  check('缺省 style 等同 model', renderParts(parts) === expected);
  check('at 具体 QQ 渲染 @qq + 空格', renderParts([{ type: 'at', data: { qq: '12345' } }, { type: 'text', text: 'hi' }]) === '@12345 hi');
  check('接受统一段形状 data.text', renderParts([{ type: 'text', data: { text: 'a' } }, { type: 'mface', data: {} }]) === 'a[表情]');
  check('未知段有 data.text 时兜底输出文本', renderParts([{ type: 'mystery', data: { text: '?' } }]) === '?');
  check('record/forward/json/poke 标签', renderParts([{ type: 'record' }, { type: 'forward' }, { type: 'json' }, { type: 'poke' }]) === '[语音][合并转发][卡片消息][戳一戳]');
}

console.log('\n2. renderParts digest / history / quote');
{
  const segs = [
    { type: 'text', text: 'a' },
    { type: 'image', data: {} },
    { type: 'text', text: 'b' },
    { type: 'at', data: { qq: '123456' } },
    { type: 'face', data: {} },
    { type: 'file', data: { name: 'x.txt' } },
    { type: 'forward', data: {} },
    { type: 'record', data: {} },
  ];
  check('digest 内联保序、不插空格、file 只留 [文件]、forward 用 [转发]', renderParts(segs, { style: 'digest' }) === 'a[图片]b@123456[表情][文件][转发][语音]', renderParts(segs, { style: 'digest' }));
  const hist = [
    { type: 'text', text: 'x' },
    { type: 'reply', data: {} },
    { type: 'image', data: {} },
    { type: 'file', data: { name: 'a.txt' } },
    { type: 'at', data: { qq: '9' } },
    { type: 'video', data: {} },
    { type: 'other', data: { text: 'tail' } },
  ];
  check('history 显式 [回复] 且保留 file/at/video/未知段兜底', renderParts(hist, { style: 'history' }) === 'x[回复][图片][文件:a.txt]@9 [视频]tail', renderParts(hist, { style: 'history' }));
  check('quote 保留行内图片占位、reply 跳过', renderParts([{ type: 'text', text: '引' }, { type: 'image', data: {} }, { type: 'reply', data: {} }, { type: 'file', data: { name: 'a.txt' } }], { style: 'quote' }) === '引[图片][文件:a.txt]');
  check('digest 对 at all 用 @全体成员 无尾空格', renderParts([{ type: 'text', text: 'a' }, { type: 'at', data: { qq: 'all' } }, { type: 'text', text: 'b' }], { style: 'digest' }) === 'a@全体成员b');
}

console.log('\n3. renderParts 边界');
{
  check('null / 非数组返回空串', renderParts(null) === '' && renderParts(undefined) === '' && renderParts({}) === '');
  check('跳过 null 项', renderParts([null, { type: 'text', text: 'a' }, 3]) === 'a');
  check('空 parts 返回空串', renderParts([]) === '');
  let threw = false;
  try { renderParts([], { style: 'unknown' }); } catch (error) { threw = error instanceof RangeError; }
  check('未知 style 抛 RangeError', threw);
}

console.log('\n4. labelImagePlaceholders（顺序标注 + 多余字面转义 + 剩余补尾）');
{
  check('按出现顺序标注文件名', labelImagePlaceholders('图[图片]文[图片]', ['a', 'b']) === '图[图片<a>]文[图片<b>]');
  check('图片多于占位符时剩余文件名补尾', labelImagePlaceholders('看[图片]', ['a', 'b']) === '看[图片<a>]\n[图片<b>]');
  check('空文件名保持 [图片] 且消耗配额', labelImagePlaceholders('[图片][图片]', ['a', '']) === '[图片<a>][图片]');
  check('超出图片数的剩余 [图片] 转义为字面', labelImagePlaceholders('[图片][图片]', ['a']) === '[图片<a>]\\[图片]');
  check('已转义的 \\[图片] 不被消费', labelImagePlaceholders('\\[图片] [图片]', ['a']) === '\\[图片] [图片<a>]');
  check('names 为空时原样返回', labelImagePlaceholders('[图片]', []) === '[图片]' && labelImagePlaceholders('[图片]', null) === '[图片]');
  check('已带文件名的 [图片<x>] 不被重复替换（剩余文件名补尾）', labelImagePlaceholders('[图片<a>]', ['b']) === '[图片<a>]\n[图片<b>]');
  check('空文本/非字符串输入安全', labelImagePlaceholders(null, ['a']) === '' && labelImagePlaceholders(undefined, ['a']) === '');
}

console.log('\n5. escapeLiteralPlaceholders');
{
  check('[图片] 被转义', escapeLiteralPlaceholders('[图片]') === '\\[图片]');
  check('[文件:报告.pdf] 被转义', escapeLiteralPlaceholders('[文件:报告.pdf]') === '\\[文件:报告.pdf]');
  check('[图片<abc>] 被转义', escapeLiteralPlaceholders('[图片<abc>]') === '\\[图片<abc>]');
  check('已转义保持幂等', escapeLiteralPlaceholders('\\[图片]') === '\\[图片]');
  check('普通方括号 [1/2] 不动', escapeLiteralPlaceholders('[1/2]') === '[1/2]');
  check('链接/普通文本不动', escapeLiteralPlaceholders('看 [链接](https://x) 和 a\\b') === '看 [链接](https://x) 和 a\\b');
  check('偶数反斜杠后仍按未转义处理', escapeLiteralPlaceholders('a\\\\[图片]') === 'a\\\\\\[图片]');
}

console.log('\n6. summarizeSegments / summarizeHistoryMessage');
{
  check('summarizeSegments 内联不插空格', summarizeSegments([{ type: 'text', text: 'a' }, { type: 'image', data: {} }, { type: 'text', text: 'b' }, { type: 'at', data: { qq: '123' } }, { type: 'file', data: { name: 'x' } }]) === 'a[图片]b@123[文件]');
  const long = '字'.repeat(400);
  check('summarizeSegments 默认截 300 字', summarizeSegments([{ type: 'text', text: long }]).length === 300);
  check('summarizeSegments 支持 maxChars', summarizeSegments([{ type: 'text', text: long }], { maxChars: 10 }).length === 10);
  check('summarizeSegments 首尾 trim', summarizeSegments([{ type: 'text', text: '  hi  ' }]) === 'hi');
  check('summarizeHistoryMessage 优先 message 段数组（history 风格）', summarizeHistoryMessage({ message: [{ type: 'text', text: 'x' }, { type: 'reply', data: {} }, { type: 'file', data: { name: 'a.txt' } }] }) === 'x[回复][文件:a.txt]');
  check('summarizeHistoryMessage 无段数组退回 raw_message', summarizeHistoryMessage({ raw_message: 'raw' }) === 'raw');
  check('summarizeHistoryMessage 非法输入返回空串', summarizeHistoryMessage(null) === '' && summarizeHistoryMessage({}) === '' && summarizeHistoryMessage({ message: 123, raw_message: 456 }) === '');
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
