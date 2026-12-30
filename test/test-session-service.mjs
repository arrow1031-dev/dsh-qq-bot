#!/usr/bin/env node
/**
 * SessionService 单测（P1-3）：convos/entry 唯一 owner、routeOf（safeSessionId + 分流 + 共享）、
 * 回合作用域身份（withTurnScope / guest fail-closed）、flow 记账、A/B 群交替、queueMax、
 * LRU 忙会话保护（主动回合 / 授权续跑）、interrupt/cancelAll 与 proactive 路由安全。
 * 纯内存假宿主，不起适配器、不联网。
 *
 *   node test/test-session-service.mjs
 */
import { createSession } from '../lib/session/manager.js';
import { createTurnQueue } from '../lib/session/turn-queue.js';
import { createTurnRuntime } from '../lib/gateway/turn-runtime.js';
import { createTurnRunner } from '../lib/gateway/turn-runner.js';
import { createSessionNoticeService } from '../lib/session/notice-service.js';
import { createNoticeKinds } from '../lib/session/notice-kinds.js';
import { createAuthFlow } from '../lib/gateway/auth-flow.js';
import { createProactiveSurface } from '../lib/gateway/proactive-surface.js';
import { safeSessionId } from '../lib/session/workspace.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeWorld(opts = {}) {
  const agents = new Map();
  const createdRequests = [];
  const cancelled = [];
  let createCalls = 0;
  const state = { convos: new Map(), stats: {} };
  const cfg = {
    auth: {
      owners: opts.owners === undefined ? ['10000'] : opts.owners,
      ownerPreset: opts.ownerPreset === undefined ? '' : opts.ownerPreset,
      guestPreset: opts.guestPreset === undefined ? '' : opts.guestPreset,
    },
    agentPreset: opts.agentPreset === undefined ? 'standard' : opts.agentPreset,
    perChatSession: opts.perChatSession !== false,
    flowAuth: { enabled: false },
    session: { fixedName: false, recallArchived: false },
    proactive: opts.proactive === undefined ? { enabled: false, groups: [] } : opts.proactive,
    persona: {},
  };
  const toolsService = { guard() { return () => {}; }, get() { return undefined; }, register() {}, restrict() {} };
  const ctx = {
    sessionController: {
      async create(request) { createCalls += 1; createdRequests.push(request); },
      async resolveAgent(sessionId) {
        if (!agents.has(sessionId)) {
          const agent = {
            id: sessionId, status: 'idle',
            ctx: { get: (name) => (name === 'tools' ? toolsService : undefined) },
            session: { deriveMessages: () => [] },
            followup() {},
            async whenIdle() {},
            cancel(cause) { cancelled.push({ sessionId, cause }); },
          };
          agents.set(sessionId, agent);
        }
        return { agent: agents.get(sessionId) };
      },
    },
    effect(fn) { const value = fn(); return typeof value === 'function' ? value : () => {}; },
    get() { return undefined; },
    timeout() { return 0; },
    reflect: {},
    llm: opts.llm,
  };
  const turnQueue = createTurnQueue({ log: () => {} });
  const session = createSession({
    getConfig: () => cfg,
    ctx,
    state,
    turnQueue,
    poolMax: opts.poolMax,
    ensureQqMsgWorkspace: async () => ({ id: 'ws-1', path: '/tmp/qqmsg' }),
    ensureSessionWorkspace: async () => ({ id: null, path: '/tmp/qqmsg/s1' }),
    sessionWorkdir: (sessionId) => '/tmp/qqmsg/' + sessionId,
    callAdapterAction: async () => ({ ok: false }),
    describeError: (error) => String(error !== null && error !== undefined && error.message ? error.message : error),
    flowGate: null,
  });
  return { session, state, cfg, ctx, agents, createdRequests, cancelled, turnQueue, createCalls: () => createCalls };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log('1. routeOf / sessionRoute：safeSessionId + 分流 + 共享会话');
{
  const w = makeWorld();
  const ownerGroup = w.session.routeOf({ message_type: 'group', group_id: 812, user_id: '10000' });
  check('不分流群聊拥有者：entryKey=group-812 / sessionId=qqbot-group-812 / preset=standard',
    same(ownerGroup, { entryKey: 'group-812', sessionId: 'qqbot-group-812', preset: 'standard', tier: 'owner' }), JSON.stringify(ownerGroup));
  const guestGroup = w.session.routeOf({ message_type: 'group', group_id: 812, user_id: '20000' });
  check('不分流群聊访客共用会话但 tier=guest',
    guestGroup.entryKey === 'group-812' && guestGroup.sessionId === 'qqbot-group-812' && guestGroup.tier === 'guest', JSON.stringify(guestGroup));
  const ownerPrivate = w.session.routeOf({ message_type: 'private', user_id: 10000, group_id: null });
  check('私聊会话键 private-<id>', ownerPrivate.entryKey === 'private-10000' && ownerPrivate.sessionId === 'qqbot-private-10000', JSON.stringify(ownerPrivate));
  check('sessionRoute 旧名与 routeOf 完全一致（门面兼容）',
    same(w.session.sessionRoute({ message_type: 'group', group_id: 812, user_id: '10000' }), ownerGroup));

  const evilId = '../evil/x';
  const evilRoute = w.session.routeOf({ message_type: 'group', group_id: evilId, user_id: '10000' });
  const expectedEvil = safeSessionId('qqbot-group-' + evilId);
  check('恶意群号 sessionId 走 safeSessionId 净化（不含 ..）',
    evilRoute.sessionId === expectedEvil && evilRoute.sessionId.startsWith('sess-') && !evilRoute.sessionId.includes('..'),
    evilRoute.sessionId);
  check('entryKey 保留原始 scope 形态（与旧口径一致）', evilRoute.entryKey === 'group-' + evilId, evilRoute.entryKey);

  const splitW = makeWorld({ ownerPreset: 'own-p', guestPreset: 'guest-p' });
  const splitOwner = splitW.session.routeOf({ message_type: 'group', group_id: 812, user_id: '10000' });
  check('分流：owner 走 @owner 键、sessionId 不加后缀、preset=ownerPreset',
    same(splitOwner, { entryKey: 'group-812@owner', sessionId: 'qqbot-group-812', preset: 'own-p', tier: 'owner' }), JSON.stringify(splitOwner));
  const splitGuest = splitW.session.routeOf({ message_type: 'group', group_id: 812, user_id: '20000' });
  check('分流：guest 走 @guest 键、sessionId 加 -guest、preset=guestPreset',
    same(splitGuest, { entryKey: 'group-812@guest', sessionId: 'qqbot-group-812-guest', preset: 'guest-p', tier: 'guest' }), JSON.stringify(splitGuest));

  const sharedW = makeWorld({ perChatSession: false });
  const shared = sharedW.session.routeOf({ message_type: 'group', group_id: 812, user_id: '10000' });
  check('perChatSession=false：统一 shared / qqbot-shared / agentPreset',
    same(shared, { entryKey: 'shared', sessionId: 'qqbot-shared', preset: 'standard', tier: 'owner' }), JSON.stringify(shared));

  const keys = w.session.groupEntryKeys('812');
  check('groupEntryKeys 列出主会话与分流两档', same(keys, ['group-812', 'group-812@owner', 'group-812@guest']), JSON.stringify(keys));
  const sharedKeys = sharedW.session.groupEntryKeys('812');
  check('perChatSession=false 时 groupEntryKeys 只列 shared', same(sharedKeys, ['shared']), JSON.stringify(sharedKeys));
}

