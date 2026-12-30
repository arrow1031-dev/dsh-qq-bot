#!/usr/bin/env node
/**
 * 授权续跑自测：`node test/test-flow-resume.mjs`
 *
 * 守的是一条**跨模块**的链：
 *   `/auth <6位>` → handleAuthMessage → resumeAfterAuth → `getRunTurn()(entry, frame, …)`
 * 它一头在 `gateway/auth-flow.js`，另一头在 `gateway/turn-runtime.js`，中间靠
 * `plugin.js` 注入的 `getRunTurn: () => turnRuntime.runTurn` 连接。
 *
 * 这条链曾经断过一次：turn-runtime 的工厂没把 `runTurn` 导出，`getRunTurn()` 取到
 * undefined，调用它抛 TypeError，又被链末尾的 `.catch` 吞成一行「授权后续跑失败」——
 * 用户侧表现为动态码用掉了、被拦下的任务再也没继续，而测试集当时一条用例都没覆盖到。
 * 所以这里既验行为，也验**接线形状**（第 2 节），后者才是能提前拦住同类问题的那个。
 */
import { readFileSync } from 'node:fs';
import { createTurnRuntime, QQ_SECTION_ORDERS } from '../lib/gateway/turn-runtime.js';
import { createAuthFlow } from '../lib/gateway/auth-flow.js';
import { buildPersonaHint, sanitizeDisplayName, summarizeTurnReason } from '../lib/gateway/turn-text.js';
import { MARKDOWN_STYLE_HINT } from '../lib/gateway/official-markdown.js';
import { qqMsgRootSync } from '../lib/session/workspace.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

// 工厂只需要「能把函数建出来」；真正用到的依赖都在具体调用点，这里一律给桩。
const anyDeps = () => new Proxy({}, { get: () => () => undefined });

console.log('1. turn-runtime 工厂必须导出 runTurn');
{
  const rt = createTurnRuntime(anyDeps());
  check('导出 acceptMessage', typeof rt.acceptMessage === 'function');
  check('导出 scheduleImageSweep', typeof rt.scheduleImageSweep === 'function');
  check('导出 runTurn（授权续跑靠它）', typeof rt.runTurn === 'function', '实际：' + typeof rt.runTurn);
}

console.log('2. 接线形状：plugin.js 取用的每个属性都得真的存在');
{
  // 这一节直接对着接线处验：插件写 `turnRuntime.xxx`，工厂就必须把 xxx 导出来。
  // 漏一个键不会报错，只会变成 undefined 调用——正是上面那次故障的形状。
  const source = readFileSync(new URL('../lib/gateway/plugin.js', import.meta.url), 'utf8');
  const used = [...new Set([...source.matchAll(/\bturnRuntime\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]))];
  check('插件里确实有对 turnRuntime 的取用（守卫本身没有失效）', used.length > 0, used.join(','));
  const rt = createTurnRuntime(anyDeps());
  const missing = used.filter((name) => !(name in rt));
  check('plugin.js 取的每个 turnRuntime 属性都已导出', missing.length === 0, '缺少：' + missing.join(','));
  check('plugin.js 的 getRunTurn 接的就是 runTurn', /getRunTurn:\s*\(\)\s*=>\s*turnRuntime\.runTurn/.test(source));
}

