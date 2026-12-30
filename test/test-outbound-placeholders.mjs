#!/usr/bin/env node
/**
 * 出站行内占位符自测：`node test/test-outbound-placeholders.mjs`
 *
 * 覆盖 REPORT.md §4.4 的解析/绑定/转义/降级/保序切块用例，以及协议能力降级（展开与段扁平化）。
 */
import {
  parseInline,
  containsInlineMediaPlaceholder,
  escapeBoundLabels,
  unescapeBoundLabels,
  expandEntry,
  chunkProtected,
  flattenBlocks,
} from '../lib/message/outbound/placeholders.js';
import { capabilitiesFor } from '../lib/message/outbound/capabilities.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const json = (v) => JSON.stringify(v);

console.log('1. parseInline 行内混排（一条消息正文中间嵌媒体，保序）');
{
  const entries = [{ id: 'p1', label: '图片', kind: 'image', data: { file: 'base64://AAA' } }];
  const r = parseInline('这是一条消息a[/图片&表情包/]这是消息a的后半段', entries);
  check('解析为 3 个有序块', r.blocks.length === 3, json(r.blocks));
  check('块类型 text/image/text', r.blocks.map((b) => b.type).join(',') === 'text,image,text');
  check('前后文本原样保留', r.blocks[0].text === '这是一条消息a' && r.blocks[2].text === '这是消息a的后半段');
  check('图片块带原始数据与 placeholderLabel', r.blocks[1].data.file === 'base64://AAA' && r.blocks[1].placeholderLabel === '[图片&表情包]');
  check('bound 记录绑定的条目', r.bound.length === 1 && r.bound[0].id === 'p1');
  check('无未解析、无降级', r.unresolved.length === 0 && r.degradations.length === 0);
  check('不修改传入的占位条目', entries[0].alt === undefined && entries[0].order === undefined);
  const sticker = parseInline('前[/图片&表情包/]后', [{ kind: 'sticker', data: { file: 'base64://S' } }]);
  check('复合别名可命中 sticker 条目', sticker.blocks.length === 3 && sticker.blocks[1].type === 'sticker' && sticker.blocks[1].sticker === true);
  const face = parseInline('[/表情/]', [{ kind: 'face', data: { id: '1' } }]);
  check('[/表情/] 别名可命中 face 条目', face.blocks[0].type === 'face' && face.blocks[0].data.id === '1');
  const empty = parseInline('', entries);
  check('空文本返回空块', empty.blocks.length === 0 && empty.bound.length === 0);
}

console.log('\n2. 未知标签 / 无条目 / 字面保留');
{
  const image = [{ kind: 'image', data: { file: 'base64://A' } }];
  const plain = parseInline('[1/2]', image);
  check('普通 [1/2] 原样保留且不计 unresolved', plain.blocks.length === 1 && plain.blocks[0].text === '[1/2]' && plain.unresolved.length === 0);
  const legacy = parseInline('[图片] 文本', image);
  check('旧方括号 [图片] 不再识别，按普通字面保留', legacy.blocks.length === 1 && legacy.blocks[0].text === '[图片] 文本' && legacy.unresolved.length === 0 && legacy.bound.length === 0);
  const noTable = parseInline('[/图片/] 文本', []);
  check('无条目表时 [/图片/] 被丢弃、正文保留', noTable.blocks.length === 1 && noTable.blocks[0].text === ' 文本' && noTable.unresolved.length === 1 && noTable.unresolved[0].reason === 'suppressed_placeholder');
  const noMatch = parseInline('[/图片/]', [{ kind: 'file', data: { path: '/tmp/a' } }]);
  check('有条目表但无同类条目：丢弃 token 并记 unresolved', noMatch.blocks.length === 0 && noMatch.unresolved.length === 1 && noMatch.unresolved[0].reason === 'no_matching_entry');
  const mismatch = parseInline('[/图片&文件/]', image);
  check('复合别名不同族：丢弃 token 并记 composite_alias_mismatch', mismatch.blocks.length === 0 && mismatch.unresolved[0].reason === 'composite_alias_mismatch');
  const unknownWord = parseInline('[/随便写写/]', image);
  check('不认识的斜杠词保持字面且不报 unresolved', unknownWord.blocks[0].text === '[/随便写写/]' && unknownWord.unresolved.length === 0);
  const nulls = parseInline(null, image);
  check('null 文本安全返回空块', nulls.blocks.length === 0);
}

console.log('\n3. 转义：\\[/.../] 按字面输出，不绑定');
{
  const image = [{ kind: 'image', data: { file: 'base64://A' } }];
  const r1 = parseInline('\\[/图片/]', image);
  check('\\[/图片/] 不绑定且去掉反斜杠', r1.blocks.length === 1 && r1.blocks[0].text === '[/图片/]' && r1.bound.length === 0 && r1.unresolved.length === 0);
  const r2 = parseInline('\\[/图片#1/]', image);
  check('\\[/图片#1/] 不绑定', r2.blocks[0].text === '[/图片#1/]' && r2.bound.length === 0);
  const r3 = parseInline('a\\[/图片/]b[/图片/]c', image);
  check('转义与未转义混排：只绑定未转义的', r3.blocks.length === 3 && r3.blocks[0].text === 'a[/图片/]b' && r3.blocks[1].type === 'image' && r3.blocks[2].text === 'c');
  const r4 = parseInline('\\\\[/图片/]', image);
  check('双反斜杠时后一个反斜杠转义（保留一个反斜杠）', r4.blocks[0].text === '\\[/图片/]' && r4.bound.length === 0);
}