console.log('\n2. entry 生命周期与同 tick 原子 get/set');
{
  const w = makeWorld();
  const [a, b] = await Promise.all([
    w.session.getEntry('group-1', 'qqbot-group-1', 'standard', null),
    w.session.getEntry('group-1', 'qqbot-group-1', 'standard', null),
  ]);
  check('同一 tick 并发 getEntry 只建一次会话（原子 get/set）', w.createCalls() === 1, String(w.createCalls()));
  check('并发调用拿到同一个 entry', a === b && a.key === 'group-1' && a.sessionId === 'qqbot-group-1');
  check('entryForKey 只读命中且不建会话', w.session.entryForKey('group-1') === a && w.session.entryForKey('nope') === undefined && w.createCalls() === 1);
  const agent = w.agents.get('qqbot-group-1');
  check('entryForAgent 反查到条目；无关 agent 返回 null',
    w.session.entryForAgent(agent) === a && w.session.entryForAgent({}) === null && w.session.entryForAgent(null) === null);
  const list = w.session.listConversations();
  check('listConversations 投影只读摘要', list.length === 1 && list[0].conversation === 'group-1'
    && list[0].sessionId === 'qqbot-group-1' && list[0].turns === 0 && list[0].agentStatus === 'idle', JSON.stringify(list));
  check('entries 列出全部条目', w.session.entries().length === 1 && w.session.entries()[0] === a);
}