console.log('3. 续跑链端到端（真实 auth-flow + 真实工厂产物）');
{
  const state = { flow: { resume: null, active: '' }, stats: { errors: 0 } };
  const makeDeps = (getRunTurn) => new Proxy({
    TAG: '[test] ',
    getState: () => state,
    getConfig: () => ({ admin: { prefix: '/' }, auth: { owners: ['1'], superAdmins: [], grantTtlMinutes: 60 }, flow: { enabled: true } }),
    describeError: (error) => String(error && error.message ? error.message : error),
    // P1-5 logger 注入：代理对未知键返回 ()=>undefined，会把默认 console.error 也吞掉；显式给出记日志出口。
    logError: (line) => console.error(line),
    getRunTurn,
    getDeliverFlowArtifacts: () => () => Promise.resolve(),
  }, { get: (target, key) => (key in target ? target[key] : () => undefined) });

  // 3a：接线取到的是真函数（本次故障的精确复现点）
  const rt = createTurnRuntime(anyDeps());
  const wired = makeDeps(() => rt.runTurn);
  const wiredFlow = createAuthFlow(wired);
  // 照 plugin.js 的写法取一次：`() => turnRuntime.runTurn`，再调用，必须拿到函数。
  const wiredGetRunTurn = () => rt.runTurn;
  check('真实工厂 → 接线 → getRunTurn() 是函数', typeof wiredGetRunTurn() === 'function', '实际：' + typeof wiredGetRunTurn());
  wiredFlow.resumeAfterAuth(); // 没有 pending，应当安静返回
  check('没有 pending 时安静返回（不抛错、不记错）', state.stats.errors === 0 && state.flow.resume === null);

  // 3b：有 pending 时，runTurn 被调用并且参数原样传下去
  const calls = [];
  const spyDeps = makeDeps(() => (entry, frame, prompt, generation, allowDsh, quoteReply, speaker) => {
    calls.push({ entry, frame, prompt, generation, allowDsh, quoteReply, speaker });
    return Promise.resolve();
  });
  const flow = createAuthFlow(spyDeps);
  const entry = { queue: Promise.resolve(), generation: 7 };
  const frame = { group_id: '1', user_id: '2' };
  state.flow.resume = { entry, frame, speaker: null };
  flow.resumeAfterAuth();
  await entry.queue;
  check('runTurn 被调用一次', calls.length === 1, '实际 ' + calls.length);
  check('entry / frame 原样传回', calls[0] && calls[0].entry === entry && calls[0].frame === frame);
  check('generation 沿用 entry.generation', calls[0] && calls[0].generation === 7);
  check('allowDsh=true、quoteReply=false', calls[0] && calls[0].allowDsh === true && calls[0].quoteReply === false);
  check('提示词要求直接重试那个工具', Boolean(calls[0] && calls[0].prompt.includes('已完成流程授权') && calls[0].prompt.includes('不要重复申请授权')));
  check('resume 用完即清', state.flow.resume === null);
  check('续跑成功不记错误', state.stats.errors === 0);

  // 3c：反向证明——把 getRunTurn 退化成 undefined（= 这次的真实故障），链路会**静默**失败。
  // 这一条是给未来的自己看的：它不报错、不抛到用户面前，只悄悄少跑一个回合。
  const savedError = console.error;
  const logged = [];
  console.error = (line) => logged.push(String(line));
  const brokenFlow = createAuthFlow(makeDeps(() => undefined));
  const entry2 = { queue: Promise.resolve(), generation: 1 };
  state.flow.resume = { entry: entry2, frame, speaker: null };
  state.stats.errors = 0;
  brokenFlow.resumeAfterAuth();
  await entry2.queue;
  console.error = savedError;
  check('runTurn 缺失时回合不会续上（静默失败）', state.stats.errors === 1);
  check('只打一行日志、不惊动用户', logged.length === 1 && logged[0].includes('授权后续跑失败'), logged.join(' | '));
}