console.log('\n4. 显式 #n 绑定（优先于 FIFO，1-based，只消费一次）');
{
  const entries = [
    { id: 'p1', label: '图片', kind: 'image', data: { file: 'base64://A' } },
    { id: 'p2', label: '图片', kind: 'image', data: { file: 'base64://B' } },
  ];
  const r = parseInline('[/图片#2/]', entries);
  check('#2 绑定第二个条目', r.bound.length === 1 && r.bound[0].id === 'p2' && r.blocks[0].data.file === 'base64://B');
  const bad0 = parseInline('[/图片#0/]', entries);
  check('#0 越界：丢弃 token + index_out_of_range', bad0.blocks.length === 0 && bad0.unresolved[0].reason === 'index_out_of_range' && bad0.bound.length === 0);
  const bad9 = parseInline('[/图片#9/]', entries);
  check('#9 越界：丢弃 token + index_out_of_range', bad9.blocks.length === 0 && bad9.unresolved[0].reason === 'index_out_of_range');
  const dup = parseInline('[/图片#1/][/图片#1/]', entries);
  check('同一词条只消费一次：第二次丢弃 token', dup.blocks.length === 1 && dup.blocks[0].type === 'image' && dup.bound.length === 1);
  check('重复 #1 记 already_bound', dup.unresolved.length === 1 && dup.unresolved[0].reason === 'already_bound');
  const noTable = parseInline('[/图片#1/]', []);
  check('无条目表时 #n 也按未绑定占位符丢弃', noTable.blocks.length === 0 && noTable.unresolved.length === 1 && noTable.unresolved[0].reason === 'suppressed_placeholder');
}

console.log('\n5. FIFO 绑定 / 重复标签 / 精确匹配优先');
{
  const entries = [
    { id: 'p1', label: '图片', kind: 'image', data: { file: 'base64://A' } },
    { id: 'p2', label: '图片', kind: 'image', data: { file: 'base64://B' } },
    { id: 'p3', label: '表情包', kind: 'sticker', data: { file: 'base64://S' } },
  ];
  const two = parseInline('[/图片/][/图片/]', entries);
  check('重复标签按 FIFO 各自消费一次', two.blocks.length === 2 && two.blocks[0].data.file === 'base64://A' && two.blocks[1].data.file === 'base64://B' && two.bound.map((e) => e.id).join(',') === 'p1,p2');
  check('相邻媒体之间不插空文本块', two.blocks.every((b) => b.type !== 'text'));
  const three = parseInline('[/图片/][/图片/][/图片/]', entries.slice(0, 2));
  check('第三个 [/图片/] 无条目可绑：丢弃 token + unresolved', three.blocks.length === 2 && three.unresolved.length === 1 && three.bound.length === 2);
  const exactOrder = [{ label: '图片', kind: 'image', data: { file: 'base64://FIFO' } }, { label: '图片&表情包', kind: 'image', data: { file: 'base64://EXACT' } }];
  const exact = parseInline('[/图片&表情包/]', exactOrder);
  check('精确标签匹配优先于 FIFO', exact.bound[0].label === '图片&表情包' && exact.blocks[0].data.file === 'base64://EXACT');
  const aliases = [{ kind: 'file', data: { path: '/a' } }, { kind: 'sticker', data: { file: 'base64://S' } }];
  const alias = parseInline('[/图片&表情包/]', aliases);
  check('复合别名按同类条目 FIFO 跳过 file 命中 sticker', alias.blocks[0].type === 'sticker' && alias.blocks[0].data.file === 'base64://S');
  const stickerLabel = parseInline('[/表情包/]', entries);
  check('精确标签 [/表情包/] 命中 p3 (sticker)', stickerLabel.bound[0].id === 'p3' && stickerLabel.blocks[0].type === 'sticker');
}

