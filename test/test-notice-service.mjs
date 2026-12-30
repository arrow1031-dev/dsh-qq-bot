#!/usr/bin/env node
/**
 * SessionNoticeService + NoticeKind + TurnRunner 通知回合单测（P1-2）。
 * 纯内存假 agent/inbox + stub createUserMessage，不起适配器、不联网。
 *
 *   node test-notice-service.mjs
 */
import { createSessionNoticeService } from '../lib/session/notice-service.js';
import { createNoticeKinds, boundNoticeSummary, normalizeNoticeReply, buildProactiveStrategyText } from '../lib/session/notice-kinds.js';
import { createTurnRunner } from '../lib/gateway/turn-runner.js';
import { createTurnQueue } from '../lib/session/turn-queue.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

/** 假 agent：记录 followup/steer/send/inject，带 inbox（nextTurn/nextStep + remove）。 */
function makeAgent(options = {}) {
  const log = [];
  const inbox = { nextTurn: [], nextStep: [], remove(id) { const at = inbox.nextTurn.findIndex((m) => m.id === id); if (at >= 0) { inbox.nextTurn.splice(at, 1); return true; } const b = inbox.nextStep.findIndex((m) => m.id === id); if (b >= 0) { inbox.nextStep.splice(b, 1); return true; } return false; } };
  const messages = [];
  const agent = {
    id: 'agent-1',
    status: 'idle',
    inbox,
    log,
    messages,
    options: { provider: 'p', model: 'm' },
    model: { current: () => ({ provider: 'p', model: 'm' }), select(sel) { log.push({ type: 'model.select', sel }); } },
    ctx: { get: () => undefined },
    session: { deriveMessages: () => messages.slice() },
    followup(message) {
      log.push({ type: 'followup', message });
      inbox.nextTurn.push(message);
      if (options.noTurn !== true) {
        messages.push({ id: message.id, role: 'user', content: message.content, source: message.source });
        if (options.reply !== undefined && options.reply !== '') {
          messages.push({ id: 'asst-' + messages.length, role: 'assistant', content: [{ type: 'text', text: options.reply }], source: { kind: 'model' } });
        }
      }
    },
    steer(message) { log.push({ type: 'steer', message }); inbox.nextStep.push(message); },
    send(message, target, wakeup) { log.push({ type: 'send', target, wakeup, message }); if (target === 'next-turn') inbox.nextTurn.push(message); else inbox.nextStep.push(message); },
    inject(message) { log.push({ type: 'inject', message }); inbox.nextStep.push(message); },
    async whenIdle() { if (options.hang === true) return await new Promise(() => {}); },
    cancel(cause) { log.push({ type: 'cancel', cause }); },
  };
  return agent;
}

const cfgOn = { proactive: { enabled: true }, flowAuth: { enabled: true } };
const createMessageStub = (input) => {
  const seq = createMessageStub.seq = (createMessageStub.seq || 0) + 1;
  return { id: 'msg-' + String(seq), role: 'user', content: input.content, source: input.source };
};

console.log('1. NoticeKind 注册表与消息构造');
{
  const kinds = createNoticeKinds();
  check('内置 4 种通知：proactive / reminder / flow-resume / system',
    JSON.stringify(kinds.list().sort()) === JSON.stringify(['flow-resume', 'proactive', 'reminder', 'system']), JSON.stringify(kinds.list()));
  check('proactive 不唤醒关闭时可用：enabled 读配置', kinds.get('proactive').enabled({ proactive: { enabled: false } }) === false && kinds.get('proactive').enabled(cfgOn) === true);
  check('flow-resume enabled 读 flowAuth.enabled', kinds.get('flow-resume').enabled({ flowAuth: { enabled: false } }) === false && kinds.get('flow-resume').enabled({ flowAuth: { enabled: true } }) === true);
  check('system 默认不唤醒（wake=false）', kinds.get('system').wake === false);
  let threw = false;
  try { kinds.register({ id: 'x', sourceKind: 'user', buildContent: () => 'x' }); } catch { threw = true; }
  check('kind:user 的通知被拒绝', threw === true);
  check('缺 buildContent 的注册被拒绝', (() => { try { kinds.register({ id: 'y' }); return false; } catch { return true; } })());
  check('summary 截断 ≤120 并以省略号结尾', boundNoticeSummary('长'.repeat(200)).length === 120 && boundNoticeSummary('长'.repeat(200)).endsWith('…'));
  check('静默标记归一', normalizeNoticeReply('') === '' && normalizeNoticeReply('[静默]') === '' && normalizeNoticeReply('(静默)') === '' && normalizeNoticeReply('说话') === '说话');
}