console.log('6. 输出风格系统提示：挂成 agent 级 section，只作用于本插件的 QQ 会话');
{
  const makeAgent = () => ({ ctx: { sections: [], sp: { section(spec) { this.calls = (this.calls || 0) + 1; this.last = spec; }, } } });
  const makeSp = (agent) => {
    agent.ctx.sp.section = (spec) => { agent.ctx.sections.push(spec); };
    return agent.ctx.sp;
  };
  const runtime = createTurnRuntime({
    TAG: '[test]', getConfig: () => ({ verbose: false, reply: { stylePrompt: '输出纯文本，不要 Markdown' } }),
    ctx: { get: () => undefined }, getState: () => ({}), describeError: (e) => String(e && e.message ? e.message : e),
  });
  const agent = makeAgent();
  agent.ctx.get = (name) => (name === 'systemPrompt' ? makeSp(agent) : undefined);
  runtime.ensureStyleSection(agent);
  runtime.ensureStyleSection(agent);
  check('只注册一次（重复调用不重复挂段）', agent.ctx.sections.length === 1, String(agent.ctx.sections.length));
  const spec = agent.ctx.sections[0] || {};
  check('段落名固定 qq:output-style', spec.name === 'qq:output-style', String(spec.name));
  check('不开模板插值（避免 {{}} 被解析）', spec.interpolate === false, String(spec.interpolate));
  check('段落序在人格之后、宿主 100 之前（order 70）', spec.order === 70, String(spec.order));
  check('text 是 provider 函数，当前返回 reply.stylePrompt',
    typeof spec.text === 'function' && spec.text() === '输出纯文本，不要 Markdown', String(typeof spec.text === 'function' ? spec.text() : spec.text).slice(0, 30));

  const emptyRuntime = createTurnRuntime({
    TAG: '[test]', getConfig: () => ({ verbose: false, reply: { stylePrompt: '' } }),
    ctx: { get: () => undefined }, getState: () => ({}), describeError: String,
  });
  const agent2 = makeAgent();
  agent2.ctx.get = (name) => (name === 'systemPrompt' ? makeSp(agent2) : undefined);
  emptyRuntime.ensureStyleSection(agent2);
  check('stylePrompt 留空就不注入（complete 人格 preset 下的退路）', agent2.ctx.sections.length === 0, String(agent2.ctx.sections.length));

  const agent3 = makeAgent();
  agent3.ctx.get = () => undefined;
  runtime.ensureStyleSection(agent3);
  check('没有 systemPrompt 服务时静默跳过', agent3.ctx.sections.length === 0);

  const agent4 = { ctx: { get() { throw new Error('boom'); } } };
  let threw = false;
  try { runtime.ensureStyleSection(agent4); } catch (error) { threw = true; }
  check('注册失败不把异常抛给回合', threw === false);
}

console.log('6b. 图片提示：改为按需动态注入（agent/pre-step），不再挂静态 qq:image-hint 段');
{
  const makeAgent = () => ({ ctx: { sections: [], handlers: [] } });
  const wire = (agent) => {
    agent.ctx.systemPrompt = { section(spec) { agent.ctx.sections.push(spec); } };
    agent.ctx.on = (event, handler, options) => { agent.ctx.handlers.push({ event, handler, options }); return () => {}; };
    agent.ctx.get = (name) => (name === 'systemPrompt' ? agent.ctx.systemPrompt : undefined);
    return agent;
  };
  const cfg = { verbose: false, reply: { stylePrompt: '风格', imageHint: '图片提示' } };
  const runtime = createTurnRuntime({
    TAG: '[test]', getConfig: () => cfg, ctx: { get: () => undefined }, getState: () => ({}), describeError: String,
  });
  const agent = wire(makeAgent());
  check('图片提示钩子挂上（返回 true）', runtime.ensureImageHintHook(agent) === true);
  check('挂的是 agent/pre-step 监听（prepend），不产生 qq:image-hint 静态段',
    agent.ctx.sections.length === 0 && agent.ctx.handlers.length === 1
      && agent.ctx.handlers[0].event === 'agent/pre-step' && agent.ctx.handlers[0].options && agent.ctx.handlers[0].options.prepend === true,
    JSON.stringify({ sections: agent.ctx.sections.map((s) => s.name), handlers: agent.ctx.handlers.map((h) => h.event) }));
  check('钩子可重复调用不重复挂', runtime.ensureImageHintHook(agent) === true && agent.ctx.handlers.length === 1);
  check('风格段与图片提示钩子可共存、互不影响', runtime.ensureStyleSection(agent) === true && agent.ctx.sections.length === 1 && agent.ctx.sections[0].name === 'qq:output-style');
  const handler = agent.ctx.handlers[0].handler;
  const textMsg = { id: 'm-text', role: 'user', content: [{ type: 'text', text: '纯文字消息' }], source: { kind: 'user' } };
  const dText = await handler({ signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [textMsg] }));
  check('纯文字步骤零注入', dText.kind === 'enter' && dText.messages.length === 1 && dText.messages[0] === textMsg);
  const imgMsg = { id: 'm-img', role: 'user', content: [{ type: 'text', text: '看 [图片<abc.png>] 图' }], source: { kind: 'user' } };
  const dImg = await handler({ signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [imgMsg] }));
  check('带图步骤注入一次带 source 的 snapshot 消息（模型可见）',
    dImg.messages.length === 2 && dImg.messages[1].source.kind === 'qq-image-hint'
      && dImg.messages[1].source.form === 'snapshot' && dImg.messages[1].source.sections[0].name === 'qq:image-hint'
      && dImg.messages[1].source.sections[0].text === '图片提示'
      && dImg.messages[1].content[0].text.includes('图片提示') && dImg.messages[1].content[0].text.includes('<system-reminder>'),
    JSON.stringify(dImg.messages[1]));
  const dAgain = await handler({ signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [imgMsg] }));
  check('同一图消息不重复注入', dAgain.messages.length === 1);
  const runtime2 = createTurnRuntime({
    TAG: '[test]', getConfig: () => ({ verbose: false, reply: { stylePrompt: '风格', imageHint: '' } }),
    ctx: { get: () => undefined }, getState: () => ({}), describeError: String,
  });
  const agent2 = wire(makeAgent());
  runtime2.ensureImageHintHook(agent2);
  const handler2 = agent2.ctx.handlers[0].handler;
  const imgMsg2 = { id: 'm-img2', role: 'user', content: [{ type: 'image', attachment: { id: 'a1' } }], source: { kind: 'user' } };
  const d2 = await handler2({ signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [imgMsg2] }));
  check('imageHint 留空就不注入（消息内回退也没内容）', d2.messages.length === 1);
  const noService = { ctx: { get: () => undefined } };
  check('没有 agent/pre-step 能力时返回 false，由消息内文本回退', runtime.ensureImageHintHook(noService) === false);
}