console.log('\n6. @ / 引用 / 文件 / 卡片 简写');
{
  const at = parseInline('[/@123456/]', [{ kind: 'at' }]);
  check('[/@123456/] 产出 at 块', at.blocks[0].type === 'at' && at.blocks[0].data.qq === '123456');
  const all = parseInline('[/@全体成员/]', [{ kind: 'at' }]);
  check('[/@全体成员/] 归一到 qq=all', all.blocks[0].data.qq === 'all');
  const atAlias = parseInline('[/@all/]', [{ kind: 'at' }]);
  check('[/@all/] 归一到 qq=all', atAlias.blocks[0].data.qq === 'all');
  const atColon = parseInline('[/at:999/]', [{ kind: 'at' }]);
  check('[/at:999/] 冒号负载填 qq', atColon.blocks[0].data.qq === '999');
  const atNoTable = parseInline('[/@123456/]', []);
  check('无条目表时 [/@123456/] 被丢弃', atNoTable.blocks.length === 0 && atNoTable.unresolved.length === 1 && atNoTable.unresolved[0].reason === 'suppressed_placeholder');

  const quote = parseInline('[/引用:12345/]', [{ kind: 'quote' }]);
  check('[/引用:12345/] 产出 quote 块', quote.blocks[0].type === 'quote' && quote.blocks[0].data.messageId === '12345');
  const replyAlias = parseInline('[/回复:99/]', [{ kind: 'quote' }]);
  check('[/回复:99/] 引用别名', replyAlias.blocks[0].type === 'quote' && replyAlias.blocks[0].data.messageId === '99');
  const quoteNoMatch = parseInline('[/引用:1/]', [{ kind: 'image', data: { file: 'base64://A' } }]);
  check('无同类 quote 条目时丢弃 token', quoteNoMatch.blocks.length === 0 && quoteNoMatch.unresolved.length === 1);

  const file = parseInline('[/文件:报告.pdf/]', [{ kind: 'file', data: { path: '/tmp/a' } }]);
  check('[/文件:报告.pdf/] 补全 data.name', file.blocks[0].type === 'file' && file.blocks[0].data.path === '/tmp/a' && file.blocks[0].data.name === '报告.pdf');
  const face = parseInline('[/表情:14/]', [{ kind: 'face', data: { name: 'smile' } }]);
  check('[/表情:14/] 补全 data.id', face.blocks[0].type === 'face' && face.blocks[0].data.id === '14' && face.blocks[0].data.name === 'smile');
  const card = parseInline('[/卡片:审批卡/]', [{ kind: 'card', data: { markdown: '# 审批', plainText: '审批', keyboard: { a: 1 } } }]);
  check('[/卡片:审批卡/] 产出 card 块', card.blocks[0].type === 'card' && card.blocks[0].data.markdown === '# 审批');
  const atPayloadOverrides = parseInline('[/@777/]', [{ kind: 'at', data: { qq: '111' } }]);
  check('token 显式负载覆盖条目 qq', atPayloadOverrides.blocks[0].data.qq === '777');
}

console.log('\n7. 失败条目原位 alt 文本、绝不抛错');
{
  const failed = parseInline('前[/图片/]后', [{ id: 'p1', label: '图片', kind: 'image', data: {} }]);
  check('缺数据源的条目原位降级为 alt（标签原文）', failed.blocks.length === 1 && failed.blocks[0].text === '前[图片]后');
  check('记入 degradations 且带 placeholderId', failed.degradations.length === 1 && failed.degradations[0].placeholderId === 'p1' && failed.degradations[0].from === 'image');
  check('仍记录 bound', failed.bound.length === 1);
  const customAlt = parseInline('前[/图片/]后', [{ kind: 'image', label: '图片', data: {}, alt: '[图没了]' }]);
  check('自定义 alt 生效', customAlt.blocks[0].text === '前[图没了]后');
  const weird = parseInline('[/神秘/]', [{ kind: 'weird', label: '神秘', data: {} }]);
  check('未知 kind 精确标签也能绑定并降级为 alt', weird.blocks[0].text === '[神秘]' && weird.degradations.length === 1 && weird.degradations[0].from === 'weird');
  const multi = parseInline('a[/图片/]b', [{ kind: 'image', label: '图片', segments: [{ type: 'image', data: { file: 'base64://M' } }, { type: 'text', text: '说明' }] }]);
  check('多段条目在原位置展开并保持顺序（相邻文本合并）', multi.blocks.length === 3 && multi.blocks[0].text === 'a' && multi.blocks[1].type === 'image' && multi.blocks[1].placeholderLabel === '[图片]' && multi.blocks[2].text === '说明b', json(multi.blocks));
  const badSegs = parseInline('[/图片/]', [{ kind: 'image', label: '图片', segments: [] , data: {} }]);
  check('空 segments 回退数据校验降级不抛错', badSegs.blocks[0].text === '[图片]' && badSegs.degradations.length === 1);
  let threw = false;
  try { parseInline('[/图片/]', [null, 3, { kind: 'image', data: { url: 'https://x' } }]); } catch { threw = true; }
  check('占位表内含非法项不抛错', threw === false);
}

console.log('\n8. escapeBoundLabels / unescapeBoundLabels');
{
  const text = '正文[/图片/]尾巴[/表情包#2/]中间[1/2]结束';
  const escaped = escapeBoundLabels(text, ['图片', '表情包']);
  check('已知标签的 [/label/] 前加反斜杠', escaped === '正文\\[/图片/]尾巴\\[/表情包#2/]中间[1/2]结束', escaped);
  check('已验证转义后解析不再绑定', parseInline(escaped, [{ kind: 'image', data: { file: 'base64://A' } }, { kind: 'image', data: { file: 'base64://B' } }]).bound.length === 0);
  check('已是转义形式保持幂等', escapeBoundLabels(escaped, ['图片', '表情包']) === escaped);
  check('未声明的标签不转义', escapeBoundLabels('[/表情包/]', ['图片']) === '[/表情包/]');
  check('复合标签按完整标签匹配', escapeBoundLabels('[/图片&表情包/]', ['图片&表情包']) === '\\[/图片&表情包/]');
  check('labels 为空原样返回', escapeBoundLabels(text, []) === text);
  check('unescape 对称往返', unescapeBoundLabels(escaped) === text, unescapeBoundLabels(escaped));
  check('unescape 不碰普通反斜杠', unescapeBoundLabels('a\\b \\n c') === 'a\\b \\n c');
  check('unescape 保留双反斜杠前缀', unescapeBoundLabels('x\\\\[/图片/]') === 'x\\\\[/图片/]');
}