console.log('\n3. entry 字段写入收敛：noteInbound / withTurnScope / guest 作用域 / flow 记账');
{
  const w = makeWorld();
  const entry = await w.session.getEntry('group-2', 'qqbot-group-2', 'standard', null);
  const frame = { message_type: 'group', group_id: '2', user_id: 'u1', message_id: 'm1' };
  const speaker = { userId: 'u1', groupId: '2', tier: 'owner', owner: true, sources: ['static'] };
  w.session.noteInbound(entry, { frame, groupId: '2', speaker });
  check('noteInbound 写入 currentFrame / groupId / speaker',
    entry.currentFrame === frame && entry.groupId === '2' && entry.speaker === speaker
      && w.session.currentSpeaker(entry) === speaker);

  const turnSpeaker = { userId: 'u2', groupId: '2', tier: 'guest', owner: false, sources: [] };
  let inside = null;
  await w.session.withTurnScope(entry, turnSpeaker, async () => { inside = w.session.currentSpeaker(entry); });
  check('withTurnScope 回合内可见本回合快照', inside === turnSpeaker);
  check('withTurnScope 正常结束清理 turnSpeaker（回退到 speaker）',
    Object.prototype.hasOwnProperty.call(entry, 'turnSpeaker') === false && w.session.currentSpeaker(entry) === speaker);
  let threw = false;
  try {
    await w.session.withTurnScope(entry, turnSpeaker, async () => { throw new Error('boom'); });
  } catch (error) { threw = String(error.message) === 'boom'; }
  check('withTurnScope 抛错同样清理 turnSpeaker',
    threw === true && Object.prototype.hasOwnProperty.call(entry, 'turnSpeaker') === false);

  entry.dshAllowed = true;
  const guestSnap = { userId: '', groupId: '2', tier: 'guest', owner: false, sources: [] };
  const restoreScope = w.session.enterGuestTurnScope(entry, guestSnap);
  check('guest 作用域内：turnSpeaker=guest 且 dshAllowed=false',
    entry.turnSpeaker === guestSnap && entry.dshAllowed === false && w.session.dshAllowedOf(entry) === false);
  restoreScope.restore();
  check('guest 作用域 restore：清 turnSpeaker 并恢复原 dshAllowed',
    Object.prototype.hasOwnProperty.call(entry, 'turnSpeaker') === false && entry.dshAllowed === true);
  const keepScope = w.session.enterGuestTurnScope(entry, guestSnap);
  keepScope.keep();
  check('guest 作用域 keep（超时 fail-closed）：保留 guest 快照与 dshAllowed=false',
    entry.turnSpeaker === guestSnap && entry.dshAllowed === false);
  restoreScope.restore(); // 已关闭，幂等不报错
  check('restore 幂等（重复调用不覆盖 keep 的 fail-closed 状态）', entry.dshAllowed === false && entry.turnSpeaker === guestSnap);

  const fresh = await w.session.getEntry('group-3', 'qqbot-group-3', 'standard', null);
  check('bumpTurns 递增回合计数', w.session.bumpTurns(fresh) === 1 && w.session.bumpTurns(fresh) === 2 && fresh.turns === 2);
  w.session.setDshAllowed(fresh, true);
  check('setDshAllowed / dshAllowedOf 口径一致', w.session.dshAllowedOf(fresh) === true);
  w.session.setDshAllowed(fresh, 'yes');
  check('setDshAllowed 非 true 一律 false', fresh.dshAllowed === false && w.session.dshAllowedOf(fresh) === false);

  w.session.prepayFlowAllow(fresh, 'subagent');
  w.session.prepayFlowAllow(fresh, 'subagent');
  check('prepayFlowAllow 累计已付码', fresh.flowAllow.subagent === 2);
  check('consumeFlowAllow 逐次消费、用尽返回 false',
    w.session.consumeFlowAllow(fresh, 'subagent') === true
      && w.session.consumeFlowAllow(fresh, 'subagent') === true
      && w.session.consumeFlowAllow(fresh, 'subagent') === false);
  w.session.clearFlowAllow(fresh);
  check('clearFlowAllow 清空已付码', fresh.flowAllow === undefined && w.session.consumeFlowAllow(fresh, 'subagent') === false);
  w.session.markFlowArmed(fresh, 123);
  check('markFlowArmed 记账、takeFlowArmed 取走并清空',
    w.session.takeFlowArmed(fresh) === 123 && fresh.flowArmedAt === undefined);
  w.session.markFlowArmed(fresh);
  check('markFlowArmed 默认当前时间', typeof fresh.flowArmedAt === 'number' && fresh.flowArmedAt > 0);
  w.session.clearFlowArmed(fresh);
  check('clearFlowArmed 清空标记', fresh.flowArmedAt === undefined);
}