console.log('6c. 人格段：同一套 attachAgentSection，排在风格之前');
{
  const makeAgent = () => ({ ctx: { sections: [] } });
  const wire = (agent) => {
    agent.ctx.systemPrompt = { section(spec) { agent.ctx.sections.push(spec); } };
    agent.ctx.get = (name) => (name === 'systemPrompt' ? agent.ctx.systemPrompt : undefined);
    return agent;
  };
  const makeRuntime = (persona) => createTurnRuntime({
    TAG: '[test]',
    getConfig: () => ({ verbose: false, persona, reply: { stylePrompt: '', imageHint: '' } }),
    ctx: { get: () => undefined }, getState: () => ({}), describeError: String, buildPersonaHint,
  });
  const runtime = makeRuntime({ enabled: true, name: '小助手', text: '说话简短' });
  const agent = wire(makeAgent());
  check('人格段挂上（返回 true）', runtime.ensurePersonaSection(agent) === true);
  check('段名固定 qq:persona', agent.ctx.sections[0].name === 'qq:persona', String(agent.ctx.sections[0].name));
  check('人格排在风格之前（order 60）', agent.ctx.sections[0].order === 60, String(agent.ctx.sections[0].order));
  check('text 是 provider 函数，当前返回 buildPersonaHint 的渲染',
    typeof agent.ctx.sections[0].text === 'function' && agent.ctx.sections[0].text().includes('你是小助手'),
    String(typeof agent.ctx.sections[0].text === 'function' ? agent.ctx.sections[0].text() : agent.ctx.sections[0].text).slice(0, 40));

  const offRuntime = makeRuntime({ enabled: false, name: '小助手', text: '说话简短' });
  const agent2 = wire(makeAgent());
  check('persona.enabled=false 就不挂', offRuntime.ensurePersonaSection(agent2) === false, String(agent2.ctx.sections.length));

  const emptyRuntime = makeRuntime({ enabled: true, name: '', text: '' });
  const agent3 = wire(makeAgent());
  check('名字与设定都空就不挂', emptyRuntime.ensurePersonaSection(agent3) === false);

  const noService = { ctx: { get: () => undefined } };
  check('没有 systemPrompt 服务时返回 false，由首轮消息兜底', runtime.ensurePersonaSection(noService) === false);
}