console.log('\n9. expandEntry 按协议能力展开（单槽位 1..N 块）');
{
  const onebot11 = capabilitiesFor('onebot11');
  const onebot12 = capabilitiesFor('onebot12');
  const satori = capabilitiesFor('satori');
  const qq = capabilitiesFor('qq-official');
  const urlImg = expandEntry({ kind: 'image', data: { url: 'https://x/1.png' } }, onebot11);
  check('onebot11 url 图片不降级', urlImg.blocks.length === 1 && urlImg.blocks[0].type === 'image' && urlImg.degraded === undefined);
  const b64Img = expandEntry({ kind: 'image', data: { file: 'base64://AAA' } }, onebot11);
  check('onebot11 base64 图片不降级', b64Img.blocks[0].data.file === 'base64://AAA' && b64Img.degraded === undefined);
  const localImg12 = expandEntry({ kind: 'image', data: { file: '/tmp/a.png' } }, onebot12);
  check('onebot12 本地路径图片降级为 alt 文本', localImg12.blocks[0].text === '[图片]' && localImg12.degraded.from === 'image' && localImg12.degraded.to === 'text_label');
  const dataUri12 = expandEntry({ kind: 'image', data: { file: 'data:image/png;base64,AAA' } }, onebot12);
  check('onebot12 data: URI 降级', dataUri12.blocks[0].text === '[图片]' && dataUri12.degraded !== undefined);
  const atQq = expandEntry({ kind: 'at', data: { qq: '123' } }, qq);
  check('qq-official at 降级为 @123 文本', atQq.blocks[0].text === '@123 ' && atQq.degraded.from === 'at' && atQq.degraded.to === 'text');
  const atAllQq = expandEntry({ kind: 'at', data: { qq: 'all' } }, qq);
  check('qq-official @全体成员 文本', atAllQq.blocks[0].text === '@全体成员 ' && atAllQq.degraded.to === 'text');
  const atUnknown = expandEntry({ kind: 'at', data: { qq: '123' } }, capabilitiesFor('nope'));
  check('未知协议 at 降级为标签文本', atUnknown.blocks[0].text === '[@123]' && atUnknown.degraded.to === 'text_label');
  const faceQq = expandEntry({ kind: 'face', data: { id: '1' } }, qq);
  check('qq-official face 降级为 [表情] 文本', faceQq.blocks[0].text === '[表情]' && faceQq.degraded.from === 'face' && faceQq.degraded.to === 'text');
  const face12 = expandEntry({ kind: 'face', data: { id: '1' } }, onebot12);
  check('onebot12 face 不支持降级 alt', face12.blocks[0].text === '[表情]' && face12.degraded.to === 'text_label');
  const faceSatori = expandEntry({ kind: 'face', data: { id: '7' } }, satori);
  check('satori face 段不降级', faceSatori.blocks[0].type === 'face' && faceSatori.degraded === undefined);
  const file11 = expandEntry({ kind: 'file', data: { path: '/tmp/a', name: 'a.txt' } }, onebot11);
  check('onebot11 文件降级为 [文件:a.txt]', file11.blocks[0].text === '[文件:a.txt]' && file11.degraded.from === 'file');
  const fileQq = expandEntry({ kind: 'file', data: { path: '/tmp/a', name: 'a.txt' } }, qq);
  check('qq-official 文件保留 file 块', fileQq.blocks[0].type === 'file' && fileQq.degraded === undefined);
  const card11 = expandEntry({ kind: 'card', data: { markdown: '# 卡', plainText: '卡面', keyboard: { k: 1 } } }, onebot11);
  check('非官方卡片降级为纯文本', card11.blocks[0].text === '卡面' && card11.degraded.from === 'card' && card11.degraded.to === 'text');
  const cardQq = expandEntry({ kind: 'card', data: { markdown: '# 卡', plainText: '卡面', keyboard: { k: 1 } } }, qq);
  check('qq-official 卡片保留 card 块', cardQq.blocks[0].type === 'card' && cardQq.degraded === undefined);
  const quote11 = expandEntry({ kind: 'quote', data: { messageId: '123' } }, onebot11);
  check('支持引用的协议保留 quote 块', quote11.blocks[0].type === 'quote' && quote11.blocks[0].data.messageId === '123');
  const quoteUnknown = expandEntry({ kind: 'quote', data: { messageId: '123' } }, capabilitiesFor('nope'));
  check('未知协议 quote 降级', quoteUnknown.degraded !== undefined && quoteUnknown.blocks[0].text === '[引用:123]');
  const recordSatori = expandEntry({ kind: 'record', data: { url: 'https://x/a.amr' } }, satori);
  check('satori record 保留原类型', recordSatori.blocks[0].type === 'record' && recordSatori.degraded === undefined);
  const record12 = expandEntry({ kind: 'record', data: { url: 'https://x/a.amr' } }, onebot12);
  check('onebot12 record 降级为 [语音]', record12.blocks[0].text === '[语音]' && record12.degraded.to === 'text_label');
  const badEntry = expandEntry(null, onebot11);
  check('非法条目返回降级且不抛错', Array.isArray(badEntry.blocks) && badEntry.degraded !== undefined);
  const noCaps = expandEntry({ kind: 'image', data: { file: '/tmp/a.png' } }, null);
  check('不传 caps 只做结构校验（本地图片保留）', noCaps.blocks[0].type === 'image' && noCaps.degraded === undefined);
}