console.log('\n4. A/B 群交替（共享会话）：同队列串行且回合身份互不污染');
{
  const w = makeWorld({ perChatSession: false });
  const entry = await w.session.getEntry('shared', 'qqbot-shared', 'standard', null);
  const order = [];
  const seenGroup = [];
  const gate = deferred();
  const speakerA = { userId: 'u1', groupId: '111', tier: 'owner', owner: true, sources: [] };
  const speakerB = { userId: 'u2', groupId: '222', tier: 'guest', owner: false, sources: [] };
  w.session.noteInbound(entry, { frame: { message_id: 'm-a' }, groupId: '111', speaker: speakerA });
  const first = w.session.enqueue(entry, () => w.session.withTurnScope(entry, speakerA, async () => {
    order.push('A-start');
    await gate.promise;
    seenGroup.push(String(w.session.currentSpeaker(entry).groupId));
    order.push('A-end');
  }));
  w.session.noteInbound(entry, { frame: { message_id: 'm-b' }, groupId: '222', speaker: speakerB });
  const second = w.session.enqueue(entry, () => w.session.withTurnScope(entry, speakerB, async () => {
    order.push('B');
    seenGroup.push(String(w.session.currentSpeaker(entry).groupId));
  }));
  check('两轮都在队列里记账（pendingTurns=2）', w.session.pendingOf(entry) === 2 && w.session.isBusy(entry) === true);
  gate.resolve();
  await Promise.all([first, second]);
  check('执行顺序按到达先后严格串行', same(order, ['A-start', 'A-end', 'B']), JSON.stringify(order));
  check('A 回合内快照仍是 A 群（B 的入站覆盖不影响已在跑的回合）', same(seenGroup, ['111', '222']), JSON.stringify(seenGroup));
  check('回合全部结束：turnSpeaker 不残留、pendingTurns 归零、speaker 停在最后一位',
    Object.prototype.hasOwnProperty.call(entry, 'turnSpeaker') === false && entry.pendingTurns === 0 && entry.speaker === speakerB);
}

console.log('\n5. queueMax：队列入队判据与通过 SessionService 入队的记账');
{
  const w = makeWorld();
  const entry = await w.session.getEntry('group-5', 'qqbot-group-5', 'standard', null);
  const gate = deferred();
  const first = w.session.enqueue(entry, () => gate.promise);
  check('占满 queueMax=1 时拒绝新入队', w.session.canEnqueue(entry, 1) === false && w.session.canEnqueue(entry, 2) === true);
  const second = w.session.enqueue(entry, async () => 'second');
  check('排队深度 2', w.session.pendingOf(entry) === 2, String(entry.pendingTurns));
  gate.resolve();
  await Promise.all([first, second]);
  check('释放后深度归零、可再入队', w.session.pendingOf(entry) === 0 && w.session.canEnqueue(entry, 1) === true);
}