console.log('\n2. deliver：source.form=notice、summary≤120、kind 非 user、createUserMessage 注入');
{
  const notices = createSessionNoticeService({ getConfig: () => cfgOn, createUserMessage: createMessageStub, boundContextSummary: boundNoticeSummary });
  const agent = makeAgent({ reply: '好的' });
  const entry = { key: 'group-1', agent };
  const res = await notices.deliver({ entry, kind: 'proactive', cue: { topic: '打球' }, delivery: 'wake' });
  check('deliver 成功并返回 messageId', res.accepted === true && typeof res.messageId === 'string' && res.messageId.startsWith('msg-'), JSON.stringify(res));
  const msg = agent.log[0] && agent.log[0].message;
  check('投递走 agent.followup（wake）', agent.log[0] && agent.log[0].type === 'followup');
  check('source.form=notice 且 kind=qq-proactive（非 user）', msg && msg.source && msg.source.form === 'notice' && msg.source.kind === 'qq-proactive' && msg.source.kind !== 'user', JSON.stringify(msg && msg.source));
  check('summary 非空且 ≤120', typeof msg.source.summary === 'string' && msg.source.summary.length > 0 && msg.source.summary.length <= 120, JSON.stringify(msg.source.summary));
  check('正文含 [主动发言] 与 qq_history 引导', msg.content[0].text.includes('[主动发言]') && msg.content[0].text.includes('qq_history'));
  check('role 是 user（通知以 user 角色进历史，但 source 声明 notice）', msg.role === 'user');
  const long = await notices.deliver({ entry, kind: 'proactive', cue: { topic: '长'.repeat(200) }, delivery: 'wake' });
  const msg2 = agent.log[1] && agent.log[1].message;
  check('超长 topic 的 summary 仍被截到 ≤120', long.accepted === true && msg2.source.summary.length <= 120, String(msg2 && msg2.source.summary.length));
  const unknown = await notices.deliver({ entry, kind: 'nope' });
  check('未知 kind 拒绝（unknown-kind）', unknown.accepted === false && unknown.reason === 'unknown-kind');
  const disabled = await notices.deliver({ entry: { key: 'g', agent }, kind: 'proactive', delivery: 'wake' });
  const noticesOff = createSessionNoticeService({ getConfig: () => ({ proactive: { enabled: false } }), createUserMessage: createMessageStub });
  const off = await noticesOff.deliver({ entry: { key: 'g', agent }, kind: 'proactive' });
  check('kind.enabled=false 时拒绝（disabled）', off.accepted === false && off.reason === 'disabled');
  const noAgent = await notices.deliver({ entry: { key: 'g', agent: null }, kind: 'proactive' });
  check('无 agent 拒绝（no-agent）', noAgent.accepted === false && noAgent.reason === 'no-agent');
  const guard = await notices.deliver({ entry: { key: 'g', agent, guardUnavailable: true }, kind: 'proactive' });
  check('guardUnavailable 拒绝（guard-unavailable）', guard.accepted === false && guard.reason === 'guard-unavailable');
}