console.log('\n10. chunkProtected（文本按 chunkMarkdown 切；媒体/占位符原子不切开）');
{
  check('空块/空文本返回空数组', json(chunkProtected([], 100)) === '[]' && json(chunkProtected([{ type: 'text', text: '' }], 100)) === '[]');
  const merged = chunkProtected([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, { type: 'image', data: { file: 'base64://A' } }], 100);
  check('短内容合并为单块组且相邻 text 合并', merged.length === 1 && merged[0].length === 2 && merged[0][0].text === 'ab' && merged[0][1].type === 'image');
  const media = { type: 'image', data: { file: 'base64://M' }, placeholderLabel: '[图片]' };
  const blocks = [{ type: 'text', text: '一'.repeat(60) }, media, { type: 'text', text: '二'.repeat(60) }];
  const chunks = chunkProtected(blocks, 40);
  check('超长文本切成多块组', chunks.length >= 3, 'n=' + chunks.length);
  const textLenOf = (chunk) => chunk.filter((b) => b.type === 'text').reduce((sum, b) => sum + b.text.length, 0);
  check('每个块组文本长度不超过上限', chunks.every((chunk) => textLenOf(chunk) <= 40), json(chunks.map(textLenOf)));
  const mediaChunks = chunks.filter((chunk) => chunk.some((b) => b.type === 'image'));
  check('媒体块原子：只出现在一个块组且字段完整', mediaChunks.length === 1 && mediaChunks[0].filter((b) => b.type === 'image').length === 1 && mediaChunks[0].find((b) => b.type === 'image').placeholderLabel === '[图片]');
  const parts = chunks.map((chunk) => flattenBlocks(chunk, capabilitiesFor('onebot11')));
  const segTypes = parts.flatMap((p) => p.segments.map((s) => s.type));
  const nonText = segTypes.filter((t) => t !== 'text');
  const expectedText = '一'.repeat(60) + '[图片]' + '二'.repeat(60);
  check('跨块组展开后媒体顺序保持且文本不丢', nonText.join(',') === 'image' && parts.map((p) => p.text).join('') === expectedText, JSON.stringify(parts.map((p) => p.text)));
  const tiny = chunkProtected([{ type: 'text', text: '前' }, { type: 'image', data: { file: 'base64://P' }, placeholderLabel: '[图片]' }, { type: 'text', text: '后' }], 1);
  check('极小上限下占位符块不被切开', tiny.length === 2 && tiny[0].some((b) => b.type === 'image') && tiny[0].find((b) => b.type === 'image').placeholderLabel === '[图片]');
  const mediaOnly = chunkProtected([{ type: 'image', data: { file: 'base64://X' } }], 10);
  check('纯媒体单块组', mediaOnly.length === 1 && mediaOnly[0].length === 1 && mediaOnly[0][0].type === 'image');
  const quoted = chunkProtected([{ type: 'text', text: 'a' }, { type: 'quote', data: { messageId: '1' } }, { type: 'image', data: {} }], 100);
  check('quote 块原子保留在块组内', quoted.length === 1 && quoted[0].some((b) => b.type === 'quote'));
}