console.log('6d. 人格/风格 provider 热更新 + section order 不撞宿主 100');
{
  const makeAgent = () => ({ ctx: { sections: [] } });
  const wire = (agent) => {
    agent.ctx.systemPrompt = { section(spec) { agent.ctx.sections.push(spec); } };
    agent.ctx.get = (name) => (name === 'systemPrompt' ? agent.ctx.systemPrompt : undefined);
    return agent;
  };
  const cfg = {
    verbose: false,
    protocol: 'onebot11',
    persona: { enabled: true, name: '小助手', text: '说话简短' },
    reply: { stylePrompt: '输出纯文本', imageHint: '' },
  };
  const runtime = createTurnRuntime({
    TAG: '[test]', getConfig: () => cfg, ctx: { get: () => undefined }, getState: () => ({}), describeError: String, buildPersonaHint,
  });
  const agent = wire(makeAgent());
  check('人格段挂上（返回 true）', runtime.ensurePersonaSection(agent) === true);
  check('风格段挂上（返回 true）', runtime.ensureStyleSection(agent) === true);
  check('回复格式段挂上（返回 true）', runtime.ensureReplyHintsSection(agent) === true);
  check('三个段各注册一次（重复调用不重复挂）',
    runtime.ensurePersonaSection(agent) === true && runtime.ensureStyleSection(agent) === true && runtime.ensureReplyHintsSection(agent) === true
      && agent.ctx.sections.length === 3,
    JSON.stringify(agent.ctx.sections.map((s) => s.name)));
  const byName = (name) => agent.ctx.sections.find((s) => s.name === name) || {};
  const personaSpec = byName('qq:persona');
  const styleSpec = byName('qq:output-style');
  const hintsSpec = byName('qq:reply-hints');
  check('三段的 text 都是 provider 函数（每次组装现算）',
    typeof personaSpec.text === 'function' && typeof styleSpec.text === 'function' && typeof hintsSpec.text === 'function');
  check('初始 provider 返回当前配置文本',
    personaSpec.text().includes('你是小助手') && styleSpec.text() === '输出纯文本',
    JSON.stringify({ p: personaSpec.text(), s: styleSpec.text() }));

  // 热更新：改配置不重新注册 section，provider 直接返回新文本（DSH 组装时自动追加替换型 system/message）
  cfg.persona = { enabled: true, name: '新名字', text: '新的设定' };
  cfg.reply.stylePrompt = '新的风格';
  check('改人格配置后 provider 返回新文本',
    personaSpec.text().includes('你是新名字') && personaSpec.text().includes('新的设定') && !personaSpec.text().includes('小助手'),
    String(personaSpec.text()));
  check('改输出风格配置后 provider 返回新文本', styleSpec.text() === '新的风格', String(styleSpec.text()));
  check('热更新不重复注册 section', agent.ctx.sections.length === 3
    && runtime.ensurePersonaSection(agent) === true && runtime.ensureStyleSection(agent) === true
    && agent.ctx.sections.length === 3);
  cfg.protocol = 'qq-official';
  check('协议切到 qq-official 后风格 provider 追加 markdown 提示', styleSpec.text() === '新的风格\n\n' + MARKDOWN_STYLE_HINT);
  cfg.reply.officialMarkdown = false;
  check('显式关闭 officialMarkdown 后只留 stylePrompt', styleSpec.text() === '新的风格', String(styleSpec.text()));

  // 配置清空/关闭：provider 返回空串（DSH 视为撤回该段指令）
  cfg.persona = { enabled: false, name: '新名字', text: '新的设定' };
  cfg.reply.stylePrompt = '';
  check('人格关闭后 provider 返回空串', personaSpec.text() === '', String(personaSpec.text()));
  check('风格清空后 provider 返回空串', styleSpec.text() === '', String(styleSpec.text()));

  // 初始为空时不注册（首轮回退路径照旧）；之后配置补齐再注册一次
  const cfg2 = { verbose: false, protocol: 'onebot11', persona: { enabled: false, name: '', text: '' }, reply: { stylePrompt: '', imageHint: '' } };
  const runtime2 = createTurnRuntime({
    TAG: '[test]', getConfig: () => cfg2, ctx: { get: () => undefined }, getState: () => ({}), describeError: String, buildPersonaHint,
  });
  const agent2 = wire(makeAgent());
  check('初始空配置不挂段（首轮回退路径保留）',
    runtime2.ensurePersonaSection(agent2) === false && runtime2.ensureStyleSection(agent2) === false && agent2.ctx.sections.length === 0);
  cfg2.persona = { enabled: true, name: '补上', text: '设定' };
  cfg2.reply.stylePrompt = '补上风格';
  check('配置补齐后下次调用注册 provider 段',
    runtime2.ensurePersonaSection(agent2) === true && runtime2.ensureStyleSection(agent2) === true && agent2.ctx.sections.length === 2);
  check('补齐后 provider 返回当前文本',
    agent2.ctx.sections[0].text().includes('补上') && agent2.ctx.sections[1].text() === '补上风格');

  // order：60/70/80，避开宿主 BEHAVIOR_PROGRESS_UPDATES:100，相对顺序稳定
  check('QQ_SECTION_ORDERS = persona 60 / outputStyle 70 / replyHints 80',
    QQ_SECTION_ORDERS.persona === 60 && QQ_SECTION_ORDERS.outputStyle === 70 && QQ_SECTION_ORDERS.replyHints === 80,
    JSON.stringify(QQ_SECTION_ORDERS));
  check('order 严格递增且三段互不重复',
    QQ_SECTION_ORDERS.persona < QQ_SECTION_ORDERS.outputStyle && QQ_SECTION_ORDERS.outputStyle < QQ_SECTION_ORDERS.replyHints
      && new Set(Object.values(QQ_SECTION_ORDERS)).size === 3);
  check('不与宿主 BEHAVIOR_PROGRESS_UPDATES:100 撞号', Object.values(QQ_SECTION_ORDERS).every((v) => v !== 100));
  const registered = agent.ctx.sections.map((s) => ({ name: s.name, order: s.order }));
  check('注册段的 order 与常量一致', registered.length === 3
    && registered.every((s) => (s.name === 'qq:persona' ? s.order === 60 : s.name === 'qq:output-style' ? s.order === 70 : s.name === 'qq:reply-hints' ? s.order === 80 : false)),
    JSON.stringify(registered));
  const mixed = [{ name: 'BEHAVIOR_PROGRESS_UPDATES', order: 100 }, ...registered]
    .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  check('与宿主 order 100 段合排：qq 段全部排在宿主段之前且相对顺序稳定',
    JSON.stringify(mixed.map((s) => s.name)) === JSON.stringify(['qq:persona', 'qq:output-style', 'qq:reply-hints', 'BEHAVIOR_PROGRESS_UPDATES']),
    JSON.stringify(mixed));
  const cfg3 = { verbose: false, protocol: 'onebot11', persona: { enabled: true, name: '排序', text: 'x' }, reply: { stylePrompt: 'y', imageHint: '' } };
  const runtime3 = createTurnRuntime({
    TAG: '[test]', getConfig: () => cfg3, ctx: { get: () => undefined }, getState: () => ({}), describeError: String, buildPersonaHint,
  });
  const agent3 = wire(makeAgent());
  runtime3.ensureReplyHintsSection(agent3);
  runtime3.ensureStyleSection(agent3);
  runtime3.ensurePersonaSection(agent3);
  const sorted3 = agent3.ctx.sections.slice()
    .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((s) => s.name);
  check('反序注册后按 order 排序仍固定 persona → output-style → reply-hints',
    JSON.stringify(sorted3) === JSON.stringify(['qq:persona', 'qq:output-style', 'qq:reply-hints']), JSON.stringify(sorted3));
}