console.log('\n3. delivery 语义：wake / steer / next-step / silent');
{
  const notices = createSessionNoticeService({ getConfig: () => cfgOn, createUserMessage: createMessageStub });
  const a1 = makeAgent();
  await notices.deliver({ entry: { key: 'g1', agent: a1 }, kind: 'proactive', delivery: 'wake' });
  check('wake → agent.followup', a1.log.length === 1 && a1.log[0].type === 'followup');
  const a2 = makeAgent();
  await notices.deliver({ entry: { key: 'g2', agent: a2 }, kind: 'proactive', delivery: 'steer' });
  check('steer → agent.steer', a2.log.length === 1 && a2.log[0].type === 'steer');
  const a3 = makeAgent();
  await notices.deliver({ entry: { key: 'g3', agent: a3 }, kind: 'system', delivery: 'next-step', cue: { title: '提示', text: '看看这个' } });
  check('next-step → agent.send(msg,"next-step",false)（不唤醒）', a3.log.length === 1 && a3.log[0].type === 'send' && a3.log[0].target === 'next-step' && a3.log[0].wakeup === false, JSON.stringify(a3.log[0] && { t: a3.log[0].type, target: a3.log[0].target, wakeup: a3.log[0].wakeup }));
  const a4 = makeAgent();
  await notices.deliver({ entry: { key: 'g4', agent: a4 }, kind: 'system', delivery: 'silent', cue: { text: '只做上下文' } });
  check('silent → agent.inject（不唤醒）', a4.log.length === 1 && a4.log[0].type === 'inject');
  const noFollow = makeAgent();
  delete noFollow.followup;
  const res = await notices.deliver({ entry: { key: 'g5', agent: noFollow }, kind: 'proactive', delivery: 'wake' });
  check('wake 在只有 send 的 agent 上退化为 send(msg,"next-turn",true)', res.accepted === true && noFollow.log[0].type === 'send' && noFollow.log[0].target === 'next-turn' && noFollow.log[0].wakeup === true);
  const noSteer = makeAgent();
  delete noSteer.steer;
  const bad = await notices.deliver({ entry: { key: 'g6', agent: noSteer }, kind: 'proactive', delivery: 'steer' });
  check('agent 不支持该 delivery → unsupported-delivery', bad.accepted === false && bad.reason === 'unsupported-delivery');
  const badDelivery = await notices.deliver({ entry: { key: 'g6', agent: noSteer }, kind: 'proactive', delivery: 'loud' });
  check('未知 delivery → bad-delivery', badDelivery.accepted === false && badDelivery.reason === 'bad-delivery');
}