console.log('\n11. flattenBlocks（段数组 + 文本兜底 + 能力降级）');
{
  const onebot11 = capabilitiesFor('onebot11');
  const inline = parseInline('这是一条消息a[/图片&表情包/]这是消息a的后半段', [{ kind: 'image', data: { file: 'base64://AAA' } }]);
  const flat11 = flattenBlocks(inline.blocks, onebot11);
  check('onebot11 行内混排输出 text/image/text 段', flat11.segments.map((s) => s.type).join(',') === 'text,image,text', json(flat11.segments));
  check('段内文本与媒体顺序精确', flat11.segments[0].data.text === '这是一条消息a' && flat11.segments[1].data.file === 'base64://AAA' && flat11.segments[2].data.text === '这是消息a的后半段');
  check('text 兜底保留原占位标签', flat11.text === '这是一条消息a[图片&表情包]这是消息a的后半段');
  check('无降级记录', flat11.degradations.length === 0);

  const local12 = flattenBlocks([{ type: 'text', text: 'a' }, { type: 'image', data: { file: '/tmp/a.png' } }, { type: 'text', text: 'b' }], capabilitiesFor('onebot12'));
  check('onebot12 本地图片原地降级并合并为纯文本段', local12.segments.length === 1 && local12.segments[0].data.text === 'a[图片]b' && local12.text === 'a[图片]b');
  check('记录 image 降级', local12.degradations.length === 1 && local12.degradations[0].from === 'image' && local12.degradations[0].protocol === 'onebot12');
  const url12 = flattenBlocks([{ type: 'image', data: { url: 'https://x/a.png' } }], capabilitiesFor('onebot12'));
  check('onebot12 url 图片输出 {url}', url12.segments[0].type === 'image' && url12.segments[0].data.url === 'https://x/a.png');
  const b64_12 = flattenBlocks([{ type: 'image', data: { file: 'base64://AAA' } }], capabilitiesFor('onebot12'));
  check('onebot12 base64 作为 file_id 透传', b64_12.segments[0].data.file === 'base64://AAA');

  const satori = capabilitiesFor('satori');
  const satoriB64 = flattenBlocks([{ type: 'image', data: { file: 'base64://AAA', mime: 'image/jpeg' } }], satori);
  check('satori base64 转 data: URI 作为 src', satoriB64.segments[0].data.file === 'data:image/jpeg;base64,AAA');
  const satoriUrl = flattenBlocks([{ type: 'image', data: { url: 'https://x/a.png' } }], satori);
  check('satori url 原样', satoriUrl.segments[0].data.url === 'https://x/a.png');
  const satoriPath = flattenBlocks([{ type: 'image', data: { file: '/tmp/a.png' } }], satori);
  check('satori 本地路径降级为标签文本', satoriPath.segments[0].data.text === '[图片]' && satoriPath.degradations.length === 1);

  const milky = capabilitiesFor('milky');
  const milkySticker = flattenBlocks([{ type: 'sticker', data: { file: 'base64://S' } }], milky);
  check('milky sticker 带 sub_type=sticker', milkySticker.segments[0].type === 'image' && milkySticker.segments[0].data.sub_type === 'sticker' && milkySticker.segments[0].data.file === 'base64://S');
  const milkyPath = flattenBlocks([{ type: 'image', data: { path: '/tmp/a.png' } }], milky);
  check('milky 本地路径作为 file 透传（适配器转 file://）', milkyPath.segments[0].data.file === '/tmp/a.png');

  const qq = capabilitiesFor('qq-official');
  const qqPath = flattenBlocks([{ type: 'image', data: { path: '/tmp/a.png' } }], qq);
  check('qq-official 本地路径图片输出 {file}', qqPath.segments[0].data.file === '/tmp/a.png' && qqPath.degradations.length === 0);
  const qqAt = flattenBlocks([{ type: 'text', text: 'a' }, { type: 'at', data: { qq: '123' } }, { type: 'text', text: 'b' }], qq);
  check('qq-official at 转为文本并保持行内顺序', qqAt.segments.length === 1 && qqAt.segments[0].data.text === 'a@123 b' && qqAt.degradations[0].from === 'at');
  const qqFace = flattenBlocks([{ type: 'face', data: { id: '1' } }], qq);
  check('qq-official face 降级为 [表情]', qqFace.segments[0].data.text === '[表情]' && qqFace.degradations[0].from === 'face');

  const file11 = flattenBlocks([{ type: 'file', data: { path: '/tmp/a', name: 'a.txt' } }], onebot11);
  check('onebot11 file 降级为 [文件:a.txt] 文本', file11.segments[0].type === 'text' && file11.segments[0].data.text === '[文件:a.txt]' && file11.degradations.length === 1);

  const mix11 = flattenBlocks([{ type: 'text', text: 'a' }, { type: 'at', data: { qq: 'all' } }, { type: 'face', data: { id: '1' } }, { type: 'quote', data: { messageId: '9' } }, { type: 'text', text: 'b' }], onebot11);
  check('onebot11 at/face 段透传且 quote 不进段数组', mix11.segments.map((s) => s.type).join(',') === 'text,at,face,text' && mix11.text === 'a@全体成员 [表情]b');

  const card11 = flattenBlocks([{ type: 'card', data: { markdown: '# Title', plainText: 'Title' } }], onebot11);
  check('非官方 card 扁平化为 plainText 并降级', card11.segments[0].data.text === 'Title' && card11.degradations[0].from === 'card');
  const cardQq = flattenBlocks([{ type: 'card', data: { markdown: '# Title', plainText: 'Title' } }], qq);
  check('qq-official card 不降级（交给卡片帧）', cardQq.segments.length === 0 && cardQq.text === 'Title' && cardQq.degradations.length === 0);

  const rec12 = flattenBlocks([{ type: 'record', data: { url: 'https://x/a.amr' } }], capabilitiesFor('onebot12'));
  check('onebot12 record 降级为 [语音]', rec12.segments[0].data.text === '[语音]' && rec12.degradations[0].from === 'record');
  const recSatori = flattenBlocks([{ type: 'record', data: { url: 'https://x/a.amr' } }], satori);
  check('satori record 输出 record 段', recSatori.segments[0].type === 'record' && recSatori.segments[0].data.url === 'https://x/a.amr');

  const unknown = flattenBlocks([{ type: 'mystery', data: { text: '??' } }], onebot11);
  check('未知块有 text 时兜底为文本', unknown.segments[0].data.text === '??' && unknown.degradations.length === 0);
  const unknownNoText = flattenBlocks([{ type: 'mystery', placeholderLabel: '[X]' }], onebot11);
  check('未知块无 text 时降级标签文本', unknownNoText.segments[0].data.text === '[X]' && unknownNoText.degradations[0].from === 'mystery');
  const emptyFlat = flattenBlocks([], onebot11);
  check('空块返回空段空文本', emptyFlat.segments.length === 0 && emptyFlat.text === '' && emptyFlat.degradations.length === 0);
}