console.log('\n6. LRU：淘汰最久未用、忙会话不淘汰');
{
  const w = makeWorld({ poolMax: 2 });
  const a = await w.session.getEntry('group-a', 'qqbot-group-a', 'standard', null);
  await sleep(5);
  await w.session.getEntry('group-b', 'qqbot-group-b', 'standard', null);
  await sleep(5);
  const c = await w.session.getEntry('group-c', 'qqbot-group-c', 'standard', null);
  check('无忙会话：淘汰最久未用的 a，保留 b 与新来的 c',
    w.session.entryForKey('group-a') === undefined && w.session.entryForKey('group-b') !== undefined && w.session.entryForKey('group-c') === c);
  check('被淘汰的会话 agent 收到 disposed cancel',
    w.cancelled.some((item) => item.sessionId === 'qqbot-group-a' && item.cause && item.cause.kind === 'disposed'),
    JSON.stringify(w.cancelled));

  const w2 = makeWorld({ poolMax: 2 });
  const busy = await w2.session.getEntry('group-x', 'qqbot-group-x', 'standard', null);
  await sleep(5);
  await w2.session.getEntry('group-y', 'qqbot-group-y', 'standard', null);
  await sleep(5);
  const gate = deferred();
  const pending = w2.session.enqueue(busy, () => gate.promise);
  const z = await w2.session.getEntry('group-z', 'qqbot-group-z', 'standard', null);
  check('忙会话（pendingTurns>0）不被 LRU 淘汰，改淘汰空闲的 y',
    w2.session.entryForKey('group-x') === busy && w2.session.entryForKey('group-y') === undefined && w2.session.entryForKey('group-z') === z,
    JSON.stringify({ x: Boolean(w2.session.entryForKey('group-x')), y: Boolean(w2.session.entryForKey('group-y')), z: Boolean(w2.session.entryForKey('group-z')) }));
  gate.resolve();
  await pending;
  check('忙会话结束后 pendingTurns 归零', w2.session.pendingOf(busy) === 0);

  const w3 = makeWorld({ poolMax: 2 });
  const b1 = await w3.session.getEntry('group-1', 'qqbot-group-1', 'standard', null);
  await sleep(5);
  const b2 = await w3.session.getEntry('group-2', 'qqbot-group-2', 'standard', null);
  const g1 = deferred();
  const g2 = deferred();
  const t1 = w3.session.enqueue(b1, () => g1.promise);
  const t2 = w3.session.enqueue(b2, () => g2.promise);
  const b3 = await w3.session.getEntry('group-3', 'qqbot-group-3', 'standard', null);
  check('全部旧会话都忙：不淘汰任何一个（允许暂时超池上限）',
    w3.session.entryForKey('group-1') === b1 && w3.session.entryForKey('group-2') === b2 && w3.session.entryForKey('group-3') === b3);
  g1.resolve(); g2.resolve();
  await Promise.all([t1, t2]);
}

console.log('\n7. 主动回合：入队记账（pendingTurns）期间不被 LRU 淘汰');
{
  const w = makeWorld({ poolMax: 2 });
  const a = await w.session.getEntry('group-21', 'qqbot-group-21', 'standard', null);
  await sleep(5);
  await w.session.getEntry('group-22', 'qqbot-group-22', 'standard', null);
  await sleep(5);
  const hang = deferred();
  a.agent = {
    ctx: { get: () => undefined },
    session: { deriveMessages: () => [] },
    followup() {},
    whenIdle: () => hang.promise,
    cancel() {},
    model: { current: () => undefined },
  };
  const noticeService = createSessionNoticeService({
    getConfig: () => ({ proactive: { enabled: true, idleTimeoutMs: 0 } }),
    kinds: createNoticeKinds(),
  });
  const runner = createTurnRunner({
    TAG: '[test]',
    getConfig: () => ({ proactive: { enabled: true, idleTimeoutMs: 0 } }),
    getState: () => ({ stats: {} }),
    describeError: (error) => String(error && error.message ? error.message : error),
    sessionApi: w.session,
    turnQueue: w.turnQueue,
    noticeService,
    outbound: { send: async () => ({ ok: true }) },
  });
  const running = runner.runNoticeTurn(a, { kind: 'proactive', groupId: '21', cue: { topic: '鲸鱼' }, delivery: 'wake' });
  check('主动回合入队即记 pendingTurns（与用户回合同一本账）', w.session.pendingOf(a) === 1, String(a.pendingTurns));
  const c = await w.session.getEntry('group-23', 'qqbot-group-23', 'standard', null);
  check('主动回合进行中：该会话不被 LRU 淘汰，改淘汰最久空闲的 group-22',
    w.session.entryForKey('group-21') === a && w.session.entryForKey('group-22') === undefined && w.session.entryForKey('group-23') === c);
  hang.resolve();
  const outcome = await running;
  check('主动回合结束后 pendingTurns 归零', w.session.pendingOf(a) === 0 && outcome.ok === true, JSON.stringify({ pending: a.pendingTurns, outcome }));
}