console.log('\n4. 去重 / 取消 / markConsumed / 清理');
{
  let clock = 1000;
  const notices = createSessionNoticeService({ getConfig: () => cfgOn, createUserMessage: createMessageStub, now: () => clock, dedupeTtlMs: 5000 });
  const agent = makeAgent();
  const entry = { key: 'group-9', agent };
  const first = await notices.deliver({ entry, kind: 'proactive', dedupeKey: 'k1' });
  const dup = await notices.deliver({ entry, kind: 'proactive', dedupeKey: 'k1' });
  check('同 dedupeKey 在 TTL 内被去重（duplicate）', first.accepted === true && dup.accepted === false && dup.reason === 'duplicate' && dup.messageId === first.messageId);
  clock += 6000;
  const again = await notices.deliver({ entry, kind: 'proactive', dedupeKey: 'k1' });
  check('TTL 过后同 key 可再次投递', again.accepted === true);
  // cancel：撤回 inbox 里的排队消息并清 dedupe 记录
  const a2 = makeAgent();
  const e2 = { key: 'group-10', agent: a2 };
  const r2 = await notices.deliver({ entry: e2, kind: 'system', delivery: 'silent', dedupeKey: 'k2', cue: { text: 'x' } });
  check('silent 投递进了 nextStep', a2.inbox.nextStep.length === 1);
  const cancelled = notices.cancel(e2, r2.messageId);
  check('cancel 从 inbox 撤回并清记录', cancelled === true && a2.inbox.nextStep.length === 0 && notices.pendingNotices().every((n) => n.messageId !== r2.messageId));
  check('cancel 支持只传 messageId（记录里带 agent）', notices.cancel('nope') === false);
  check('cancel 后再用同 dedupeKey 可投递（去重记录已清）', (await notices.deliver({ entry: e2, kind: 'system', delivery: 'silent', dedupeKey: 'k2', cue: { text: 'y' } })).accepted === true);
  const a3 = makeAgent();
  const e3 = { key: 'group-11', agent: a3 };
  await notices.deliver({ entry: e3, kind: 'system', delivery: 'silent', dedupeKey: 'k3', cue: { text: '1' } });
  await notices.deliver({ entry: e3, kind: 'system', delivery: 'silent', dedupeKey: 'k4', cue: { text: '2' } });
  const cleared = notices.cancelEntry(e3);
  check('cancelEntry 清理该条目全部在途通知', cleared === 2 && a3.inbox.nextStep.length === 0, String(cleared));
  const pendingList = notices.pendingNotices();
  check('cancelEntry 后该条目的 pending 记录清空', pendingList.every((n) => n.entryKey !== 'group-11'), JSON.stringify(pendingList));
  const a4 = makeAgent();
  const r4 = await notices.deliver({ entry: { key: 'g12', agent: a4 }, kind: 'system', delivery: 'silent' });
  check('markConsumed 丢弃本地记录', notices.markConsumed(r4.messageId) === true && notices.pendingNotices().every((n) => n.messageId !== r4.messageId));
  const stats = notices.stats();
  check('stats 计数：delivered/deduped/cancelled 有记录', stats.delivered >= 7 && stats.deduped >= 1 && stats.cancelled >= 3 && stats.rejected === 0, JSON.stringify(stats));
  const inbox = notices.inboxOf({ key: 'g', agent: a4 });
  check('inboxOf 只读返回 inbox 消息', Array.isArray(inbox) && inbox.length === 1);
}

console.log('\n5. 路由解算（deliver 传 route 而不是 entry）');
{
  const notices = createSessionNoticeService({
    getConfig: () => cfgOn,
    createUserMessage: createMessageStub,
    resolveEntry: async (route) => ({ key: route.entryKey, agent: makeAgent(), sessionId: route.sessionId }),
  });
  const res = await notices.deliver({ route: { entryKey: 'group-7', sessionId: 'qqbot-group-7' }, kind: 'proactive' });
  check('route 经 resolveEntry 解析后投递成功', res.accepted === true && res.entryKey === 'group-7', JSON.stringify(res));
  const bad = await notices.deliver({ kind: 'proactive' });
  check('既没 entry 也没 route → no-entry', bad.accepted === false && bad.reason === 'no-entry');
}

