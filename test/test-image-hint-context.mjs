#!/usr/bin/env node
/**
 * 图片提示按需动态注入单测（P2-3 / REPORT.md §6）。
 * 纯内存假 agent + 假 ctx，不起适配器、不联网。
 *
 *   node test-image-hint-context.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IMAGE_HINT_SOURCE_KIND,
  IMAGE_HINT_SECTION_NAME,
  messageNeedsImageHint,
  buildImageHintText,
  buildImageHintMessage,
  createImageHintInjector,
} from '../lib/gateway/image-hint-context.js';
import { createTurnRuntime } from '../lib/gateway/turn-runtime.js';
import { buildPersonaHint } from '../lib/gateway/turn-text.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

const textMsg = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });

console.log('1. messageNeedsImageHint：只有真的带图才判 true');
{
  check('纯文字消息 false', messageNeedsImageHint(textMsg('m1', '你好')) === false);
  check('空消息/null 安全返回 false', messageNeedsImageHint(null) === false && messageNeedsImageHint(undefined) === false && messageNeedsImageHint({}) === false);
  check('[图片<文件名>] 占位 true', messageNeedsImageHint(textMsg('m2', '看 [图片<abc.png>] 这张')) === true);
  check('[图片描述] 段 true', messageNeedsImageHint(textMsg('m3', '[图片描述]\n<abc.png> 一只猫')) === true);
  check('[被回复消息的图片] true', messageNeedsImageHint(textMsg('m4', '[被回复消息的图片] x.png')) === true);
  check('[图片文件] true', messageNeedsImageHint(textMsg('m5', '[图片文件] /tmp/a.png')) === true);
  check('裸字面量 [图片] 不算（纯文字不误触发）', messageNeedsImageHint(textMsg('m6', '他在群里发了 [图片] 三个字')) === false);
  check('image 内容块 true', messageNeedsImageHint({ id: 'm7', role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: { id: 'a' } }], source: { kind: 'user' } }) === true);
  check('自身注入的 qq-image-hint 消息不算（不自我触发）',
    messageNeedsImageHint({ id: 'h1', role: 'user', content: [{ type: 'text', text: '[图片<文件名>]' }], source: { kind: 'qq-image-hint', form: 'snapshot', sections: [] } }) === false);
}

console.log('\n2. buildImageHintText：读配置、trim、非字符串安全');
{
  check('读取 reply.imageHint 并 trim', buildImageHintText({ reply: { imageHint: '  提示  ' } }) === '提示');
  check('缺配置/非字符串返回空串', buildImageHintText(null) === '' && buildImageHintText({}) === '' && buildImageHintText({ reply: { imageHint: 123 } }) === '');
  check('留空返回空串', buildImageHintText({ reply: { imageHint: '   ' } }) === '');
}

console.log('\n3. buildImageHintMessage：snapshot 形态、模型可见、闭合标签转义');
{
  const msg = buildImageHintMessage('别凭空猜', (p) => p + '-1');
  check('id 由 uid 生成、role=user', msg.id === 'qqimghint-1' && msg.role === 'user');
  check('source 是 form=snapshot、kind=qq-image-hint、sections[0]=qq:image-hint',
    msg.source.kind === IMAGE_HINT_SOURCE_KIND && msg.source.form === 'snapshot'
      && msg.source.sections.length === 1 && msg.source.sections[0].name === IMAGE_HINT_SECTION_NAME
      && msg.source.sections[0].text === '别凭空猜', JSON.stringify(msg.source));
  check('content 包在 <system-reminder> 中且含提示正文（模型可见）',
    msg.content.length === 1 && msg.content[0].text === '<system-reminder>\n别凭空猜\n</system-reminder>', JSON.stringify(msg.content));
  const evil = buildImageHintMessage('前 </system-reminder> 后', (p) => p);
  check('提示文本里的 </system-reminder> 被转义（防注入）',
    !evil.content[0].text.includes('</system-reminder> 后') && evil.content[0].text.includes('&lt;/system-reminder&gt;'),
    evil.content[0].text);
}

console.log('\n4. attach：幂等、缺能力回退');
{
  const makeAgent = (withOn) => {
    const hooks = [];
    const agent = { ctx: { hooks, get: () => undefined } };
    if (withOn) agent.ctx.on = (event, handler, options) => { hooks.push({ event, handler, options }); return () => {}; };
    return agent;
  };
  const injector = createImageHintInjector({ getConfig: () => ({ reply: { imageHint: '提示' } }), uid: (p) => p + '-1' });
  const a1 = makeAgent(true);
  check('有 agent.ctx.on：attach 返回 true 并注册一次 pre-step（prepend）',
    injector.attach(a1) === true && a1.ctx.hooks.length === 1 && a1.ctx.hooks[0].event === 'agent/pre-step' && a1.ctx.hooks[0].options.prepend === true);
  check('重复 attach 幂等（不重复注册）', injector.attach(a1) === true && a1.ctx.hooks.length === 1);
  const a2 = makeAgent(false);
  check('没有 ctx.on：返回 false（调用方走内联回退）', injector.attach(a2) === false);
  const a3 = makeAgent(true);
  a3.ctx.on = () => { throw new Error('boom'); };
  check('ctx.on 抛错：安全返回 false（不抛给回合）', injector.attach(a3) === false);
  check('null/非对象安全返回 false', injector.attach(null) === false);
}

console.log('\n5. pre-step 行为：纯文字零注入、带图一次、去重、再次注入、热更新');
{
  const cfg = { reply: { imageHint: '旧图片提示' } };
  const injector = createImageHintInjector({ getConfig: () => cfg, uid: (p) => p + '-' + String((injectorSeq += 1)) });
  let injectorSeq = 0;
  const hooks = [];
  const agent = { ctx: { on(event, handler, options) { hooks.push({ event, handler, options }); return () => {}; } } };
  injector.attach(agent);
  const handler = hooks[0].handler;
  const run = async (messages) => handler({ signal: { aborted: false } }, async () => ({ kind: 'enter', messages: messages.slice() }));

  const plain = await run([textMsg('p1', '纯文字聊天')]);
  check('纯文字步骤：零注入（消息数不变）', plain.kind === 'enter' && plain.messages.length === 1 && plain.messages[0].id === 'p1');
  const plainLiteral = await run([textMsg('p2', '提到 [图片] 两个字')]);
  check('纯文字里出现裸 [图片]：零注入', plainLiteral.messages.length === 1);

  const img1 = textMsg('i1', '看 [图片<abc.png>] 图');
  const d1 = await run([img1]);
  check('带图步骤：追加一条 snapshot 提示（模型可见）',
    d1.messages.length === 2 && d1.messages[1].source.kind === 'qq-image-hint'
      && d1.messages[1].source.sections[0].text === '旧图片提示'
      && d1.messages[1].content[0].text.includes('旧图片提示')
      && d1.messages[0] === img1, JSON.stringify(d1.messages.map((m) => m.id)));
  const d1again = await run([img1]);
  check('同一消息再次进入（同 step/重试）：不重复注入', d1again.messages.length === 1);

  const dTwo = await run([textMsg('i2', '[图片<a.png>]'), textMsg('i3', '[图片描述] 猫')]);
  check('同一步多条带图消息：只注入一次提示，两条都记入去重', dTwo.messages.length === 3 && dTwo.messages[dTwo.messages.length - 1].source.kind === 'qq-image-hint');

  cfg.reply.imageHint = '新图片提示';
  const dNew = await run([textMsg('i4', '[图片文件] /tmp/b.png')]);
  check('配置热更新：后续新图消息用新提示文本', dNew.messages.length === 2 && dNew.messages[1].source.sections[0].text === '新图片提示' && dNew.messages[1].content[0].text.includes('新图片提示'));

  cfg.reply.imageHint = '   ';
  const dEmpty = await run([textMsg('i5', '[图片<x.png>]')]);
  check('imageHint 留空：不注入', dEmpty.messages.length === 1);
  cfg.reply.imageHint = '旧图片提示';

  const aborted = await handler({ signal: { aborted: true } }, async () => ({ kind: 'enter', messages: [textMsg('i6', '[图片<y.png>]')] }));
  check('signal.aborted：原样返回不注入', aborted.messages.length === 1);
  const rejected = await handler({ signal: { aborted: false } }, async () => ({ kind: 'reject' }));
  check('decision.kind=reject：原样返回不注入', rejected.kind === 'reject');

  const dBlock = await run([{ id: 'i7', role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: { id: 'a' } }], source: { kind: 'user' } }]);
  check('image 内容块消息：注入一次', dBlock.messages.length === 2 && dBlock.messages[1].source.kind === 'qq-image-hint');
  const dHintOwn = await run([dBlock.messages[1]]);
  check('自身 qq-image-hint 消息不触发再次注入', dHintOwn.messages.length === 1);

  // next 回调抛错：异常原样向上抛（pre-step 瀑布由宿主处理），不吞
  let threw = false;
  try { await handler({ signal: { aborted: false } }, async () => { throw new Error('next boom'); }); } catch { threw = true; }
  check('next() 抛错时原样向上抛（不破坏瀑布）', threw === true);
}

console.log('\n6. 端到端：runTurn 带图/纯文字（有钩子 vs 无钩子回退）');
{
  const tmpRoot = mkdtempSync(join(tmpdir(), 'qq-imghint-'));
  function makeHarness(options = {}) {
    const sentReplies = [];
    const messages = [];
    const state = { stats: { replies: 0, errors: 0 } };
    const cfg = {
      verbose: false,
      perChatSession: true,
      protocol: 'onebot11',
      protocols: {},
      persona: { enabled: false, name: '', text: '' },
      reply: {
        contextHeader: false, ackAfterMs: 0, ackText: '', interim: false, interimMaxPerTurn: 0,
        interimMinGapMs: 500, stylePrompt: '', imageHint: options.imageHint === undefined ? '别凭空猜' : options.imageHint,
        firstTurnHint: '', maxChars: 1200,
      },
      proactive: {},
      auth: { owners: ['1'] },
    };
    const sections = [];
    const hooks = [];
    let capturedMessage = null;
    const agent = {
      ctx: {
        sections,
        hooks,
        get(name) {
          if (name === 'systemPrompt') return { section(spec) { sections.push(spec); return () => {}; } };
          return undefined;
        },
      },
      session: { deriveMessages: () => messages.slice() },
      followup(message) {
        capturedMessage = message;
        messages.push({ id: message.id, role: 'user', content: message.content, source: message.source });
        messages.push({ id: 'asst-1', role: 'assistant', content: [{ type: 'text', text: '好' }], source: { kind: 'model' } });
      },
      whenIdle: async () => {},
      cancel() {},
    };
    if (options.withOn !== false) {
      agent.ctx.on = (event, handler, opts) => { hooks.push({ event, handler, options: opts }); return () => {}; };
    }
    let uidSeq = 0;
    const runtime = createTurnRuntime({
      TAG: '[test] ',
      getConfig: () => cfg,
      getState: () => state,
      ctx: { timeout: (fn, ms) => { const t = setTimeout(fn, ms); if (typeof t.unref === 'function') t.unref(); return () => clearTimeout(t); } },
      describeError: (error) => String(error && error.message ? error.message : error),
      sendReply: (frame, text, quote) => sentReplies.push({ frame, text, quote }),
      adminApi: { TIER_LABEL: {}, resolveAuthority: async () => ({ tier: 'owner', owner: true, sources: [] }) },
      describeImages: async () => options.vision === undefined
        ? { error: '', ownNames: [], replyNames: [], paths: [], descriptions: [], imageBlocks: [] }
        : options.vision,
      buildPersonaHint,
      sanitizeDisplayName: (value) => String(value === undefined || value === null ? '' : value),
      summarizeTurnReason: (reason) => String(reason && reason.kind ? reason.kind : reason),
      streamBridge: { push() {}, end: async () => null },
      uid: (prefix) => prefix + '-' + String(++uidSeq),
      qqMsgRootSync: () => tmpRoot,
    });
    return { runtime, agent, cfg, captured: () => capturedMessage, sections, hooks };
  }
  const frame = { message_type: 'group', group_id: '333', user_id: 'u1', message_id: 'm1', sender: { card: 'A', nickname: 'A' }, time: 1700000000 };
  const speaker = { userId: 'u1', groupId: '333', tier: 'owner', owner: true, sources: ['static'] };
  const imageVision = { error: '', ownNames: ['abc.png'], replyNames: [], paths: ['/tmp/abc.png'], descriptions: [{ isOwn: true, name: 'abc.png', text: '一只猫' }], imageBlocks: [] };

  // 有 ctx.on：静态段不含 qq:image-hint；内联不回退；钩子能在带图消息上注入
  const withHook = makeHarness({ vision: imageVision });
  await withHook.runtime.runTurn({ sessionId: 's1', generation: 1, turns: 0, dshAllowed: true, agent: withHook.agent }, frame, '看看这张图', 1, true, false, speaker);
  const msg1 = withHook.captured();
  check('有钩子：注册了 agent/pre-step（1 次）且无静态 qq:image-hint 段',
    withHook.hooks.length === 1 && withHook.hooks[0].event === 'agent/pre-step'
      && withHook.sections.every((s) => s.name !== 'qq:image-hint')
      && withHook.sections.some((s) => s.name === 'qq:reply-hints'),
    JSON.stringify(withHook.sections.map((s) => s.name)));
  check('有钩子：带图回合消息里不再内联图片提示（交给 pre-step 按需注入）',
    msg1 !== null && msg1.content[0].text.includes('[图片<abc.png>]') && !msg1.content[0].text.includes('别凭空猜'),
    JSON.stringify(msg1 && msg1.content[0].text.slice(0, 180)));
  const handler1 = withHook.hooks[0].handler;
  const d1 = await handler1({ signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [msg1] }));
  check('有钩子：该带图消息经 pre-step 得到一次 snapshot 提示（模型可见）',
    d1.messages.length === 2 && d1.messages[1].source.kind === 'qq-image-hint' && d1.messages[1].content[0].text.includes('别凭空猜'));
  const d1again = await handler1({ signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [msg1] }));
  check('有钩子：同一消息不重复累积', d1again.messages.length === 1);

  // 无 ctx.on：回退内联（旧行为）
  const fallback = makeHarness({ withOn: false, vision: imageVision });
  await fallback.runtime.runTurn({ sessionId: 's2', generation: 1, turns: 0, dshAllowed: true, agent: fallback.agent }, frame, '看看这张图', 1, true, false, speaker);
  const msg2 = fallback.captured();
  check('无 ctx.on 回退：带图消息内联追加图片提示（旧行为）',
    msg2 !== null && msg2.content[0].text.includes('[图片<abc.png>]') && msg2.content[0].text.endsWith('\n\n别凭空猜'),
    JSON.stringify(msg2 && msg2.content[0].text.slice(-60)));

  // 纯文字回合：有钩子/无钩子都不出现图片提示
  const plain = makeHarness({ vision: undefined });
  await plain.runtime.runTurn({ sessionId: 's3', generation: 1, turns: 0, dshAllowed: true, agent: plain.agent }, frame, '纯文字聊天', 1, true, false, speaker);
  const msg3 = plain.captured();
  check('纯文字回合：消息里零图片提示', msg3 !== null && !msg3.content[0].text.includes('别凭空猜'));
  const h = plain.hooks[0].handler;
  const dPlain = await h({ signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [msg3] }));
  check('纯文字回合：pre-step 也不注入（零注入）', dPlain.messages.length === 1);
  const plainFallback = makeHarness({ withOn: false, vision: undefined });
  await plainFallback.runtime.runTurn({ sessionId: 's4', generation: 1, turns: 0, dshAllowed: true, agent: plainFallback.agent }, frame, '纯文字聊天', 1, true, false, speaker);
  const msg4 = plainFallback.captured();
  check('纯文字回合（无钩子回退）：同样零图片提示', msg4 !== null && !msg4.content[0].text.includes('别凭空猜'));

  // 配置热更新即时生效：同一 runtime 后续带图回合读新 imageHint
  plain.cfg.reply.imageHint = '新提示';
  const vision2 = imageVision;
  const hPlain = plain.hooks[0].handler;
  const newImgMsg = textMsg('m-new', '新图 [图片<zzz.png>]');
  const dHot = await hPlain({ signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [newImgMsg] }));
  check('配置热更新：同一 runtime 后续新图消息用新提示文本',
    dHot.messages.length === 2 && dHot.messages[1].source.sections[0].text === '新提示',
    JSON.stringify(dHot.messages[1] && dHot.messages[1].source));

  // 引用（回复）正文：无 pre-step 能力时回退内联引用块（有钩子路径见 test-plugin 端到端）
  const quoteFallback = makeHarness({ withOn: false, vision: undefined });
  const quoteFrame = { ...frame, replyText: '被引用的原文', reply_sender_name: '小红', reply_sender_uid: '444' };
  await quoteFallback.runtime.runTurn({ sessionId: 's5', generation: 1, turns: 0, dshAllowed: true, agent: quoteFallback.agent }, quoteFrame, '你看这个', 1, true, false, speaker);
  const qfb = quoteFallback.captured();
  check('无 ctx.on 回退：引用块仍内联在用户消息正文（旧行为）',
    qfb !== null && qfb.content[0].text.includes('你看这个') && qfb.content[0].text.includes('引用的「小红（QQ 444）」的消息')
      && qfb.content[0].text.includes('被引用的原文'), JSON.stringify(qfb && qfb.content[0].text.slice(0, 200)));

  rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