console.log('4. 行为：授权续跑真的驱动真实 turn-runtime 的 runTurn（不再只看接线源码）');
{
  // 前面第 2 节读源码对账 turnRuntime.* 属性；这里改用真实工厂产物 + 真实 auth-flow
  // 跑一遍「pending → resumeAfterAuth → runTurn → 提取回复 → sendReply」的完整行为链。
  // 接线如果断了（例如 plugin 没把 runTurn 交给 auth-flow），这里会拿不到回复并记错。
  const messages = [];
  const replies = [];
  const agent = {
    ctx: { get: () => undefined },
    session: { deriveMessages: () => messages.slice() },
    followup(message) {
      messages.push({ id: message.id, role: 'user', content: message.content });
      messages.push({ id: 'assistant-after-resume', role: 'assistant', content: [{ type: 'text', text: '已经重新执行了被拦下的工具' }] });
    },
    whenIdle: async () => {},
  };
  const entry = { queue: Promise.resolve(), generation: 11, turns: 0, sessionId: 'flow-resume-behavior', agent };
  const state2 = { flow: { resume: null, active: '' }, stats: { errors: 0, replies: 0 } };
  const runtime = createTurnRuntime(new Proxy({
    TAG: '[test] ',
    getConfig: () => ({
      verbose: false,
      perChatSession: true,
      protocol: 'onebot11',
      protocols: {},
      persona: { enabled: false, name: '', text: '' },
      reply: { maxChars: 1000, stylePrompt: '', firstTurnHint: '', imageHint: '', ackAfterMs: 0, ackText: '', interim: false, contextHeader: true },
      proactive: {},
      auth: { owners: ['1'] },
    }),
    getState: () => state2,
    ctx: { timeout: (fn, ms) => { const t = setTimeout(fn, ms); if (typeof t.unref === 'function') t.unref(); return () => clearTimeout(t); } },
    describeError: (error) => String(error && error.message ? error.message : error),
    sendReply: (frame, text, quote) => replies.push({ frame, text, quote }),
    adminApi: { TIER_LABEL: {}, resolveAuthority: async () => ({ tier: 'owner', owner: true, sources: [] }) },
    describeImages: async () => ({ error: '', ownNames: [], replyNames: [], paths: [], descriptions: [], imageBlocks: [] }),
    buildPersonaHint,
    sanitizeDisplayName,
    summarizeTurnReason,
    streamBridge: { push() {}, end: async () => null },
    uid: () => 'qqmsg-behavior-1',
    qqMsgRootSync,
  }, { get: (target, key) => (key in target ? target[key] : () => undefined) }));

  const flowDeps = new Proxy({
    TAG: '[test] ',
    getState: () => state2,
    getConfig: () => ({ admin: { prefix: '/' }, auth: { owners: ['1'], superAdmins: [], grantTtlMinutes: 60 }, flow: { enabled: true } }),
    describeError: (error) => String(error && error.message ? error.message : error),
    getRunTurn: () => runtime.runTurn,
    getDeliverFlowArtifacts: () => () => Promise.resolve(),
  }, { get: (target, key) => (key in target ? target[key] : () => undefined) });
  const flow = createAuthFlow(flowDeps);
  const frame = { message_type: 'group', group_id: '123', user_id: '1' };
  state2.flow.resume = { entry, frame, speaker: null };
  flow.resumeAfterAuth();
  await entry.queue;

  check('真实 runtime：续跑真的跑了 runTurn 并把回复发出去', replies.length === 1 && replies[0].frame === frame && replies[0].text === '已经重新执行了被拦下的工具', JSON.stringify(replies));
  check('回复不附带引用（续跑回合 quoteReply=false）', replies[0] && replies[0].quote === false);
  check('喂给 agent 的提示词要求直接重试工具', messages.length === 2 && messages[0].role === 'user' && messages[0].content[0].text.includes('已完成流程授权') && messages[0].content[0].text.includes('不要重复申请授权'), messages[0] && messages[0].content[0].text);
  check('回合记账：turns 递增、dshAllowed=true、统计 replies=1', entry.turns === 1 && entry.dshAllowed === true && state2.stats.replies === 1, JSON.stringify({ turns: entry.turns, dshAllowed: entry.dshAllowed, stats: state2.stats }));
  check('续跑流程无错误且 resume 用完即清', state2.stats.errors === 0 && state2.flow.resume === null);
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
