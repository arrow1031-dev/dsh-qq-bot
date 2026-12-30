#!/usr/bin/env node
/**
 * 开放行内占位符端到端（P1-4）：模型/工具可输出 [/img/] / [/img#n/] / [/br/] 等 HTML 风格占位符；旧 [图片] 仅作普通字面文本，不再解析。
 * 经 outbox/翻译器还原为既有 send 帧；覆盖 REPORT §4.4 与 split-placeholder-spec 的必测用例。
 *   node test/test-inline-placeholders.mjs
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOutbox } from '../lib/message/outbound/outbox.js';
import { createOutboundService } from '../lib/gateway/outbound.js';
import { parseInline, containsInlineMediaPlaceholder } from '../lib/message/outbound/placeholders.js';
import { createReplyMediaRegistry, conversationKeyOf } from '../lib/gateway/reply-media.js';
import { buildReplyHints } from '../lib/gateway/reply-hints.js';
import { createTurnRuntime } from '../lib/gateway/turn-runtime.js';
import { createTools } from '../lib/tools/index.js';
import { buildPersonaHint } from '../lib/gateway/turn-text.js';
import { qqMsgRootSync } from '../lib/session/workspace.js';
import { ensureDshToolsLink } from './dsh-tools-link.mjs';
import { fileURLToPath } from 'node:url';

const dshToolsReady = ensureDshToolsLink(fileURLToPath(new URL('..', import.meta.url)));
let pass = 0;
let fail = 0;
let skips = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const json = (v) => JSON.stringify(v);
const imgPh = (label = '图片', file = 'base64://AAA') => ({ kind: 'image', label, data: { file } });

async function runOutbound(protocol, replyCfg, frame, text, opts) {
  const frames = [];
  const cfg = { protocol, reply: { maxChars: 1200, officialMarkdown: true, ...(replyCfg || {}) } };
  let outbox;
  outbox = createOutbox({
    getConfig: () => cfg,
    writeToAdapter: (f) => { frames.push(f); return true; },
    receiptTimeoutMs: 2,
  });
  const outbound = createOutboundService({ getConfig: () => cfg, outbox });
  const result = await outbound.sendReply(frame, text, opts);
  return { frames, result };
}

console.log('1. reply-media 登记表：token / 顺序 / 消费即清');
{
  const reg = createReplyMediaRegistry();
  check('conversationKeyOf：target / messageType+targetId / 字符串同口径',
    conversationKeyOf({ kind: 'group', id: '123' }) === 'group-123'
      && conversationKeyOf({ messageType: 'private', targetId: '9' }) === 'private-9'
      && conversationKeyOf('group-1') === 'group-1' && conversationKeyOf(null) === '');
  const a = reg.add('group-1', { kind: 'image', label: '图片', data: { file: 'base64://AAA' } });
  const b = reg.add('group-1', { kind: 'sticker', label: '表情包', data: { file: 'base64://BBB' }, sticker: true });
  check('首条 token 为 [/img/]，同回合第二条带 #n（[/img#2/]）', a.token === '[/img/]' && b.token === '[/img#2/]', json({ a, b }));
  check('peek 只看不消费、按登记顺序', reg.peek('group-1').length === 2 && reg.peek('group-1')[0].kind === 'image' && reg.peek('group-1')[1].kind === 'sticker');
  check('不同会话目标互相隔离', reg.size('group-2') === 0);
  const taken = reg.take('group-1');
  check('take 取出并清空（用完即清）', taken.length === 2 && reg.size('group-1') === 0 && reg.peek('group-1').length === 0);
  reg.add('group-3', { kind: 'image', data: { file: 'base64://X' } });
  reg.clear('group-3');
  check('clear 清掉指定会话登记', reg.size('group-3') === 0);
}

console.log('\n2. 行内媒体占位符：文本+媒体混排走 outbox 单帧保序（§4.4）');
{
  const frame = { message_type: 'group', group_id: '123', message_id: '9001' };
  const ph = [imgPh()];
  // onebot11（段数组）：单帧 message=[text,image,text]，引用只在首帧
  const r11 = await runOutbound('onebot11', {}, frame, '这是一条消息a[/图片&表情包/]这是消息a的后半段', { quote: true, placeholders: ph });
  const f11 = r11.frames[0] || {};
  check('onebot11：单帧、无拆分', r11.frames.length === 1 && f11.type === 'send' && f11.message_type === 'group', json(r11.frames));
  check('onebot11：message 段数组精确 [text,image,text]',
    Array.isArray(f11.message) && f11.message.length === 3 && f11.message.map((s) => s.type).join(',') === 'text,image,text'
      && f11.message[0].data.text === '这是一条消息a' && f11.message[1].data.file === 'base64://AAA' && f11.message[2].data.text === '这是消息a的后半段',
    json(f11.message));
  check('onebot11：frame.text 兜底保留原标签且带引用', f11.text === '这是一条消息a[图片&表情包]这是消息a的后半段' && f11.reply_to === 9001, json({ text: f11.text, reply_to: f11.reply_to }));
  check('outbound 返回编译结果带 degradations 数组', Array.isArray(r11.result.degradations));

  // satori（XML 串由适配器拼）：仍是单帧段数组保序 + channel_id 透传按能力
  const rSat = await runOutbound('satori', {}, frame, '前[/图片/]后', { quote: false, placeholders: ph });
  const fSat = rSat.frames[0] || {};
  check('satori：单帧段数组 [text,image,text]', rSat.frames.length === 1 && Array.isArray(fSat.message)
    && fSat.message.map((s) => s.type).join(',') === 'text,image,text'
    && fSat.message[1].data.file === 'data:image/png;base64,AAA', json(fSat));

  // 纯媒体单条（没有前后文本）也走同一帧，不另起纯文本
  const rOnly = await runOutbound('onebot11', {}, frame, '[/图片/]', { quote: false, placeholders: ph });
  const fOnly = rOnly.frames[0] || {};
  check('单媒体占位：[/图片/] 单帧 message=[image]', rOnly.frames.length === 1 && Array.isArray(fOnly.message) && fOnly.message.length === 1 && fOnly.message[0].type === 'image', json(fOnly));
}

console.log('\n3. 协议降级：qq-official 默认原标签降级 / 配置有序多帧');
{
  const frame = { message_type: 'group', group_id: '123', message_id: '9001' };
  const ph = [imgPh()];
  const rDef = await runOutbound('qq-official', {}, frame, '前a[/图片&表情包/]后b', { quote: true, placeholders: ph });
  const fDef = rDef.frames[0] || {};
  check('qq-official 默认：单帧纯文本、保留原标签', rDef.frames.length === 1 && fDef.text === '前a[图片&表情包]后b' && !('message' in fDef) && fDef.markdown === fDef.text, json(fDef));
  check('qq-official 默认：记 1 条 inline_image→text_label 降级 + degraded',
    rDef.result.degraded === 'text_label' && rDef.result.degradations.length === 1
      && rDef.result.degradations[0].from === 'inline_image' && rDef.result.degradations[0].to === 'text_label', json(rDef.result.degradations));

  const rSeq = await runOutbound('qq-official', { inlineSequence: true }, frame, '前a[/图片&表情包/]后b', { quote: true, placeholders: ph });
  const types = rSeq.frames.map((f) => (Array.isArray(f.message) ? 'media' : 'text')).join(',');
  check('qq-official + inlineSequence：有序多帧 text→media→text',
    rSeq.frames.length === 3 && types === 'text,media,text' && rSeq.frames[0].text === '前a' && rSeq.frames[1].message[0].data.file === 'base64://AAA' && rSeq.frames[2].text === '后b', json(rSeq.frames));
  check('qq-official 有序多帧：引用只在首帧、标 degraded=inline_sequence',
    rSeq.frames[0].reply_to === 9001 && rSeq.frames[1].reply_to === undefined && rSeq.frames[2].reply_to === undefined && rSeq.result.degraded === 'inline_sequence',
    json({ degraded: rSeq.result.degraded, reply_to: rSeq.frames.map((f) => f.reply_to) }));
  check('qq-official 有序多帧：降级记录为 inline_image→sequence', rSeq.result.degradations.some((d) => d.from === 'inline_image' && d.to === 'sequence'));
}

console.log('\n4. [/br/] 与媒体占位符混发（split-placeholder-spec）');
{
  const frame = { message_type: 'group', group_id: '123', message_id: '9001' };
  const ph = [imgPh()];
  const r = await runOutbound('onebot11', {}, frame, '前面a[/图片&表情包/]后面b[/br/]\n第二段', { quote: true, placeholders: ph });
  check('[/br/]+媒体：切成 2 条消息', r.frames.length === 2, json(r.frames.map((f) => f.text)));
  const first = r.frames[0] || {};
  const second = r.frames[1] || {};
  check('第一条消息内部仍同帧 [text,image,text] 保序',
    Array.isArray(first.message) && first.message.map((s) => s.type).join(',') === 'text,image,text'
      && first.message[0].data.text === '前面a' && first.message[2].data.text === '后面b', json(first.message));
  check('第二条是纯文本、无残留 [/br/]', second.text === '第二段' && !('message' in second));
  check('引用只在首条（第二条无 reply_to）', first.reply_to === 9001 && second.reply_to === undefined, json({ a: first.reply_to, b: second.reply_to }));

  // 转义：反斜杠转义的分气泡/媒体占位符按字面输出
  const rEsc = await runOutbound('onebot11', {}, frame, '字面\\[/br/]不切，字面\\[/图片/]不绑', { quote: false, placeholders: ph });
  const escText = rEsc.frames[0] ? rEsc.frames[0].text : '';
  check('\\[/br/] 与 \\[/图片/] 都按字面输出，不切分', rEsc.frames.length === 1 && escText === '字面[/br/]不切，字面[/图片/]不绑' && !('message' in rEsc.frames[0]), json(escText));
  const parsedEsc = parseInline('字面\\[/图片/]不绑', ph);
  check('\\[/图片/] 不绑定条目（无 bound、纯文本）', parsedEsc.bound.length === 0 && parsedEsc.blocks.length === 1 && parsedEsc.blocks[0].text === '字面[/图片/]不绑');

  // 每条独立降级 + 空段丢弃：qq-official 默认下每个 unit 各自降级为标签文本
  const ph2 = [imgPh('图片', 'base64://ONE'), imgPh('图片', 'base64://TWO')];
  const rDeg = await runOutbound('qq-official', {}, frame, '前a[/图片/]后b[/br/]\n第二段[/图片/]后c', { quote: true, placeholders: ph2 });
  check('qq-official+[/br/]：两条各自独立降级为标签文本',
    rDeg.frames.length === 2 && rDeg.frames[0].text === '前a[图片]后b' && rDeg.frames[1].text === '第二段[图片]后c'
      && rDeg.frames[0].reply_to === 9001 && rDeg.frames[1].reply_to === undefined, json(rDeg.frames.map((f) => ({ t: f.text, r: f.reply_to }))));
  check('qq-official+[/br/]：降级记录按 unit 各一条（2 条）', rDeg.result.degradations.filter((d) => d.from === 'inline_image' && d.to === 'text_label').length === 2, json(rDeg.result.degradations));
  check('连续/末尾 [/br/] 丢弃空段', (await runOutbound('onebot11', {}, frame, '甲[/br/][/br/]\n', { placeholders: [] })).frames.length === 1);
  // 无占位符纯文本快路径不回归：无 message 字段
  const rPlain = await runOutbound('onebot11', {}, frame, '普通文本', { quote: false, placeholders: ph });
  check('文本没写占位符时纯文本快路径（不自动附媒体）', rPlain.frames.length === 1 && !('message' in rPlain.frames[0]) && rPlain.frames[0].text === '普通文本', json(rPlain.frames[0]));
}

console.log('\n5. containsInlineMediaPlaceholder：流式关闭判据');
{
  check('[/img/] / [/表情包/] / [/图片&表情包#2/] → true',
    containsInlineMediaPlaceholder('[/img/]') === true && containsInlineMediaPlaceholder('x[/表情包/]y') === true
      && containsInlineMediaPlaceholder('x[/图片&表情包#2/]y') === true);
  check('\\[/img/] 转义 / [/br/] / 旧 [图片] / 未知 [1/2] → false',
    containsInlineMediaPlaceholder('\\[/img/]') === false && containsInlineMediaPlaceholder('[/br/]') === false
      && containsInlineMediaPlaceholder('[图片]') === false && containsInlineMediaPlaceholder('[1/2]') === false && containsInlineMediaPlaceholder('普通文本') === false);
}

console.log('\n6. turn-runtime：流式回复遇媒体占位符自动关闭 stream，并把占位符交给 sendReply');
{
  const messages = [];
  let uidSeq = 0;
  const pushes = [];
  const ends = [];
  const cancels = [];
  const replies = [];
  const replyMedia = createReplyMediaRegistry();
  const agent = {
    ctx: { get: () => undefined },
    session: { deriveMessages: () => messages.slice() },
    followup(message) {
      messages.push({ id: message.id, role: 'user', content: message.content, source: message.source });
      const added = replyMedia.add('private-u1', { kind: 'image', label: '图片', data: { file: 'base64://AAA' } });
      messages.push({ id: 'asst-1', role: 'assistant', content: [{ type: 'text', text: '前面' + added.token + '后面' }], source: { kind: 'model' } });
    },
    async whenIdle() {},
  };
  const cfg = {
    protocol: 'qq-official', protocols: { qqOfficial: { streaming: true } },
    reply: { contextHeader: false, ackAfterMs: 0, ackText: '', interim: false, interimMaxPerTurn: 0, interimMinGapMs: 500, stylePrompt: '', imageHint: '', firstTurnHint: '', maxChars: 1200 },
    persona: { enabled: false, name: '', text: '' }, session: { fixedName: false }, commandPrefix: '',
  };
  const state = { stats: { replies: 0 } };
  const runtime = createTurnRuntime({
    TAG: '[test]', getConfig: () => cfg, getState: () => state,
    ctx: { timeout: (cb, ms) => { const t = setTimeout(cb, ms); if (t.unref) t.unref(); return () => clearTimeout(t); } },
    describeError: String,
    sendReply: (frame, text, opts) => { replies.push({ frame, text, opts }); return Promise.resolve({ ok: true }); },
    adminApi: { TIER_LABEL: {} },
    describeImages: async () => ({ error: '', ownNames: [], replyNames: [], paths: [], descriptions: [], imageBlocks: [] }),
    streamBridge: { push: (...a) => pushes.push(a), end: async (k) => { ends.push(k); return { ok: true, sent: 1 }; }, cancel: (k) => cancels.push(k) },
    uid: (p) => p + '-' + String(++uidSeq), qqMsgRootSync, sanitizeDisplayName: (v) => String(v ?? ''), buildPersonaHint, replyMedia,
  });
  const entry = { sessionId: 'sess-inline-1', generation: 1, turns: 0, dshAllowed: true, agent };
  const frame = { message_type: 'private', user_id: 'u1', message_id: 'm1', sender: { card: '', nickname: 'u' }, images: 0, text: 'hi' };
  await runtime.runTurn(entry, frame, 'hi', 1, true, false, { userId: 'u1', groupId: null, tier: 'owner', owner: true, sources: [] });
  check('流式启动后遇媒体占位符：cancel stream、不 end', cancels.length === 1 && cancels[0] === 'o:u1:m1' && ends.length === 0 && pushes.length === 1);
  check('改走普通发送并带上 placeholders（对象形态第三参）',
    replies.length === 1 && replies[0].text === '前面[/img/]后面' && replies[0].opts && replies[0].opts.quote === false
      && Array.isArray(replies[0].opts.placeholders) && replies[0].opts.placeholders.length === 1 && replies[0].opts.placeholders[0].data.file === 'base64://AAA', json(replies));
  check('本回合媒体登记已消费清空（不跨回合残留）', replyMedia.size('private-u1') === 0);
  check('回合计数照常 +1', state.stats.replies === 1 && entry.turns === 1);
}

console.log('\n7. 模型提示段：buildReplyHints 动态读配置且稳定（不破坏缓存）');
{
  const cfg11 = { protocol: 'onebot11', reply: { inlineSequence: false } };
  const a = buildReplyHints(cfg11);
  const b = buildReplyHints(cfg11);
  check('同一配置下两次构建逐字相同（不随回合变化 → 缓存稳定）', a === b && a.length > 0);
  check('提示含 [/br/] 分气泡与转义（不再提 cut）', a.includes('[/br/]') && a.includes('\\[/br/]') && !a.includes('[/cut/]') && !a.includes('[/split/]'));
  check('提示含 HTML 风格行内占位符用法、多图编号与字面转义',
    a.includes('[/img/]') && a.includes('[/img#2/]') && a.includes('\\[/img/]') && a.includes('同一条消息') && a.includes('[/br/]'));
  const qqDefault = buildReplyHints({ protocol: 'qq-official', reply: { inlineSequence: false } });
  check('qq-official 默认：提示说明会原地降级为文字标签', qqDefault.includes('降级为文字标签') && qqDefault.includes('[/img/]'));
  const qqSeq = buildReplyHints({ protocol: 'qq-official', reply: { inlineSequence: true } });
  check('qq-official + inlineSequence：提示改为有序多条消息', qqSeq.includes('拆成多条消息') && qqSeq.includes('[/br/]') && qqSeq !== qqDefault);

  // ensureReplyHintsSection：挂成独立 section（provider 函数），重复调用不重复挂
  const makeAgent = () => ({ ctx: { sections: [] } });
  const wire = (agent) => {
    agent.ctx.systemPrompt = { section(spec) { agent.ctx.sections.push(spec); } };
    agent.ctx.get = (name) => (name === 'systemPrompt' ? agent.ctx.systemPrompt : undefined);
    return agent;
  };
  const runtime = createTurnRuntime({ TAG: '[t]', getConfig: () => cfg11, ctx: { get: () => undefined }, getState: () => ({}), describeError: String });
  const agent = wire(makeAgent());
  check('ensureReplyHintsSection 挂上（返回 true）', runtime.ensureReplyHintsSection(agent) === true);
  check('段名 qq:reply-hints、order 80、不插值', agent.ctx.sections[0].name === 'qq:reply-hints' && agent.ctx.sections[0].order === 80 && agent.ctx.sections[0].interpolate === false);
  check('text 是动态 provider 函数（读当前配置）', typeof agent.ctx.sections[0].text === 'function' && agent.ctx.sections[0].text() === buildReplyHints(cfg11));
  check('重复调用不重复挂段', runtime.ensureReplyHintsSection(agent) === true && agent.ctx.sections.length === 1);
  const noSp = { ctx: { get: () => undefined } };
  check('没有 systemPrompt 服务返回 false（由首轮消息兜底）', runtime.ensureReplyHintsSection(noSp) === false);
}

console.log('\n8. 工具可返回行内占位符：qq_sticker send=false（qq_draw 同路）');
{
  if (dshToolsReady !== true) {
    skips += 5;
    console.log('  [SKIP] 环境缺 @deepseek-ai/dsh-tools：工具返回占位符断言跳过（5 项）');
  } else {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'qq-inline-tool-'));
    try {
      const stickerDir = join(tmpRoot, 'sticker');
      const stickerPath = join(stickerDir, 'sticker.png');
      try { rmSync(stickerDir, { recursive: true, force: true }); } catch { /* ignore */ }
      const registered = [];
      const toolsService = { register(def) { registered.push(def); return () => {}; }, guard() { return () => {}; }, get() { return undefined; } };
      const toolsCtx = { get: (name) => (name === 'tools' ? toolsService : undefined), effect: (fn) => fn() };
      const { mkdirSync } = await import('node:fs');
      mkdirSync(stickerDir, { recursive: true });
      writeFileSync(stickerPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), { flag: 'w' });
      const cfg = {
        protocol: 'onebot11', auth: { owners: ['1'], guestToolAllow: [] }, admin: { allowConsole: false, prefix: '/' },
        sticker: { enabled: true }, group: {}, session: {}, reply: {}, protocols: {}, vision: {}, flowAuth: {}, valve: {},
      };
      const cfgProxy = new Proxy(cfg, { get: (target, key) => (key in target ? target[key] : {}) });
      const replyMedia = createReplyMediaRegistry();
      const entry = {
        key: 'group-777', sessionId: 'sess-tool', turns: 0, sessionId2: '',
        speaker: { userId: '1', groupId: '777', tier: 'owner', owner: true, sources: [] },
        turnSpeaker: { userId: '1', groupId: '777', tier: 'owner', owner: true, sources: [] },
        currentFrame: { message_type: 'group', group_id: '777', user_id: '1' },
        groupId: '777', queue: Promise.resolve(), generation: 0,
      };
      let gateDecisions = 0;
      let gateRecords = 0;
      let gateAllowed = true;
      const tools = createTools({
        getConfig: () => cfgProxy, state: { connected: true, stats: {} }, ctx: toolsCtx, replyMedia,
        callAdapterAction: async () => ({ ok: false, error: 'no-action' }), describeError: (e) => String(e && e.message ? e.message : e),
        entryForAgent: () => entry, net: { proxyStatus: { hasProxy: () => false }, traffic: {} },
        resolveAuthority: async () => ({ tier: 'owner', owner: true, userId: '1', groupId: '777', perms: new Set(['query']), sources: [] }),
        hasPerm: () => true, describeAuthority: () => '', groupInScope: () => true, permissionList: ['query', 'mute', 'kick'],
        runWebSearch: async () => ({ ok: true, count: 0, sources: [], text: '' }), meFindMoli: () => undefined, meMoliFetchText: async () => '',
        runImageSearch: async () => [], uploadToHost: async () => ({ host: 'h', url: 'https://x' }), imgSearchSoutubotFile: async () => [], imgSearchTraceMoeFile: async () => [],
        meIsAllowedImageFile: () => false, downloadImage: async () => null, askVision: async () => '',
        qqMsgRootSync: () => tmpRoot, currentAdapterPath: () => '/tmp/adapter.mjs',
        writeToAdapter: () => true, writeToAdapterAsync: async () => true,
        ownerSettings: { SPECS: {}, checkCaller: () => ({ ok: false }) }, flowAuthApi: { enabled: () => false },
        sticker: {
          ensureFresh: async () => ({ ok: true }),
          pick: () => ({ path: stickerPath, item: { file: 'sticker.png', tags: [], desc: '测试' } }),
          status: async () => ({ untagged: 0, dir: stickerDir }),
          resolveDir: () => stickerDir,
        },
        stickerGate: { decide: () => { gateDecisions += 1; return { allowed: gateAllowed, reason: gateAllowed ? '' : '本群一小时内已发到上限' }; }, record: () => { gateRecords += 1; } },
        runProactiveTickFor: async () => ({ ok: false }),
      });
      await tools.registerTools();
      const stickerTool = registered.find((t) => t.name === 'qq_sticker');
      check('qq_sticker 工具注册成功且带 send 参数', stickerTool !== undefined && typeof stickerTool.execute === 'function'
        && stickerTool.parameters?.properties?.send !== undefined);
      const res = await stickerTool.execute({ action: 'send', id: 'sticker.png', send: false }, { agent: { sessionId: 'sess-tool' } });
      check('qq_sticker send=false：走闸门放行后返回 HTML 风格行内 token（[/img/]）',
        res.ok === true && res.inline === true && res.sent === false && res.placeholder === '[/img/]' && gateDecisions === 1 && gateRecords === 1, json(res));
      gateAllowed = false;
      const pendingBeforeDenied = replyMedia.size('group-777');
      const resDenied = await stickerTool.execute({ action: 'send', id: 'sticker.png', send: false }, { agent: { sessionId: 'sess-tool' } });
      check('qq_sticker send=false 也被闸门拦：只跳过表情包、不建占位符（正文可照常发）',
        resDenied.ok === true && resDenied.sent === false && resDenied.skipped === true && resDenied.placeholder === undefined
          && gateDecisions === 2 && gateRecords === 1 && replyMedia.size('group-777') === pendingBeforeDenied, json(resDenied));
      gateAllowed = true;
      const taken = replyMedia.take('group-777');
      check('媒体登记进本会话表（kind=sticker、data 为 base64）',
        taken.length === 1 && taken[0].kind === 'sticker' && taken[0].label === '表情包' && String(taken[0].data.file).startsWith('base64://'), json(taken));
      // 模型正文保留占位符 → outbox 解析成带图段数组（inline-only 路径由 turn-runtime 交给 sendReply）
      const frame = { message_type: 'group', group_id: '777', message_id: 'm1' };
      const r = await runOutbound('onebot11', {}, frame, '晚安[/img/]', { quote: false, placeholders: taken });
      check('把占位符写进回复正文：同帧 [text,image] 保序', r.frames.length === 1 && Array.isArray(r.frames[0].message)
        && r.frames[0].message.map((s) => s.type).join(',') === 'text,image' && r.frames[0].message[0].data.text === '晚安', json(r.frames[0]));
    } finally {
      try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

console.log('\n9. 单回合绘图+表情包共存、[/br/] 分气泡、拦截/未登记占位符不泄漏');
{
  const frame = { message_type: 'group', group_id: '777', message_id: 'm1' };
  const reg = createReplyMediaRegistry();
  const draw = reg.add('group-9', { kind: 'image', label: '图片', data: { file: 'base64://DRAW' } });
  const sticker = reg.add('group-9', { kind: 'sticker', label: '表情包', data: { file: 'base64://STICK' }, sticker: true });
  check('同回合绘图+表情包 token 不冲突（[/img/]、[/img#2/]）', draw.token === '[/img/]' && sticker.token === '[/img#2/]', json({ draw, sticker }));
  const taken = reg.take('group-9');
  const combined = await runOutbound('onebot11', {}, frame, '看图' + draw.token + '表情' + sticker.token, { quote: false, placeholders: taken });
  check('绘图+表情包同帧单气泡保序：文字/图片交错且无占位符残留',
    combined.frames.length === 1 && Array.isArray(combined.frames[0].message)
      && combined.frames[0].message.map((s) => s.type).join(',') === 'text,image,text,image'
      && combined.frames[0].message[0].data.text === '看图'
      && combined.frames[0].message[1].data.file === 'base64://DRAW'
      && combined.frames[0].message[2].data.text === '表情'
      && combined.frames[0].message[3].data.file === 'base64://STICK'
      && !JSON.stringify(combined.frames).includes('[/img'), json(combined.frames[0]));
  const reg2 = createReplyMediaRegistry();
  const draw2 = reg2.add('group-9', { kind: 'image', label: '图片', data: { file: 'base64://DRAW2' } });
  const sticker2 = reg2.add('group-9', { kind: 'sticker', label: '表情包', data: { file: 'base64://STICK2' }, sticker: true });
  const taken2 = reg2.take('group-9');
  const reversed = await runOutbound('onebot11', {}, frame, '表情' + sticker2.token + '图' + draw2.token, { quote: false, placeholders: taken2 });
  check('把 [/img#2/] 放前、[/img/] 放后仍各绑各的（不串图）',
    reversed.frames.length === 1 && reversed.frames[0].message.map((s) => s.type).join(',') === 'text,image,text,image'
      && reversed.frames[0].message[1].data.file === 'base64://STICK2'
      && reversed.frames[0].message[2].data.text === '图'
      && reversed.frames[0].message[3].data.file === 'base64://DRAW2', json(reversed.frames[0]));
  const brOnly = await runOutbound('onebot11', { bubbleSplit: true, bubbleGapMinMs: 0, bubbleGapMaxMs: 0 }, frame, '第一行[/br/]第二行', { quote: false });
  check('[/br/] 断成两条独立消息（即使开着自动气泡拆分也不泄漏格式符）',
    brOnly.frames.length === 2 && brOnly.frames[0].text === '第一行' && brOnly.frames[1].text === '第二行'
      && !JSON.stringify(brOnly.frames).includes('[/br/]'), json(brOnly.frames));
  const dropped = await runOutbound('onebot11', {}, frame, '正文[/img/]继续[/img#2/]', { quote: false });
  check('被拦截/未登记的 [/img/] 占位符不原样输出，只发文字',
    dropped.frames.length === 1 && dropped.frames[0].text === '正文继续' && !('message' in dropped.frames[0])
      && !JSON.stringify(dropped.frames).includes('[/img'), json(dropped.frames));
  const reg3 = createReplyMediaRegistry();
  const onlySticker = reg3.add('group-9', { kind: 'sticker', label: '表情包', data: { file: 'base64://STICK3' }, sticker: true });
  const taken3 = reg3.take('group-9');
  const partial = await runOutbound('onebot11', {}, frame, '图[/img/]文[/img#2/]', { quote: false, placeholders: taken3 });
  check('多写的未登记 [/img#2/] 被丢弃，已登记表情包与前后文字照常同泡发出',
    partial.frames.length === 1 && partial.frames[0].message.map((s) => s.type).join(',') === 'text,image,text'
      && partial.frames[0].message[0].data.text === '图' && partial.frames[0].message[1].data.file === 'base64://STICK3'
      && partial.frames[0].message[2].data.text === '文' && !JSON.stringify(partial.frames).includes('[/img'), json(partial.frames[0]));
  // 只有文字 + 被拦的占位符：文本仍然发出，不因图片被拦把整句吞掉
  const textKept = await runOutbound('onebot11', {}, frame, '只发文字[/img/]', { quote: false });
  check('表情包/图片被拦时整句文字仍照常发出（只拦图不拦文本）',
    textKept.frames.length === 1 && textKept.frames[0].text === '只发文字' && !('message' in textKept.frames[0]), json(textKept.frames));
}

console.log('\n10. 分气泡格式符 [/br/]（行中可用、不泄漏）与普通换行');
{
  const frame = { message_type: 'group', group_id: '777', message_id: 'm1' };
  const brInline = await runOutbound('onebot11', {}, frame, '第一句[/br/]第二句', { quote: false });
  check('行中 [/br/] 切成两条独立消息且不残留原文',
    brInline.frames.length === 2 && brInline.frames[0].text === '第一句' && brInline.frames[1].text === '第二句'
      && !JSON.stringify(brInline.frames).includes('[/br/]'), json(brInline.frames));
  const brNl = await runOutbound('onebot11', {}, frame, '第一句[/br/]\n第二句', { quote: false });
  check('[/br/] 后紧跟换行时换行被吃掉，第二条不臃肿',
    brNl.frames.length === 2 && brNl.frames[0].text === '第一句' && brNl.frames[1].text === '第二句', json(brNl.frames));
  const plainNl = await runOutbound('onebot11', {}, frame, '第一行\n第二行', { quote: false });
  check('同气泡普通换行不做占位符处理（仍是旧的一条消息带换行）',
    plainNl.frames.length === 1 && plainNl.frames[0].text === '第一行\n第二行', json(plainNl.frames));
}

console.log('\n' + pass + '/' + (pass + fail) + ' 项通过' + (skips > 0 ? '（另有 ' + skips + ' 项跳过）' : ''));
if (fail > 0) { console.log('行内占位符端到端自测失败'); process.exit(1); }
console.log('行内占位符端到端自测通过');
process.exit(0);