console.log('\n8. 授权续跑：入队记账（pendingTurns）期间不被 LRU 淘汰');
{
  const w = makeWorld({ poolMax: 2 });
  const a = await w.session.getEntry('private-10000', 'qqbot-private-10000', 'standard', null);
  await sleep(5);
  await w.session.getEntry('group-31', 'qqbot-group-31', 'standard', null);
  await sleep(5);
  const hang = deferred();
  const flowState = {
    flow: { resume: { entry: a, frame: { message_type: 'private', user_id: '10000' }, speaker: null }, active: '', promptIds: new Map(), recoveryUsed: new Set() },
    stats: { errors: 0 },
  };
  let runCalls = 0;
  const authFlow = createAuthFlow({
    TAG: '[test] ',
    getConfig: () => ({ admin: { prefix: '/' }, auth: { owners: ['10000'] }, flow: { enabled: true } }),
    getState: () => flowState,
    ctx: {},
    describeError: (error) => String(error && error.message ? error.message : error),
    sendReply: () => true,
    callAdapterAction: async () => ({ ok: false }),
    flowGate: {},
    writeToAdapter: () => true,
    flowEnabled: () => true,
    flowAuth: {},
    flowStore: {},
    getDeliverFlowArtifacts: () => async () => {},
    getRunTurn: () => () => { runCalls += 1; return hang.promise; },
    turnQueue: w.turnQueue,
  });
  authFlow.resumeAfterAuth();
  check('授权续跑入队即记 pendingTurns', w.session.pendingOf(a) === 1, String(a.pendingTurns));
  check('resume 记录用完即清', flowState.flow.resume === null);
  const c = await w.session.getEntry('group-32', 'qqbot-group-32', 'standard', null);
  check('授权续跑进行中：该会话不被 LRU 淘汰，改淘汰最久空闲的 group-31',
    w.session.entryForKey('private-10000') === a && w.session.entryForKey('group-31') === undefined && w.session.entryForKey('group-32') === c);
  hang.resolve();
  await a.queue;
  check('授权续跑结束后 pendingTurns 归零且真的跑了回合',
    w.session.pendingOf(a) === 0 && runCalls === 1 && flowState.stats.errors === 0,
    JSON.stringify({ pending: a.pendingTurns, runCalls, errors: flowState.stats.errors }));
}

console.log('\n9. interrupt / cancelAll：generation 推进与 agent 取消');
{
  const w = makeWorld();
  const a = await w.session.getEntry('group-41', 'qqbot-group-41', 'standard', null);
  const b = await w.session.getEntry('group-42', 'qqbot-group-42', 'standard', null);
  const all = w.session.interrupt({ wanted: 'all' });
  check('interrupt all 返回全部会话键', same(all.slice().sort(), ['group-41', 'group-42']), JSON.stringify(all));
  check('interrupt 推进每个条目的 generation 并 cancel（user）',
    a.generation === 1 && b.generation === 1
      && w.cancelled.some((item) => item.sessionId === 'qqbot-group-41' && item.cause && item.cause.kind === 'user')
      && w.cancelled.some((item) => item.sessionId === 'qqbot-group-42' && item.cause && item.cause.kind === 'user'),
    JSON.stringify(w.cancelled));
  const one = w.session.interrupt({ wanted: 'group-41' });
  check('interrupt 指定会话只影响目标条目',
    same(one, ['group-41']) && a.generation === 2 && b.generation === 1, JSON.stringify({ one, ga: a.generation, gb: b.generation }));
  const beforeCancel = w.cancelled.length;
  w.session.cancelAll();
  const disposed = w.cancelled.slice(beforeCancel);
  check('cancelAll 对全部存活 agent 发 disposed cancel',
    disposed.length === 2 && disposed.every((item) => item.cause && item.cause.kind === 'disposed'), JSON.stringify(disposed));
  check('cancelAll 不清空条目表（保持旧卸载语义）', w.session.entryForKey('group-41') === a && w.session.entryForKey('group-42') === b);
}