console.log('\n6. TurnRunner 通知回合：guest 身份 / 静默 / 显式 MessageTarget / 超时');
{
  function makeRunner(agentOptions = {}, runnerOptions = {}) {
    const sent = [];
    const notices = createSessionNoticeService({ getConfig: () => cfgOn, createUserMessage: createMessageStub });
    const agent = makeAgent(agentOptions);
    const entry = { key: 'group-55', sessionId: 'qqbot-group-55', generation: 1, turns: 0, dshAllowed: true, agent };
    const seenSpeakers = [];
    const cleaned = [];
    const origFollowup = agent.followup.bind(agent);
    agent.followup = (message) => { seenSpeakers.push(entry.turnSpeaker); origFollowup(message); };
    const turnQueue = createTurnQueue({ log: () => {} });
    const runner = createTurnRunner({
      TAG: '[test]',
      getConfig: () => ({ proactive: { enabled: true, idleTimeoutMs: runnerOptions.idleTimeoutMs === undefined ? 1000 : runnerOptions.idleTimeoutMs }, flowAuth: { enabled: true } }),
      getState: () => ({}),
      describeError: (e) => String(e && e.message ? e.message : e),
      turnQueue,
      noticeService: notices,
      outbound: { send: async (target, text, opts) => { sent.push({ target, text, opts }); return { ok: true }; } },
      cleanupImageCache: async (e) => { cleaned.push(e); },
      ...(runnerOptions.refTimers === true ? { timers: { setTimeout: (fn, ms) => ({ handle: setTimeout(fn, ms) }), clearTimeout: (wrapped) => { if (wrapped && wrapped.handle) clearTimeout(wrapped.handle); } } } : {}),
      log: () => {},
    });
    return { runner, entry, agent, sent, seenSpeakers, notices, turnQueue, cleaned };
  }

  const ok = makeRunner({ reply: '接一句' });
  const res = await ok.runner.runNoticeTurn(ok.entry, { kind: 'proactive', groupId: '55', cue: { topic: '打球' } });
  check('通知回合正常结束：发出回复', res.ok === true && res.sent === true && res.text === '接一句' && ok.sent.length === 1, JSON.stringify(res));
  check('通知回合内身份固定 guest（owner=false、groupId=群号）',
    ok.seenSpeakers.length === 1 && ok.seenSpeakers[0] && ok.seenSpeakers[0].owner === false && ok.seenSpeakers[0].tier === 'guest' && ok.seenSpeakers[0].groupId === '55',
    JSON.stringify(ok.seenSpeakers));
  check('通知回合结束：turnSpeaker 清理、dshAllowed 恢复',
    Object.prototype.hasOwnProperty.call(ok.entry, 'turnSpeaker') === false && ok.entry.dshAllowed === true,
    JSON.stringify({ tp: ok.entry.turnSpeaker, dsh: ok.entry.dshAllowed }));
  check('出站用显式 MessageTarget（kind=group, id=55），不伪造 frame',
    ok.sent.length === 1 && ok.sent[0].target && ok.sent[0].target.kind === 'group' && ok.sent[0].target.id === '55' && ok.sent[0].opts.source.kind === 'proactive',
    JSON.stringify(ok.sent[0] && { target: ok.sent[0].target, source: ok.sent[0].opts && ok.sent[0].opts.source }));
  check('通知回合结束后 pendingTurns 归零', ok.turnQueue.pendingOf(ok.entry) === 0);
  check('通知回合正常结算会清理会话图片缓存（qq_history 下载的原图在此列）',
    ok.cleaned.length === 1 && ok.cleaned[0] === ok.entry, JSON.stringify(ok.cleaned.length));
  check('策略 section 挂在 systemPrompt 上（qq:proactive, order 210）', (() => {
    // agent.ctx.get 没有 systemPrompt 时安全返回 false；再验有 systemPrompt 的 agent
    const r = makeRunner();
    const specs = [];
    r.agent.ctx = { get: (name) => (name === 'systemPrompt' ? { section: (spec) => { specs.push(spec); return () => {}; } } : undefined) };
    r.runner.ensureProactiveSection(r.agent);
    return specs.length === 1 && specs[0].name === 'qq:proactive' && specs[0].order === 210 && typeof specs[0].text === 'function' && specs[0].interpolate === false;
  })());
  check('策略 provider 读配置：proactive 关闭时返回空串、开启时含访客边界',
    (() => {
      const r = makeRunner();
      const specs = [];
      r.agent.ctx = { get: (name) => (name === 'systemPrompt' ? { section: (spec) => { specs.push(spec); return () => {}; } } : undefined) };
      r.runner.ensureProactiveSection(r.agent);
      const provider = specs[0].text;
      const on = provider({});
      return typeof on === 'string' && on.includes('访客权限') && on.includes('[静默]');
    })());

  // 静默：模型输出 [静默] → 不发送，不记账
  const silent = makeRunner({ reply: '[静默]' });
  const resS = await silent.runner.runNoticeTurn(silent.entry, { kind: 'proactive', groupId: '55' });
  check('模型输出 [静默] → 静默丢弃、不出站', resS.ok === true && resS.sent === false && resS.reason === 'silent' && silent.sent.length === 0, JSON.stringify(resS));

  // 空回复
  const empty = makeRunner({ reply: '' });
  const resE = await empty.runner.runNoticeTurn(empty.entry, { kind: 'proactive', groupId: '55' });
  check('空回复 → 静默丢弃、不出站', resE.ok === true && resE.sent === false && resE.reason === 'silent' && empty.sent.length === 0, JSON.stringify(resE));

  // 超时
  const hang = makeRunner({ hang: true }, { idleTimeoutMs: 20, refTimers: true });
  const resT = await hang.runner.runNoticeTurn(hang.entry, { kind: 'proactive', groupId: '55' });
  check('超时：返回 timeout、不发送、cancel({kind:disposed}) 残留回合',
    resT.ok === false && resT.reason === 'timeout' && hang.sent.length === 0
      && hang.agent.log.some((item) => item.type === 'cancel' && item.cause && item.cause.kind === 'disposed'),
    JSON.stringify({ res: resT, log: hang.agent.log.map((x) => x.type) }));
  check('超时：保留 guest 快照与 dshAllowed=false（fail-closed）',
    hang.entry.turnSpeaker && hang.entry.turnSpeaker.owner === false && hang.entry.dshAllowed === false && hang.turnQueue.pendingOf(hang.entry) === 0,
    JSON.stringify({ tp: hang.entry.turnSpeaker, dsh: hang.entry.dshAllowed, pending: hang.turnQueue.pendingOf(hang.entry) }));
  check('超时通知回合不立即清理图片缓存（残留回合可能还在用图，交给 sweep 兜底）', hang.cleaned.length === 0, String(hang.cleaned.length));

  // guardUnavailable：不投递
  const guard = makeRunner();
  guard.entry.guardUnavailable = true;
  const resG = await guard.runner.runNoticeTurn(guard.entry, { kind: 'proactive', groupId: '55' });
  check('guardUnavailable → 拒绝通知回合（不投递）', resG.ok === false && resG.reason === 'guard-unavailable' && guard.agent.log.length === 0);

  // 两段式发言模型：回合内切换，结束切回
  const model = makeRunner({ reply: '切换后' });
  const resM = await model.runner.runNoticeTurn(model.entry, { kind: 'proactive', groupId: '55', model: { provider: 'sp', model: 'sm' } });
  const selects = model.agent.log.filter((x) => x.type === 'model.select').map((x) => x.sel);
  check('通知回合支持临时切换发言模型并在结束后切回',
    resM.sent === true && selects.length === 2 && selects[0].provider === 'sp' && selects[0].model === 'sm' && selects[1].provider === 'p' && selects[1].model === 'm',
    JSON.stringify(selects));

  // 去重：同一 dedupeKey 第二次不再开回合
  const dedupe = makeRunner({ reply: '说一次' });
  const r1 = await dedupe.runner.runNoticeTurn(dedupe.entry, { kind: 'proactive', groupId: '55', dedupeKey: 'd1' });
  const r2 = await dedupe.runner.runNoticeTurn(dedupe.entry, { kind: 'proactive', groupId: '55', dedupeKey: 'd1' });
  check('同 dedupeKey 第二次投递被拒（duplicate）+ 不设 busy、pendingTurns 归零',
    r1.sent === true && r2.ok === false && r2.reason === 'duplicate' && dedupe.sent.length === 1 && dedupe.turnQueue.pendingOf(dedupe.entry) === 0,
    JSON.stringify({ r1, r2, sent: dedupe.sent.length }));

  // 用户回合与通知回合共用同一 TurnQueue：交替执行不互相覆盖身份
  const shared = makeRunner({ reply: '通知回合' });
  const order = [];
  const runner2 = createTurnRunner({
    TAG: '[test]', getConfig: () => ({ proactive: { enabled: true, idleTimeoutMs: 1000 }, flowAuth: { enabled: true } }),
    getState: () => ({}), describeError: String, turnQueue: shared.turnQueue, noticeService: shared.notices,
    outbound: { send: async () => ({ ok: true }) },
    runTurn: async (entry, frame, text, generation, allowDsh, quoteReply, speaker) => { shared.entry.turnSpeaker = speaker; shared.seenSpeakers.push(shared.entry.turnSpeaker); order.push('user'); await new Promise((r) => setTimeout(r, 30)); shared.seenSpeakers.push(shared.entry.turnSpeaker); order.push('user-end'); delete shared.entry.turnSpeaker; },
    log: () => {},
  });
  const baseAgent = shared.entry.agent;
  const origFollowup = baseAgent.followup.bind(baseAgent);
  baseAgent.followup = (message) => { shared.seenSpeakers.push(shared.entry.turnSpeaker); order.push('notice'); origFollowup(message); };
  const pUser = runner2.runUserTurn(shared.entry, { message_type: 'group', group_id: '55' }, 'hi', 1, true, false, { userId: 'u1', groupId: '55', tier: 'owner', owner: true, sources: ['static'] });
  const pNotice = shared.runner.runNoticeTurn(shared.entry, { kind: 'proactive', groupId: '55' });
  check('用户回合入队即记 pendingTurns=1，通知回合排队 pendingTurns=2', shared.turnQueue.pendingOf(shared.entry) === 2, String(shared.turnQueue.pendingOf(shared.entry)));
  await Promise.all([pUser, pNotice]);
  check('同队列串行：用户回合先跑完，再跑通知回合', JSON.stringify(order) === JSON.stringify(['user', 'user-end', 'notice']), JSON.stringify(order));
  check('用户回合内是拥有者快照，通知回合内是 guest 快照（互不覆盖）',
    shared.seenSpeakers[0] && shared.seenSpeakers[0].owner === true
      && shared.seenSpeakers[2] && shared.seenSpeakers[2].owner === false && shared.seenSpeakers[2].tier === 'guest',
    JSON.stringify(shared.seenSpeakers));
  check('两回合结束后 pendingTurns 归零、身份不残留',
    shared.turnQueue.pendingOf(shared.entry) === 0 && Object.prototype.hasOwnProperty.call(shared.entry, 'turnSpeaker') === false,
    JSON.stringify({ pending: shared.turnQueue.pendingOf(shared.entry), tp: shared.entry.turnSpeaker }));

  // next-step / silent 不建回合：不提取回复也不发送、guest 快照不残留
  const contextOnly = makeRunner({ reply: '不该被用作回复' });
  const resN = await contextOnly.runner.runNoticeTurn(contextOnly.entry, { kind: 'system', delivery: 'next-step', groupId: '55', cue: { text: '背景' } });
  check('next-step 只投递上下文：不起回合、不发送、不残留身份',
    resN.ok === true && resN.sent === false && resN.reason === 'no-turn' && contextOnly.sent.length === 0
      && Object.prototype.hasOwnProperty.call(contextOnly.entry, 'turnSpeaker') === false,
    JSON.stringify({ res: resN, tp: contextOnly.entry.turnSpeaker }));
}

console.log('\n7. 静态策略文本内容');
{
  const text = buildProactiveStrategyText({ proactive: { maxChars: 100, interests: '动画', persona: '小助手' } });
  check('含访客身份边界、qq_history 引导、静默规则、字数、兴趣与人设',
    text.includes('qq_history') && text.includes('访客权限') && text.includes('[静默]') && text.includes('100') && text.includes('动画') && text.includes('小助手'),
    text.slice(0, 120));
  const off = buildProactiveStrategyText({});
  check('缺配置不抛错并给默认字数', typeof off === 'string' && off.includes('120'));
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
