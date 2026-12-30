/**
 * P0-3 安全/正确性小修回归测试（纯逻辑，不起适配器/不联网）：
 *   1) qq_draw 目标用回合快照（共享会话 A/B 群交替不串群）；
 *   2) qq_sticker together 发有序段数组 [text, image]（caption 不被适配器 message 优先吃掉）；
 *   3) 4 个 HTTP 路由文件缺 guard 拒绝挂载（fail-closed）；
 *   4) turnSpeaker 回合结束清理、同回合可见、主动回合 fail-closed。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveDrawTarget, buildStickerSendFrames } from '../lib/tools/index.js';
import { registerBindRoutes } from '../lib/gateway/routes-bind.js';
import { registerDefaultsRoutes } from '../lib/gateway/routes-defaults.js';
import { registerSettingsRoutes } from '../lib/gateway/routes-settings.js';
import { registerStickerRoutes } from '../lib/gateway/routes-sticker.js';
import { mountHttpRoutes } from '../lib/gateway/index.js';
import { createTurnRuntime } from '../lib/gateway/turn-runtime.js';
import { createTurnRunner } from '../lib/gateway/turn-runner.js';
import { createSessionNoticeService } from '../lib/session/notice-service.js';
import { createNoticeKinds } from '../lib/session/notice-kinds.js';
import { buildPersonaHint } from '../lib/gateway/turn-text.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('  [PASS] ' + name); }
  else { fail += 1; console.log('  [FAIL] ' + name + (detail === undefined ? '' : '：' + detail)); }
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'qq-safety-'));

console.log('1. qq_draw 目标快照（入口 groupId 会被后到消息改写）');
{
  // 共享会话：A 群（111）回合排队期间，B 群（222）消息把 entry.groupId / entry.speaker 覆盖了；
  // turnSpeaker 仍是 A 群快照 → 必须发回 A 群 111，绝不能发进 B 群 222。
  const staleEntry = {
    key: 'shared',
    groupId: '222',
    speaker: { userId: 'u2', groupId: '222', tier: 'guest', owner: false },
    turnSpeaker: { userId: 'u1', groupId: '111', tier: 'owner', owner: true, sources: ['static'] },
  };
  const targetA = resolveDrawTarget(staleEntry, undefined, undefined);
  check('共享会话 A 群回合（entry.groupId 已被 B 群覆盖）→ 目标仍是 A 群快照 111',
    targetA !== null && targetA.messageType === 'group' && targetA.targetId === '111', JSON.stringify(targetA));
  const staleEntry2 = {
    key: 'shared', groupId: '111',
    turnSpeaker: { userId: 'u2', groupId: '222' },
  };
  const targetB = resolveDrawTarget(staleEntry2, undefined, undefined);
  check('A/B 交替：B 群回合快照 222 优先于残留 entry.groupId 111',
    targetB !== null && targetB.messageType === 'group' && targetB.targetId === '222', JSON.stringify(targetB));
  const explicitPrivate = resolveDrawTarget(staleEntry, 'private', '99999');
  check('显式 message_type + target_id 原样优先',
    explicitPrivate !== null && explicitPrivate.messageType === 'private' && explicitPrivate.targetId === '99999', JSON.stringify(explicitPrivate));
  const privateSnap = resolveDrawTarget({ key: 'private-88888', speaker: { userId: '88888', groupId: null }, turnSpeaker: { userId: '88888', groupId: null } }, undefined, undefined);
  check('私聊快照 → 私聊目标用 turnSpeaker.userId',
    privateSnap !== null && privateSnap.messageType === 'private' && privateSnap.targetId === '88888', JSON.stringify(privateSnap));
  const groupKeySnap = resolveDrawTarget({ key: 'group-555', groupId: '555', turnSpeaker: { userId: 'u1', groupId: '111' } }, undefined, undefined);
  check('群会话快照群号优先于会话键群号',
    groupKeySnap !== null && groupKeySnap.messageType === 'group' && groupKeySnap.targetId === '111', JSON.stringify(groupKeySnap));
  check('拿不到目标返回 null（不猜）', resolveDrawTarget(null, undefined, undefined) === null && resolveDrawTarget({ key: 'shared' }, undefined, undefined) === null);
}

console.log('\n2. qq_sticker 发送帧：together 用有序段数组，separate 保持两条独立消息');
{
  const target = { messageType: 'group', targetId: '12345' };
  const image = { type: 'image', data: { file: 'base64://AAAA' } };
  const together = buildStickerSendFrames(target, image, '晚安', 'together');
  const frame = together[0];
  check('together：单帧、message 段数组按 [text, image] 保序',
    together.length === 1 && Array.isArray(frame.message) && frame.message.length === 2
      && frame.message[0].type === 'text' && frame.message[0].data.text === '晚安'
      && frame.message[1].type === 'image' && frame.message[1].data.file === 'base64://AAAA',
    JSON.stringify(frame));
  check('together：Caption 不再放顶层 text（适配器 message 优先会吃掉它）',
    frame.text === undefined && frame.type === 'send' && frame.message_type === 'group' && frame.target_id === '12345',
    JSON.stringify(frame));
  const noCaption = buildStickerSendFrames(target, image, '', 'together');
  check('together 无 caption：message 只有 image 段（不塞空文本段）',
    noCaption.length === 1 && noCaption[0].message.length === 1 && noCaption[0].message[0].type === 'image'
      && noCaption[0].message[0].data.file === 'base64://AAAA',
    JSON.stringify(noCaption));
  const separate = buildStickerSendFrames(target, image, '晚安', 'separate');
  check('separate：两条独立消息（先只有图，再纯文本）',
    separate.length === 2
      && separate[0].message.length === 1 && separate[0].message[0].type === 'image'
      && separate[0].text === undefined
      && separate[1].text === '晚安' && separate[1].message === undefined,
    JSON.stringify(separate));
}

console.log('\n3. HTTP 路由 guard 强制注入（缺省拒绝挂载）');
{
  const mountedPaths = [];
  const fakeWebServer = { register(route) { mountedPaths.push(route.path); return () => {}; } };
  const bindStub = { state: () => ({ phase: 'idle' }), refresh: async () => ({ phase: 'waiting' }) };
  const stickerStub = { status: async () => ({}), startRebuild: () => ({ started: true }) };
  const cases = [
    ['bind', registerBindRoutes, { webServer: fakeWebServer, bind: bindStub, boundAppId: () => '' }],
    ['defaults', registerDefaultsRoutes, { webServer: fakeWebServer }],
    ['settings', registerSettingsRoutes, { webServer: fakeWebServer }],
    ['sticker', registerStickerRoutes, { webServer: fakeWebServer, sticker: stickerStub, qqMsgRootSync: () => '' }],
  ];
  for (const [name, register, deps] of cases) {
    const before = mountedPaths.length;
    let result;
    try { result = register(deps); } catch (error) { result = { ok: false, error: 'throw ' + String(error && error.message ? error.message : error) }; }
    check(name + ' 路由缺 guard 时拒绝挂载（fail-closed）',
      result !== null && result !== undefined && result.ok === false
        && String(result.error).includes('guard') && mountedPaths.length === before,
      JSON.stringify(result));
  }
  let handler = null;
  const withGuard = registerSettingsRoutes({
    webServer: { register(route) { handler = route.handler; return () => {}; } },
    guard: () => false,
  });
  let responded = false;
  const res = { writeHead() { responded = true; }, end() { responded = true; } };
  await handler({ method: 'GET', headers: { host: 'example.com' } }, res);
  check('guard 返回 false 时 handler 不进入业务（401 由 guard 负责）',
    withGuard.ok === true && responded === false, 'responded=' + String(responded));

  const skippedAll = mountHttpRoutes({
    webServer: fakeWebServer, bind: bindStub, sticker: stickerStub, qqMsgRootSync: () => '', log: () => {},
  });
  check('mountHttpRoutes 缺 guard：4 组路由全部跳过、一个都不挂',
    skippedAll.mounted.length === 0 && skippedAll.skipped.length === 4
      && skippedAll.skipped.every((item) => String(item.error).includes('guard')),
    JSON.stringify(skippedAll.skipped));
  const allowed = mountHttpRoutes({
    webServer: fakeWebServer, bind: bindStub, sticker: stickerStub, guard: () => true,
    boundAppId: () => '', qqMsgRootSync: () => '', log: () => {},
  });
  check('mountHttpRoutes 注入 guard：4 组路由全部挂载',
    allowed.mounted.length === 4 && allowed.skipped.length === 0, JSON.stringify(allowed));
  allowed.unregister();
}

console.log('\n4. turnSpeaker 回合作用域：同回合可见、回合末清理（含异常/早退）');
{
  function makeHarness(options = {}) {
    const messages = [];
    const seenTurnSpeaker = [];
    const sent = [];
    const sections = [];
    let entryRef = null;
    const agent = {
      ctx: {
        get(name) {
          if (name !== 'systemPrompt') return undefined;
          return { section(spec) { sections.push(spec); return () => {}; } };
        },
      },
      session: { deriveMessages: () => messages.slice() },
      followup(message) {
        seenTurnSpeaker.push(entryRef === null ? null : entryRef.turnSpeaker);
        if (options.followupThrows === true) throw new Error('followup boom');
        messages.push({ id: message.id, role: 'user', content: message.content, source: message.source });
        messages.push({ id: 'asst-' + String(messages.length), role: 'assistant', content: [{ type: 'text', text: '回复正文' }], source: { kind: 'model' } });
      },
      async whenIdle() {
        if (options.hangWhenIdle === true) return await new Promise(() => {});
      },
      cancelCauses: [],
      cancel(cause) { this.cancelCauses.push(cause); },
    };
    const entry = { sessionId: 'sess-safety', generation: 1, turns: 0, dshAllowed: true, agent };
    entryRef = entry;
    const cfg = {
      protocol: 'onebot11',
      protocols: { qqOfficial: {} },
      reply: {
        contextHeader: false, ackAfterMs: 0, ackText: '', interim: false, interimMaxPerTurn: 0,
        interimMinGapMs: 500, stylePrompt: '', imageHint: '', firstTurnHint: '',
      },
      persona: { enabled: false, name: '', text: '' },
      proactive: options.proactive === undefined ? null : { enabled: true, ...options.proactive },
    };
    const state = { stats: { replies: 0 } };
    let uidSeq = 0;
    const runtime = createTurnRuntime({
      TAG: '[test]',
      getConfig: () => cfg,
      getState: () => state,
      ctx: { timeout(cb, ms) { const t = setTimeout(cb, ms); return () => clearTimeout(t); } },
      describeError: (error) => (error && error.message ? error.message : String(error)),
      sendReply: (frame, text, quote) => { sent.push({ frame, text, quote }); return true; },
      outbound: { send: async (target, text, opts) => { sent.push({ target, text, opts }); return { ok: true, status: 'delivered', results: [], degradations: [] }; } },
      adminApi: { TIER_LABEL: {} },
      describeImages: async () => ({ error: '', ownNames: [], replyNames: [], paths: [], descriptions: [], imageBlocks: [] }),
      streamBridge: { push() {}, end: async () => ({ ok: true }) },
      uid: (prefix) => prefix + '-' + String(++uidSeq),
      qqMsgRootSync: () => tmpRoot,
      sanitizeDisplayName: (value) => String(value === undefined || value === null ? '' : value),
      buildPersonaHint,
    });
    const noticeService = createSessionNoticeService({ getConfig: () => cfg, kinds: createNoticeKinds() });
    const runner = createTurnRunner({
      TAG: '[test]',
      getConfig: () => cfg,
      getState: () => state,
      describeError: (error) => (error && error.message ? error.message : String(error)),
      noticeService,
      outbound: { send: async (target, text, opts) => { sent.push({ target, text, opts }); return { ok: true, status: 'delivered', results: [], degradations: [] }; } },
    });
    return { runtime, runner, entry, agent, cfg, state, sent, seenTurnSpeaker, sections, messages };
  }
  const frame = { message_type: 'group', group_id: '111', user_id: 'u1', sender: { card: 'A', nickname: 'A' }, message_id: 'm1' };
  const snap = { userId: 'u1', groupId: '111', tier: 'owner', owner: true, sources: ['static'] };

  const normal = makeHarness();
  await normal.runtime.runTurn(normal.entry, frame, 'hi', 1, true, false, snap);
  check('用户回合内工具窗口读得到本回合快照（turnSpeaker 已写入）',
    normal.seenTurnSpeaker.length === 1 && normal.seenTurnSpeaker[0] !== null
      && normal.seenTurnSpeaker[0].userId === 'u1' && normal.seenTurnSpeaker[0].groupId === '111',
    JSON.stringify(normal.seenTurnSpeaker));
  check('用户回合正常结束：turnSpeaker 已清理（不残留到下一回合）',
    Object.prototype.hasOwnProperty.call(normal.entry, 'turnSpeaker') === false,
    JSON.stringify(normal.entry.turnSpeaker));
  check('用户回合回复照常发出', normal.sent.length === 1 && normal.sent[0].text === '回复正文', JSON.stringify(normal.sent));

  const mismatch = makeHarness();
  await mismatch.runtime.runTurn(mismatch.entry, frame, 'hi', 99, true, false, snap);
  check('回合被 interrupt 作废（generation 不匹配早退）：turnSpeaker 也清理',
    Object.prototype.hasOwnProperty.call(mismatch.entry, 'turnSpeaker') === false,
    JSON.stringify(mismatch.entry.turnSpeaker));

  const blocked = makeHarness();
  blocked.entry.guardUnavailable = true;
  await blocked.runtime.runTurn(blocked.entry, frame, 'hi', 1, false, false, snap);
  check('guardUnavailable 拒绝驱动（早退）：turnSpeaker 也清理',
    Object.prototype.hasOwnProperty.call(blocked.entry, 'turnSpeaker') === false,
    JSON.stringify(blocked.entry.turnSpeaker));

  const boom = makeHarness({ followupThrows: true });
  const threw = await boom.runtime.runTurn(boom.entry, frame, 'hi', 1, true, false, snap).then(() => false, () => true);
  check('回合抛异常：turnSpeaker 仍在 finally 清理',
    threw === true && Object.prototype.hasOwnProperty.call(boom.entry, 'turnSpeaker') === false,
    JSON.stringify(boom.entry.turnSpeaker));

  console.log('\n5. 主动回合：正常结束清 guest 快照，超时保持 guest 快照（fail-closed）');
  {
    const h = makeHarness({ proactive: {} });
    h.entry.dshAllowed = true;
    const result = await h.runner.runNoticeTurn(h.entry, { kind: 'proactive', groupId: '333', cue: { topic: '鲸鱼' }, delivery: 'wake' });
    check('主动回合内工具窗口看到 guest 快照（owner=false、groupId=群号）',
      h.seenTurnSpeaker.length === 1 && h.seenTurnSpeaker[0] !== null
        && h.seenTurnSpeaker[0].owner === false && h.seenTurnSpeaker[0].tier === 'guest'
        && h.seenTurnSpeaker[0].groupId === '333',
      JSON.stringify(h.seenTurnSpeaker));
    check('主动回合正常结束：turnSpeaker 已清理、dshAllowed 恢复',
      Object.prototype.hasOwnProperty.call(h.entry, 'turnSpeaker') === false && h.entry.dshAllowed === true,
      JSON.stringify({ turnSpeaker: h.entry.turnSpeaker, dshAllowed: h.entry.dshAllowed }));
    check('主动回合正文照常发出', result.ok === true && result.text === '回复正文' && h.sent.length === 1,
      JSON.stringify({ result, sent: h.sent.length }));
    check('主动回合用显式 MessageTarget 发送（不再伪造入站 frame）',
      h.sent.length === 1 && h.sent[0].target !== undefined && h.sent[0].target.kind === 'group' && h.sent[0].target.id === '333' && h.sent[0].frame === undefined,
      JSON.stringify(h.sent[0]));

    const t = makeHarness({ proactive: { idleTimeoutMs: 20 }, hangWhenIdle: true });
    t.entry.dshAllowed = true;
    const keepAlive = setInterval(() => {}, 1000);
    let timed;
    try { timed = await t.runner.runNoticeTurn(t.entry, { kind: 'proactive', groupId: '444', delivery: 'wake' }); }
    finally { clearInterval(keepAlive); }
    check('主动回合超时：turnSpeaker 仍是 guest 快照（fail-closed，不还给残留回合原身份）',
      timed.ok === false && t.entry.turnSpeaker !== undefined && t.entry.turnSpeaker !== null
        && t.entry.turnSpeaker.owner === false && t.entry.turnSpeaker.userId === '',
      JSON.stringify({ timed, turnSpeaker: t.entry.turnSpeaker }));
    check('主动回合超时：dshAllowed 保持 false、不发送空回复',
      t.entry.dshAllowed === false && t.sent.length === 0,
      JSON.stringify({ dshAllowed: t.entry.dshAllowed, sent: t.sent.length }));
  }
}

rmSync(tmpRoot, { recursive: true, force: true });
console.log('\n' + pass + '/' + (pass + fail) + ' 项通过');
if (fail > 0) { console.log('P0-3 安全小修自测失败'); process.exit(1); }
console.log('P0-3 安全小修自测通过');