console.log('\n10. proactive 冷启动路由经 SessionService：sessionId 走 safeSessionId');
{
  const evilId = '../evil/x';
  const nowSec = Math.floor(Date.now() / 1000);
  const w = makeWorld({
    proactive: {
      enabled: true, groups: [evilId], provider: 'test-provider', model: 'test-model',
      minNewMessages: 1, eventGuard: false, maxPerHour: 0, maxPerDay: 0, minGapMinutes: 0,
      topicCooldownMinutes: 120, windowMessages: 10, maxChars: 80, verbose: false, dryRun: false,
    },
  });
  w.state.connected = true;
  w.state.stopping = false;
  w.state.proactive = { timer: null, warned: '', banner: '', groups: new Map(), selfId: null };
  w.state.stats = {};
  const noticeCalls = [];
  const surface = createProactiveSurface({
    TAG: '[test] ',
    getConfig: () => w.cfg,
    getState: () => w.state,
    ctx: w.ctx,
    describeError: (error) => String(error && error.message ? error.message : error),
    callAdapterAction: async (action) => {
      if (action === 'get_login_info') return { ok: true, data: { user_id: 999 } };
      if (action === 'get_group_msg_history') {
        return {
          ok: true,
          data: {
            messages: [
              { message_id: 1, time: nowSec, user_id: '111', sender: { nickname: '甲' }, message: [{ type: 'text', data: { text: '今天天气真不错，大家要出去玩吗' } }] },
              { message_id: 2, time: nowSec + 1, user_id: '222', sender: { nickname: '乙' }, message: [{ type: 'text', data: { text: '我也觉得今天天气不错，想去公园' } }] },
            ],
          },
        };
      }
      return { ok: true, data: {} };
    },
    getSessionApi: () => w.session,
    runNoticeTurn: async (entry, options) => { noticeCalls.push({ entry, options }); return { ok: true, sent: true, text: '主动发言内容', reason: '' }; },
  });
  const result = await surface.runProactiveTickFor(evilId);
  const expectedId = safeSessionId('qqbot-group-' + evilId);
  const created = w.createdRequests[0];
  check('proactive 冷启动真正建了会话', result.ok === true && result.sent === true && w.createdRequests.length === 1, JSON.stringify(result));
  check('proactive 冷启动的 sessionId 通过 safeSessionId 净化（不再绕过）',
    created !== undefined && created.sessionId === expectedId && created.sessionId.startsWith('sess-') && !created.sessionId.includes('..'),
    JSON.stringify(created));
  check('主动发言经通知回合依赖触发（kind=proactive、wake）',
    noticeCalls.length === 1 && noticeCalls[0].options.kind === 'proactive' && noticeCalls[0].options.delivery === 'wake'
      && noticeCalls[0].entry === w.session.entryForKey('group-' + evilId),
    JSON.stringify(noticeCalls.map((c) => ({ kind: c.options.kind, delivery: c.options.delivery }))));
  check('条目按原始 group scope 建键、preset 走 routeOf 的 agentPreset',
    w.session.entryForKey('group-' + evilId) !== undefined && w.session.entryForKey('group-' + evilId).sessionId === expectedId
      && created.agentPreset === 'standard',
    JSON.stringify({ key: w.session.entryForKey('group-' + evilId) && w.session.entryForKey('group-' + evilId).key, preset: created && created.agentPreset }));
}

console.log('\n' + pass + '/' + (pass + fail) + ' 项通过');
if (fail > 0) { console.log('SessionService 自测失败'); process.exit(1); }
console.log('SessionService 自测通过');
process.exit(0);