console.log('\n12. [/br/] 分气泡占位符解析（任意位置 / 转义 / 连续标记）');
{
  const r1 = parseInline('消息1[/br/]\n消息2[/br/]\n消息3', []);
  check('无条目表也能解析 [/br/]', r1.splitCount === 2 && r1.blocks.map((b) => b.type).join(',') === 'text,split,text,split,text', json(r1.blocks));
  check('切分块文本原样保留、无占位符残留', r1.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('|') === '消息1|消息2|消息3');
  check('切分标记不记 unresolved/degradations', r1.unresolved.length === 0 && r1.degradations.length === 0);
  const mid = parseInline('消息1[/br/]后面', []);
  check('行中 [/br/] 也切分（不要求行末）', mid.splitCount === 1 && mid.blocks.map((b) => b.type).join(',') === 'text,split,text' && mid.blocks[0].text === '消息1' && mid.blocks[2].text === '后面', json(mid.blocks));
  const midWithTable = parseInline('消息1[/br/]后面', [{ kind: 'image', data: { file: 'base64://A' } }]);
  check('有条目表时 [/br/] 仍切分且不消耗条目', midWithTable.splitCount === 1 && midWithTable.bound.length === 0 && midWithTable.blocks.map((b) => b.type).join(',') === 'text,split,text');
  const escEsc = parseInline('前面\\[/br/]\n后面', []);
  check('转义 \\[/br/] 输出字面 [/br/] 不切分', escEsc.splitCount === 0 && escEsc.blocks.length === 1 && escEsc.blocks[0].text === '前面[/br/]\n后面', json(escEsc.blocks));
  const escMid = parseInline('正文\\[/br/]尾部', []);
  check('文内转义 \\[/br/] 保持字面', escMid.splitCount === 0 && escMid.blocks[0].text === '正文[/br/]尾部');
  const trailing = parseInline('消息1[/br/]\n', []);
  check('末尾单独 [/br/] 产生尾部空段标记', trailing.splitCount === 1 && trailing.blocks.map((b) => b.type).join(',') === 'text,split');
  const consecutive = parseInline('消息1[/br/][/br/]\n消息2', []);
  check('连续 [/br/][/br/] 产生多个切分点（空段由翻译器丢弃）', consecutive.splitCount === 2 && consecutive.blocks.map((b) => b.type).join(',') === 'text,split,split,text' && consecutive.blocks[3].text === '消息2');
  const lines = parseInline('消息1[/br/]\n[/br/]\n消息2', []);
  check('分行连续 [/br/] 产生两个切分点', lines.splitCount === 2 && lines.blocks.map((b) => b.type).join(',') === 'text,split,split,text');
  const spaces = parseInline('消息1[/br/]   \n消息2', []);
  check('[/br/] 后可跟可选空白再接换行（空白与换行被吃掉）', spaces.splitCount === 1 && spaces.blocks[0].text === '消息1' && spaces.blocks[2].text === '消息2');
  const crlf = parseInline('消息1[/br/]\r\n消息2', []);
  check('支持 CRLF 换行', crlf.splitCount === 1 && crlf.blocks[2].text === '消息2');
  const endSpaces = parseInline('消息1[/br/]  ', []);
  check('文本末尾 [/br/] 后可跟空白', endSpaces.splitCount === 1 && endSpaces.blocks[0].text === '消息1');
  const withMedia = parseInline('文字[/图片/][/br/]\n后续', [{ kind: 'image', data: { file: 'base64://A' } }]);
  check('分气泡与行内媒体占位符共存（媒体后切点）', withMedia.splitCount === 1 && withMedia.bound.length === 1 && withMedia.blocks.map((b) => b.type).join(',') === 'text,image,split,text', json(withMedia.blocks));
  const beforeMedia = parseInline('前置[/br/]\n[/图片/]', [{ kind: 'image', data: { file: 'base64://B' } }]);
  check('切点后紧跟媒体占位符也正确', beforeMedia.splitCount === 1 && beforeMedia.blocks.map((b) => b.type).join(',') === 'text,split,image');
  const flatSplit = flattenBlocks(r1.blocks, capabilitiesFor('onebot11'));
  check('flattenBlocks 跳过切分标记（不把 [/br/] 写进正文/段）', flatSplit.segments.every((s) => s.type === 'text') && flatSplit.text === '消息1消息2消息3' && flatSplit.degradations.length === 0);
  const escBound = escapeBoundLabels('甲[/br/]\n乙', ['br']);
  check('escapeBoundLabels 可转义 [/br/] 且可往返', escBound === '甲\\[/br/]\n乙' && unescapeBoundLabels(escBound) === '甲[/br/]\n乙');
}

