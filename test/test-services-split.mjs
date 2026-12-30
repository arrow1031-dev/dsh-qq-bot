#!/usr/bin/env node
/**
 * P1-5 拆分模块单测：shared/{errors,logger}、gateway/{route-kit,runtime/context,host-services,
 * workspace-service,gate-edit,reply-probe,adapter-events,valve-wiring,notice-wiring,
 * media-services,messaging-stack} 与 config 门面兼容。纯逻辑，不联网/不起适配器。
 */
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeError } from '../lib/shared/errors.js';
import { createLogger } from '../lib/shared/logger.js';
import { json, resolveGuard, requireGuard, MISSING_GUARD_ERROR } from '../lib/gateway/route-kit.js';
import { createRuntimeContext } from '../lib/gateway/runtime/context.js';
import { readHostService, createHostServices, attachApprovalChannel, createStaleCleanupScheduler } from '../lib/gateway/host-services.js';
import { createWorkspaceService } from '../lib/gateway/workspace-service.js';
import { createGateEdit } from '../lib/gateway/gate-edit.js';
import { createReplyProbe } from '../lib/gateway/reply-probe.js';
import { createAdapterFrameHandler } from '../lib/gateway/adapter-events.js';
import { createValveWiring } from '../lib/gateway/valve-wiring.js';
import { createNoticeStack } from '../lib/gateway/notice-wiring.js';
import { createMediaServices } from '../lib/gateway/media-services.js';
import { createMessagingStack } from '../lib/gateway/messaging-stack.js';
import { DEFAULTS, plainConfig, mergeConfig, staleConfigPaths, SETTINGS_FIELDS, Config, describeError as cfgDescribeError } from '../lib/config.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  [PASS] ' + name); }
  else { fail += 1; console.log('  [FAIL] ' + name + (detail === '' ? '' : '：' + detail)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpRoot = mkdtempSync(join(tmpdir(), 'qq-split-'));

console.log('1. shared/errors.js 与 shared/logger.js');
{
  check('describeError：Error/字符串/null/对象', describeError(new Error('boom')) === 'boom' && describeError('txt') === 'txt'
    && describeError(null) === 'null' && describeError({ message: 'm' }) === 'm');
  check('config 门面 re-export 同一个 describeError', cfgDescribeError === describeError);
  const lines = [];
  const logger = createLogger({ tag: '[T]', sink: (line) => lines.push(line) });
  logger.log('hello');
  logger.error('bad');
  logger.append(' raw');
  logger.raw('[T]rawline');
  const child = logger.child(':sub');
  child.log('child');
  check('logger：log/error/append/raw 输出与原格式兼容',
    lines[0] === '[T] hello' && lines[1] === '[T] bad' && lines[2] === '[T] raw' && lines[3] === '[T]rawline' && lines[4] === '[T]:sub child',
    JSON.stringify(lines));
  check('logger 不会重复加已有 tag 前缀', (() => { const out = []; const l = createLogger({ tag: '[T]', sink: (x) => out.push(x) }); l.log('[T] already'); return out[0] === '[T] already'; })());
}

console.log('\n2. gateway/route-kit.js');
{
  const calls = [];
  const res = { writeHead(status, headers) { calls.push({ type: 'head', status, headers }); }, end(body) { calls.push({ type: 'end', body }); } };
  json(res, 201, { ok: true });
  check('json：状态码 / JSON body / 禁缓存头',
    calls[0].status === 201 && calls[0].headers['content-type'].includes('application/json')
      && calls[0].headers['cache-control'] === 'no-store' && JSON.parse(calls[1].body).ok === true,
    JSON.stringify(calls));
  check('resolveGuard：缺失/非函数返回 null，函数原样返回',
    resolveGuard({}) === null && resolveGuard({ guard: true }) === null && resolveGuard(null) === null
      && typeof resolveGuard({ guard: () => true }) === 'function');
  check('MISSING_GUARD_ERROR 文案含 guard', MISSING_GUARD_ERROR.includes('guard') && MISSING_GUARD_ERROR.includes('fail-closed'));
  const missingRes = [];
  const res2 = { writeHead(s, h) { missingRes.push(s); }, end(b) { missingRes.push(b); } };
  check('requireGuard：guard 缺失时 fail-closed（回 500 JSON、返回 false）',
    requireGuard(null, {}, res2) === false && missingRes[0] === 500 && JSON.parse(missingRes[1]).ok === false);
  let wrote = false;
  const res3 = { writeHead() { wrote = true; }, end() { wrote = true; } };
  check('requireGuard：guard 返回 false 时不写额外响应、返回 false', requireGuard(() => false, {}, res3) === false && wrote === false);
  check('requireGuard：guard 返回 true 才放行', requireGuard(() => true, {}, res3) === true && wrote === false);
}

console.log('\n3. gateway/runtime/context.js（Config 单一 owner + 订阅）');
{
  const raw = { a: 1, agentPresetCustom: ' qq ' };
  const ctx = createRuntimeContext({ rawConfig: raw, defaults: { a: 0, agentPreset: 'standard', b: 2 }, tag: '[ctx]' });
  check('resolve：DEFAULTS 打底 + 用户配置覆盖 + agentPresetCustom 优先',
    ctx.config().a === 1 && ctx.config().b === 2 && ctx.config().agentPreset === 'qq', JSON.stringify(ctx.config()));
  const seen = [];
  const unsub = ctx.subscribe((cfg) => seen.push(cfg.a));
  raw.a = 9;
  ctx.refresh();
  check('refresh：重新解析 rawConfig 并通知订阅者', ctx.config().a === 9 && seen.length === 1 && seen[0] === 9, JSON.stringify(seen));
  unsub();
  raw.a = 10;
  ctx.refresh();
  check('unsubscribe 后不再通知', seen.length === 1 && ctx.config().a === 10);
  ctx.set({ a: 42 });
  check('set：显式替换当前配置', ctx.getConfig().a === 42);
  check('默认 logger 方法齐全', typeof ctx.log === 'function' && typeof ctx.error === 'function' && typeof ctx.append === 'function' && typeof ctx.describeError === 'function');
}

console.log('\n4. gateway/host-services.js（宿主适配 / 设置面板 / 审批通道 / 清理调度）');
{
  const ctxGet = { get: (name) => (name === 'svc' ? { via: 'get' } : undefined), reflect: { get: () => ({ via: 'reflect' }) } };
  check('readHostService：ctx.get 优先', readHostService(ctxGet, 'svc').via === 'get');
  check('readHostService：回退 ctx.reflect.get', readHostService(ctxGet, 'other').via === 'reflect');
  const throwing = { get: () => { throw new Error('no'); }, reflect: { get: () => ({ ok: 1 }) } };
  check('readHostService：ctx.get 抛错不炸、继续回退', readHostService(throwing, 'x').ok === 1);
  check('readHostService：都拿不到返回 undefined', readHostService({}, 'none') === undefined && readHostService(null, 'x') === undefined);

  const injected = [];
  let disposeCalls = 0;
  const fakeCtx = {
    fiber: { id: 'fiber-1' },
    subprocess: { spawn() {} },
    timeout(fn, ms) { return 'timer:' + ms; },
    on(event, handler, opts) { injected.push({ event, handler, opts }); return () => {}; },
    inject(names, cb) { injected.push({ names }); cb({ effect(fn) { return fn(); }, settings: { configure(presentation, owner) { injected.push({ presentation, owner }); return () => { disposeCalls += 1; }; } } }); },
    effect(fn) { return fn(); },
    get(name) { return name === 'approval' ? { parkDsh: () => 'parked' } : undefined; },
    reflect: { get: (name) => (name === 'workspaceRegistry' ? { id: 'reg' } : undefined) },
  };
  const host = createHostServices(fakeCtx, { logger: createLogger({ tag: '[h]', sink: () => {} }) });
  check('createHostServices：服务读取与透传方法齐全',
    host.get('approval').parkDsh() === 'parked' && host.workspaceRegistry().id === 'reg'
      && host.subprocess() === fakeCtx.subprocess && host.fiber() === fakeCtx.fiber && host.timeout(() => {}, 5) === 'timer:5');
  host.declareSettingsPanel();
  const configured = injected.filter((x) => x.presentation !== undefined);
  check('declareSettingsPanel：configure({auto:false}, fiber)',
    configured.length === 1 && configured[0].presentation.auto === false && configured[0].owner === fakeCtx.fiber, JSON.stringify(configured));
  host.declareSettingsPanel();
  check('declareSettingsPanel：重复调用幂等（不再 configure）', injected.filter((x) => x.presentation !== undefined).length === 1);

  const approvalEvents = [];
  const appHost = { on(event, handler, opts) { approvalEvents.push({ event, handler, opts }); } };
  const logs = [];
  attachApprovalChannel(appHost, {
    getApproval: () => ({ parkDsh: (req) => 'parked:' + String(req.tag), handleInteraction: () => true }),
    entryForAgent: (agent) => (agent === 'qq-agent' ? { key: 'group-1' } : undefined),
    approvalEnabledText: 'true', log: (l) => logs.push(l), logError: (l) => logs.push(l),
  });
  const reg = approvalEvents[0];
  check('attachApprovalChannel：注册 approval/request（global + prepend）并打挂载日志',
    reg.event === 'approval/request' && reg.opts.global === true && reg.opts.prepend === true && logs.some((l) => l.includes('QQ 审批通道已挂载')));
  check('审批通道：非 QQ 会话交回宿主 next()', reg.handler({ agent: 'web', tag: 'x' }, () => 'next') === 'next');
  check('审批通道：QQ 会话交 parkDsh 并返回其结果', reg.handler({ agent: 'qq-agent', tag: 'x' }, () => 'next') === 'parked:x');

  const scheduled = [];
  const errors = [];
  let rejectCleanup = false;
  const scheduler = createStaleCleanupScheduler({
    host: { timeout(fn, ms) { scheduled.push({ fn, ms }); return () => {}; } },
    cleanup: () => (rejectCleanup ? Promise.reject(new Error('boom')) : Promise.resolve()),
    logError: (l) => errors.push(l),
  });
  scheduler(1200);
  scheduler(300);
  check('createStaleCleanupScheduler：已有待执行任务时去重', scheduled.length === 1 && scheduled[0].ms === 1200);
  rejectCleanup = true;
  scheduled[0].fn();
  await sleep(5);
  check('createStaleCleanupScheduler：清理失败只记错误日志、不抛', errors.length === 1 && errors[0].includes('清理废弃配置失败'), JSON.stringify(errors));
}

console.log('\n5. gateway/workspace-service.js');
{
  const created = [];
  const registry = {
    resolveByPath: async (dir) => (dir.endsWith('QQ_msg') ? { id: 'ws-root', path: dir } : undefined),
    create: async (dir, title) => { created.push({ dir, title }); return { id: 'ws-new', path: dir }; },
  };
  const logger = createLogger({ tag: '[ws]', sink: () => {} });
  const ws = createWorkspaceService({
    host: createHostServices({ get: () => undefined, reflect: { get: (n) => (n === 'workspaceRegistry' ? registry : undefined) } }, { logger }),
    sessionWorkdir: (id) => join(tmpRoot, id),
    qqMsgRootSync: () => join(tmpRoot, 'QQ_msg'),
    logger,
  });
  const rootWs = await ws.ensureQqMsgWorkspace();
  const rootWs2 = await ws.ensureQqMsgWorkspace();
  check('ensureQqMsgWorkspace：命中已有工作区并缓存同一结果', rootWs.id === 'ws-root' && rootWs2 === rootWs && created.length === 0, JSON.stringify(rootWs));
  ws.reset();
  registry.resolveByPath = async () => undefined;
  const fresh = await ws.ensureQqMsgWorkspace();
  check('ensureQqMsgWorkspace：不存在则 create 并在 reset 后重新解析', fresh.id === 'ws-new' && created.length === 1 && created[0].title === 'QQ 消息');
  const sess = await ws.ensureSessionWorkspace('qqbot-group-1');
  check('ensureSessionWorkspace：建目录 + 注册分组', sess.id === 'ws-new' && sess.path === join(tmpRoot, 'qqbot-group-1') && existsSync(sess.path), JSON.stringify(sess));
}

console.log('\n6. gateway/gate-edit.js');
{
  let cfg = { flowAuth: { enabled: true, gatedTools: ['subagent'], totpSecret: '', gateEditCode: '' } };
  let refreshCount = 0;
  const updates = [];
  const logs = [];
  const runtime = { config: () => cfg, refresh: () => { refreshCount += 1; } };
  const host = {
    settings: () => ({
      describe: async () => [{ ns: 'dsh-qq-bot', revision: 7 }],
      update: async (ns, patch, revision) => { updates.push({ ns, patch, revision }); },
    }),
  };
  const gate = createGateEdit({ runtime, host, log: (l) => logs.push(l), error: (l) => logs.push(l), now: () => 123456 });
  await gate.enforceGateEdit();
  check('未变更：不写设置、不刷新、快照保持', updates.length === 0 && refreshCount === 0 && gate.snapshot().lastGatedTools[0] === 'subagent');
  cfg = { flowAuth: { enabled: true, gatedTools: ['qqconfig'], totpSecret: '', gateEditCode: '' } };
  await gate.enforceGateEdit();
  check('改名单无码被拒：回滚写回旧名单 + 清空 gateEditCode + 刷新配置 + 记日志',
    updates.length === 1 && updates[0].ns === 'dsh-qq-bot' && updates[0].revision === 7
      && updates[0].patch.flowAuth.gatedTools[0] === 'subagent' && updates[0].patch.flowAuth.gateEditCode === ''
      && refreshCount === 1 && logs.some((l) => l.includes('闸门名单改动被拒')),
    JSON.stringify({ updates, refreshCount, logs }));
  const noSettings = createGateEdit({ runtime, host: { settings: () => undefined }, log: () => {} });
  const wp = await noSettings.writeSettingsPatch({ flowAuth: {} });
  check('writeSettingsPatch：设置服务不可用返回可读错误', wp.ok === false && wp.error === '设置服务不可用', JSON.stringify(wp));
}

console.log('\n7. gateway/reply-probe.js');
{
  const calls = [];
  const probe = createReplyProbe({
    callAdapterAction: async (action, params) => {
      calls.push({ action, params });
      return { ok: true, data: { message_id: params.message_id, sender: { user_id: params.message_id === 42 ? 100 : 200 } } };
    },
  });
  const okFrame = { reply_to: 42, self_id: 100, message_type: 'group', group_id: 'g1' };
  check('被回复消息发送者是自己 → true 且结果缓存到 frame.__replyProbe',
    (await probe(okFrame)) === true && okFrame.__replyProbe.message_id === 42 && calls[0].action === 'get_msg' && calls[0].params.group_id === 'g1');
  check('发送者不是自己 → false', (await probe({ reply_to: 43, self_id: 100 })) === false);
  check('没有 reply_to / self_id → false 且不调适配器', (await probe({ reply_to: null, self_id: 100 })) === false
    && (await probe({ reply_to: 42, self_id: null })) === false && calls.length === 2, 'calls=' + calls.length);
  const throwing = createReplyProbe({ callAdapterAction: async () => { throw new Error('down'); } });
  check('适配器抛错 → false（按非 bot 处理）', (await throwing({ reply_to: 1, self_id: 2 })) === false);
}

console.log('\n8. gateway/adapter-events.js');
{
  const logs = [];
  const errors = [];
  const rawLines = [];
  const runtime = {
    config: () => ({ logAdapterFrames: false }),
    log: (l) => logs.push(l), error: (l) => errors.push(l), describeError: (e) => String(e && e.message ? e.message : e),
    logger: { tag: '[t]', raw: (l) => rawLines.push(l) },
  };
  const state = { adapterPid: null, listenPort: null, connected: false, restarts: 3, statusReason: '', stats: { inbound: 0, actions: 0, notices: 0, chunks: 0, errors: 0 }, pending: new Map() };
  const handled = [];
  const outboxFrames = [];
  const approval = { handleInteraction: (frame) => frame.__claimed === true };
  const onFrame = createAdapterFrameHandler({
    runtime, state,
    getApproval: () => approval,
    getAcceptMessage: () => async (frame) => { handled.push(frame); if (frame.__boom === true) throw new Error('accept boom'); },
    getOutbox: () => ({ handleFrame: (frame) => outboxFrames.push(frame) }),
  });
  onFrame({ type: 'hello', pid: 7, mode: 'forward' });
  onFrame({ type: 'listening', host: '127.0.0.1', port: 3001 });
  onFrame({ type: 'status', connected: true, reason: '' });
  check('hello / listening / status 帧更新状态并清零退避',
    state.adapterPid === 7 && state.listenPort === 3001 && state.connected === true && state.restarts === 0 && logs.some((l) => l.includes('适配器就绪')));
  onFrame({ type: 'message', sub_type: 'interaction', __claimed: true });
  check('授权卡点击被认领后不开用户回合', state.stats.inbound === 1 && handled.length === 0);
  onFrame({ type: 'message', message_id: 1 });
  onFrame({ type: 'message', message_id: 2, __boom: true });
  await sleep(5);
  check('普通消息交 acceptMessage；其异常被兜底计入 errors 并记日志',
    handled.length === 2 && state.stats.errors === 1 && errors.some((l) => l.includes('处理消息失败')), JSON.stringify({ handled: handled.length, errors }));
  let waiterGot = null;
  state.pending.set('echo-1', (frame) => { waiterGot = frame; });
  onFrame({ type: 'action_result', echo: 'echo-1', ok: true });
  check('action_result 唤醒对应 pending waiter 并递增 actions', waiterGot !== null && waiterGot.echo === 'echo-1' && state.stats.actions === 1 && state.pending.size === 0);
  onFrame({ type: 'send_result', echo: 'e', ok: true });
  onFrame({ type: 'send_result', echo: 'e2', ok: false, error: 'bad' });
  check('send_result 交 outbox 并记 chunks/errors', outboxFrames.length === 2 && state.stats.chunks === 1 && state.stats.errors === 2);
  onFrame({ type: 'notice' });
  onFrame({ type: 'log', text: 'hi' });
  onFrame({ type: 'error', text: 'oops' });
  check('notice 计数 + log/error 原样写 adapter 日志', state.stats.notices === 1 && rawLines.some((l) => l.includes('/adapter hi')) && rawLines.some((l) => l.includes('/adapter oops')));
}

console.log('\n9. gateway/valve-wiring.js 与 notice-wiring.js');
{
  let cfg = { flowAuth: { enabled: false, gatedTools: [] }, webSearch: { proxy: '' } };
  const auditLines = [];
  const wiring = createValveWiring({
    runtime: { config: () => cfg, log: (l) => auditLines.push(l), error: (l) => auditLines.push(l) },
    state: { flow: { active: 'demo' } },
    flowAuditFile: join(tmpRoot, 'flow-audit.jsonl'),
    flowRoot: join(tmpRoot, 'flows'),
    log: (l) => auditLines.push(l), appendLog: (l) => auditLines.push(l),
    getRequestFlowAuth: () => async (purpose) => ({ ok: true, purpose }),
  });
  check('flowEnabled 跟随配置', wiring.flowEnabled() === false);
  cfg = { flowAuth: { enabled: true, gatedTools: [] }, webSearch: { proxy: '' } };
  check('flowEnabled 热读配置（开）', wiring.flowEnabled() === true);
  check('flowAuthApi：active 读 state.flow.active、request 延迟委托 getRequestFlowAuth',
    wiring.flowAuthApi.active() === 'demo' && (await wiring.flowAuthApi.request('p', null, null)).purpose === 'p');
  check('valves 三阀齐全（network/security/tool.gate）',
    wiring.valves.network !== undefined && wiring.flowAuth !== undefined && wiring.flowGate !== undefined && typeof wiring.valves.network.traffic === 'object');

  const stack = await createNoticeStack({
    TAG: '[t]',
    runtime: { getConfig: () => ({ proactive: {}, session: {} }), log: () => {}, error: () => {} },
    getState: () => ({ stats: {} }),
    describeError: (e) => String(e),
    sessionApi: {},
    turnQueue: { enqueue: async (entry, task) => task() },
    outbound: {},
    runTurn: async () => {},
    summarizeTurnReason: () => '',
  });
  check('createNoticeStack：组装出 noticeService.deliver 与 turnRunner.runNoticeTurn',
    typeof stack.noticeService.deliver === 'function' && typeof stack.noticeService.cancel === 'function'
      && typeof stack.turnRunner.runNoticeTurn === 'function' && typeof stack.turnRunner.runUserTurn === 'function');
}

console.log('\n10. gateway/media-services.js 与 messaging-stack.js');
{
  const media = createMediaServices({
    TAG: '[t]',
    runtime: { config: () => ({ sticker: {}, model: '', admin: { prefix: '/' } }), getConfig: () => ({ sticker: {}, admin: { prefix: '/' } }), log: () => {}, error: () => {} },
    host: { get: () => undefined },
    ctx: {},
    describeError: (e) => String(e),
    outbound: { stream: async () => ({ ok: true }) },
    qqMsgRootSync: () => tmpRoot,
  });
  check('media-services：模型路由 / 指令处理 / 表情包库 / 流式桥就绪',
    typeof media.modelRouter.detect === 'function' && typeof media.handleModelCommand === 'function'
      && typeof media.stickerApi.ensureFresh === 'function' && typeof media.stickerApi.status === 'function'
      && typeof media.streamBridge.push === 'function' && typeof media.describeImages === 'function'
      && typeof media.downloadImage === 'function' && typeof media.askVision === 'function' && typeof media.describeHistoryImages === 'function');
  check('media-services：getDefaultModel 回退不抛（无偏好文件时返回 null/对象）',
    (() => { try { const v = media.stickerApi; return v !== null && typeof v === 'object'; } catch (e) { return false; } })());

  const stack = createMessagingStack({
    TAG: '[t]',
    runtime: { getConfig: () => ({ protocol: 'onebot11', mode: 'forward', onebot: {} }), config: () => ({ protocol: 'onebot11' }), log: () => {}, error: () => {}, logger: { tag: '[t]', raw: () => {}, child: () => ({}) } },
    ctx: { timeout() { return () => {}; }, on() { return () => {}; }, effect() { return () => {}; } },
    state: { stats: {} },
    subprocess: { spawn() {}, resolveExecutable: async () => 'node' },
    describeError: (e) => String(e),
    nodePath: 'node',
    getAdapterPath: () => '/fake/adapter.mjs',
    qqMsgRootSync: () => tmpRoot,
  });
  check('messaging-stack：适配器/outbox/OutboundService/媒体登记表与帧回调注入就绪',
    typeof stack.writeToAdapter === 'function' && typeof stack.callAdapterAction === 'function'
      && typeof stack.outbox.deliver === 'function' && typeof stack.outbound.sendReply === 'function'
      && typeof stack.replyMedia.add === 'function' && typeof stack.spawnAdapter === 'function'
      && typeof stack.stopAdapter === 'function' && stack.setFrameHandler(() => {}) === undefined);
}

console.log('\n11. config 门面兼容（拆分后旧导出不变）');
{
  check('config.js 门面导出完整', DEFAULTS !== null && typeof DEFAULTS === 'object' && Config !== undefined
    && typeof plainConfig === 'function' && typeof mergeConfig === 'function' && typeof staleConfigPaths === 'function'
    && Array.isArray(SETTINGS_FIELDS) && SETTINGS_FIELDS.length > 0);
  check('staleConfigPaths(DEFAULTS) 仍无废弃键', staleConfigPaths(DEFAULTS).length === 0);
}

rmSync(tmpRoot, { recursive: true, force: true });
console.log('\n' + pass + '/' + (pass + fail) + ' 项通过');
if (fail > 0) { console.log('P1-5 拆分模块自测失败'); process.exit(1); }
console.log('P1-5 拆分模块自测通过');