console.log('\n13. HTML 风格 [/img/] / [/br/] 占位符（新语法 + 拦截丢弃）');
{
  const entries = [
    { kind: 'image', label: '图片', data: { file: 'base64://DRAW' } },
    { kind: 'sticker', label: '表情包', data: { file: 'base64://STICK' }, sticker: true },
  ];
  const r1 = parseInline('图[/img/]表情[/img#2/]', entries);
  check('[/img/] 与 [/img#2/] 分别绑定绘图 image 与表情包 sticker',
    r1.bound.length === 2 && r1.blocks[0].text === '图' && r1.blocks[1].type === 'image' && r1.blocks[1].data.file === 'base64://DRAW'
      && r1.blocks[2].text === '表情' && r1.blocks[3].type === 'sticker' && r1.blocks[3].data.file === 'base64://STICK', json(r1.blocks));
  const r2 = parseInline('表情[/img#2/]和[/img/]', entries);
  check('显式编号与 FIFO 混用逆序也能各绑各的',
    r2.bound.length === 2 && r2.blocks[1].type === 'sticker' && r2.blocks[1].data.file === 'base64://STICK'
      && r2.blocks[3].type === 'image' && r2.blocks[3].data.file === 'base64://DRAW', json(r2.blocks));
  const r3 = parseInline('第一句[/br/]第二句', []);
  check('[/br/] 任意位置断开成多条消息/气泡（不要求行末）',
    r3.splitCount === 1 && r3.blocks.map((b) => b.type).join(',') === 'text,split,text'
      && r3.blocks[0].text === '第一句' && r3.blocks[2].text === '第二句' && r3.unresolved.length === 0, json(r3));
  const r3b = parseInline('第一句[/br/]\n第二句', []);
  check('[/br/] 后的换行被吃掉', r3b.splitCount === 1 && r3b.blocks[2].text === '第二句', json(r3b.blocks));
  const r3c = parseInline('前[/img/][/br/]后', [entries[0]]);
  check('[/br/] 与媒体占位符共存：同一块序列按媒体后断开',
    r3c.splitCount === 1 && r3c.blocks.map((b) => b.type).join(',') === 'text,image,split,text', json(r3c.blocks));
  const r4 = parseInline('甲\\[/br/]乙', []);
  check('转义 \\[/br/] 输出字面不切分', r4.splitCount === 0 && r4.blocks.length === 1 && r4.blocks[0].text === '甲[/br/]乙', json(r4.blocks));
  const r5 = parseInline('前[/img/]后', []);
  check('未绑定的 [/img/] 被丢弃、不把占位符原样留下，正文保留',
    r5.blocks.length === 1 && r5.blocks[0].text === '前后' && r5.unresolved.length === 1 && r5.unresolved[0].reason === 'suppressed_placeholder'
      && !json(r5.blocks).includes('[/img/]'), json(r5));
  const r6 = parseInline('A[/img/]B[/img/]C', [entries[0]]);
  check('多写一个无对应条目的 [/img/]：第一张保留、多余 token 丢弃，文字不被拦',
    r6.blocks.map((b) => b.type).join(',') === 'text,image,text' && r6.blocks[0].text === 'A' && r6.blocks[2].text === 'BC'
      && r6.unresolved.length === 1, json(r6.blocks));
  const fileOnly = [{ kind: 'file', label: '文件', data: { path: '/tmp/a' } }];
  const r8 = parseInline('前[/图片/]后', fileOnly);
  check('新语法媒体占位符绑定不到同类条目时整段 token 丢弃（不留字面）',
    r8.blocks.length === 1 && r8.blocks[0].text === '前后' && r8.unresolved.length === 1, json(r8));
  const r9 = parseInline('a[/img/]b[/img/]c', entries);
  check('同标签多个 [/img/] 按 FIFO 各消费一次',
    r9.blocks.map((b) => b.type).join(',') === 'text,image,text,sticker,text' && r9.bound.length === 2, json(r9.blocks));
  check('containsInlineMediaPlaceholder 只识别 [/.../] 媒体，旧 [图片]/转义/[/br/] 不算',
    containsInlineMediaPlaceholder('[/img/]') === true && containsInlineMediaPlaceholder('a[/img#2/]b') === true
      && containsInlineMediaPlaceholder('[图片]') === false && containsInlineMediaPlaceholder('[/br/]') === false
      && containsInlineMediaPlaceholder('\\[/img/]') === false);
  const esc = escapeBoundLabels('a[/img/]b[/br/]', ['img', 'br']);
  check('escapeBoundLabels/unescape 支持新语法 [/img/] [/br/] 往返',
    esc === 'a\\[/img/]b\\[/br/]' && unescapeBoundLabels(esc) === 'a[/img/]b[/br/]', esc);
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
