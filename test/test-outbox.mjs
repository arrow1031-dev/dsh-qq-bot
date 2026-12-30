#!/usr/bin/env node
/**
 * 统一出站层（outbox + OutboundService）自测：`node test/test-outbox.mjs`
 *
 * 守的是：echo 回执关联、超时/适配器退出标 accepted、action 帧、actionFirst 私聊回退、
 * 同会话串行队列、累积延迟（scheduledDelayMs）调度、显式 [/br/] 分条、同步发卡路径、
 * 以及 OutboundService 门面的快路径帧字段等价。
 */
import { createOutbox } from '../lib/message/outbound/outbox.js';
import { createOutboundService } from '../lib/gateway/outbound.js';
import { createOutboundMessage } from '../lib/message/outbound/envelope.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const json = (v) => JSON.stringify(v);
const flush = () => new Promise((resolve) => setImmediate(resolve));
const CFG = { protocol: 'onebot11', reply: { maxChars: 1200, bubbleSplit: false, officialMarkdown: true, bubbleGapMinMs: 0, bubbleGapMaxMs: 0 } };

function makeFake(overrides = {}) {
  const state = {
    sent: [],
    actions: [],
    nextMessageId: 100,
    clock: 1700000000000,
    sleeps: [],
    writeMode: overrides.writeMode === undefined ? 'auto' : overrides.writeMode,
  };
  let outbox = null;
  const scheduleReceipt = (frame) => {
    if (state.writeMode !== 'auto') return;
    setImmediate(() => {
      if (outbox !== null) outbox.handleFrame({ type: 'send_result', ok: true, echo: frame.echo ?? null, message_id: state.nextMessageId++ });
    });
  };
  const writeToAdapter = (frame) => {
    state.sent.push(frame);
    if (overrides.writeOk === false) return false;
    scheduleReceipt(frame);
    return true;
  };
  const writeToAdapterAsync = async (frame, timeoutMs) => {
    state.sent.push({ ...frame, __async: true, __timeoutMs: timeoutMs });
    if (overrides.writeOk === false) return false;
    scheduleReceipt(frame);
    return true;
  };
  const callAdapterAction = async (action, params, timeoutMs) => {
    state.actions.push({ action, params, timeoutMs });
    if (typeof overrides.callAction === 'function') return overrides.callAction(action, params, timeoutMs);
    return overrides.actionResult === undefined ? { ok: true, data: { message_id: state.nextMessageId++ } } : overrides.actionResult;
  };
  outbox = createOutbox({
    getConfig: () => (typeof overrides.config === 'function' ? overrides.config() : (overrides.config || CFG)),
    writeToAdapter,
    writeToAdapterAsync,
    callAdapterAction,
    log: (line) => { if (overrides.logs !== undefined) overrides.logs.push(line); },
    now: () => state.clock,
    sleep: async (ms) => { state.sleeps.push(ms); state.clock += ms; },
    random: overrides.random === undefined ? () => 0 : overrides.random,
    receiptTimeoutMs: overrides.receiptTimeoutMs,
  });
  const outbound = createOutboundService({ getConfig: () => (typeof overrides.config === 'function' ? overrides.config() : (overrides.config || CFG)), outbox });
  return { outbox, outbound, state };
}

console.log('1. send 帧 echo 回执：成功 delivered / 失败 failed / 未知 echo 忽略');
{
  const manual = makeFake({ writeMode: 'manual' });
  const env = createOutboundMessage({ to: { kind: 'group', id: '123' }, text: 'hello' });
  const pending = manual.outbox.deliver(env);
  await flush();
  const frame = manual.state.sent[0];
  check('写帧带唯一 echo（qqo-<envelopeId>-0）', manual.state.sent.length === 1 && frame.echo === 'qqo-' + env.id + '-0' && frame.text === 'hello' && !('message' in frame), json(frame));
  check('写成功后登记 pending 回执', manual.outbox.pendingReceipts().length === 1 && manual.outbox.pendingReceipts()[0].echo === frame.echo);
  check('write 回执已记录', env.receipts.length === 1 && env.receipts[0].stage === 'write' && env.receipts[0].ok === true);
  check('未知 echo 的 send_result 返回 false', manual.outbox.handleFrame({ type: 'send_result', ok: true, echo: 'nope' }) === false);
  check('非 send_result 帧不处理', manual.outbox.handleFrame({ type: 'status', connected: true }) === false);
  check('命中 echo 的 send_result 返回 true', manual.outbox.handleFrame({ type: 'send_result', ok: false, echo: frame.echo, error: '平台拒绝' }) === true);
  const res = await pending;
  check('ok:false → failed', res.ok === false && res.status === 'failed' && res.error === '平台拒绝' && env.status === 'failed', json(res));
  check('失败回执 stage=send_result ok=false', env.receipts.some((r) => r.stage === 'send_result' && r.ok === false && r.error === '平台拒绝'));
  check('pending 清空、失败计数 +1', manual.outbox.pendingReceipts().length === 0 && manual.outbox.stats().failed === 1 && manual.outbox.stats().pending === 0);

  const auto = makeFake();
  const env2 = createOutboundMessage({ to: { kind: 'group', id: '123' }, text: 'hello' });
  const res2 = await auto.outbox.deliver(env2);
  check('ok:true → delivered 且带 messageId', res2.ok === true && res2.status === 'delivered' && res2.results[0].messageId === 100 && env2.status === 'delivered', json(res2));
  check('回执含 write + send_result(messageId)', env2.receipts.length === 2 && env2.receipts[1].stage === 'send_result' && env2.receipts[1].ok === true && env2.receipts[1].messageId === 100);
  check('统计：delivered=1 parts=1', auto.outbox.stats().delivered === 1 && auto.outbox.stats().parts === 1);
}

console.log('\n2. 大帧（base64 图片）走 writeToAdapterAsync');
{
  const fake = makeFake();
  const big = 'base64://' + 'A'.repeat(8192);
  const env = createOutboundMessage({ to: { kind: 'group', id: '1' }, content: [{ type: 'text', text: '看图' }, { type: 'image', data: { file: big } }] });
  const res = await fake.outbox.deliver(env);
  check('大图帧走异步写并带 15s 超时', fake.state.sent.length === 1 && fake.state.sent[0].__async === true && fake.state.sent[0].__timeoutMs === 15000, json({ async: fake.state.sent[0].__async, timeout: fake.state.sent[0].__timeoutMs }));
  check('异步写成功 → delivered，message 段保序', res.ok === true && res.status === 'delivered' && fake.state.sent[0].message.map((s) => s.type).join(',') === 'text,image');
  const env2 = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'small' });
  await fake.outbox.deliver(env2);
  check('小文本帧仍走同步写（不带 __async）', fake.state.sent[1].__async === undefined);
}

console.log('\n3. 回执超时 → accepted（不假装 delivered）');
{
  const logs = [];
  const fake = makeFake({ writeMode: 'manual', receiptTimeoutMs: 8, logs });
  const env = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'timeout' });
  const res = await fake.outbox.deliver(env);
  check('超时后状态 accepted、ok 仍为 true 且标记 timeout', res.ok === true && res.status === 'accepted' && res.results[0].timeout === true && env.status === 'accepted', json(res));
  check('超时计数 +1、pending 清空', fake.outbox.stats().timeouts === 1 && fake.outbox.pendingReceipts().length === 0 && fake.outbox.stats().accepted === 1);
  check('超时回执记为未确认（ok=false + 回执超时）', env.receipts.some((r) => r.stage === 'send_result' && r.ok === false && String(r.error).includes('回执超时')));
}

console.log('\n4. 适配器退出 → 在途回执全部 accepted');
{
  const fake = makeFake({ writeMode: 'manual' });
  const env = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'inflight' });
  const pending = fake.outbox.deliver(env);
  await flush();
  check('写帧后在途回执可见', fake.outbox.pendingReceipts().length === 1);
  const settled = fake.outbox.adapterDown('退出码 1');
  check('adapterDown 结算 1 条在途回执', settled === 1);
  const res = await pending;
  check('适配器退出 → accepted（不是 delivered）', res.ok === true && res.status === 'accepted' && res.results[0].status === 'accepted' && res.results[0].note.includes('适配器退出'), json(res));
  check('envelope 状态 accepted、回执记录退出原因', env.status === 'accepted' && env.receipts.some((r) => r.stage === 'send_result' && r.ok === false && String(r.error).includes('适配器退出')));
  check('pending 清空', fake.outbox.stats().pending === 0);
}

console.log('\n5. action 帧（文件上传走 callAdapterAction）');
{
  const qqCfg = { protocol: 'qq-official', reply: { maxChars: 1200, officialMarkdown: true } };
  const fake = makeFake({ config: qqCfg, callAction: async () => ({ ok: true, data: { message_id: 'FILE-1', file_info: 'fi' } }) });
  const env = createOutboundMessage({ to: { kind: 'private', id: 'openid-1' }, content: [{ type: 'file', data: { path: '/tmp/a.zip', name: 'a.zip', delivery: 'action' } }], meta: { source: { kind: 'flow' } } });
  const res = await fake.outbox.deliver(env);
  check('action 帧调用 callAdapterAction 并传 120s 超时', fake.state.actions.length === 1 && fake.state.actions[0].action === 'upload_private_file' && fake.state.actions[0].timeoutMs === 120000 && fake.state.actions[0].params.user_id === 'openid-1', json(fake.state.actions));
  check('action 成功 → delivered 且带 messageId', res.ok === true && res.status === 'delivered' && res.results[0].kind === 'action' && res.results[0].messageId === 'FILE-1' && res.results[0].action === 'upload_private_file');
  check('action 回执 stage=action_result', env.receipts.some((r) => r.stage === 'action_result' && r.ok === true && r.messageId === 'FILE-1'));
  check('action 帧不写适配器 stdin send 帧', fake.state.sent.length === 0);

  const failFake = makeFake({ config: qqCfg, callAction: async () => ({ ok: false, error: '接口拒绝' }) });
  const envFail = createOutboundMessage({ to: { kind: 'private', id: 'openid-1' }, content: [{ type: 'file', data: { path: '/tmp/a.zip', name: 'a.zip', delivery: 'action' } }] });
  const resFail = await failFake.outbox.deliver(envFail);
  check('action 失败 → failed 且回执带错误', resFail.ok === false && resFail.status === 'failed' && resFail.error === '接口拒绝' && envFail.receipts.some((r) => r.stage === 'action_result' && r.ok === false && r.error === '接口拒绝'));

  const noAction = createOutbox({ getConfig: () => qqCfg, writeToAdapter: () => true, writeToAdapterAsync: async () => true, now: () => 1, sleep: async () => {} });
  const envNo = createOutboundMessage({ to: { kind: 'private', id: 'openid-1' }, content: [{ type: 'file', data: { path: '/tmp/a.zip', name: 'a.zip', delivery: 'action' } }] });
  const resNo = await noAction.deliver(envNo);
  check('缺少 callAdapterAction 时 action 失败而不抛错', resNo.ok === false && resNo.status === 'failed' && /callAdapterAction/.test(resNo.error));
}

console.log('\n6. actionFirst：私聊文本先 action 后 send 帧（auth-flow 旧语义）');
{
  const qqCfg = { protocol: 'qq-official', reply: { maxChars: 1200, officialMarkdown: true } };
  const okFake = makeFake({ config: qqCfg, actionResult: { ok: true, data: { message_id: 55 } } });
  const res = await okFake.outbound.sendPrivateText('10001', '【流程授权】验证码');
  check('action 成功：不写 send 帧、参数为 user_id 数字 + message、超时 8s', okFake.state.sent.length === 0 && okFake.state.actions.length === 1 && okFake.state.actions[0].action === 'send_private_msg' && okFake.state.actions[0].params.user_id === 10001 && okFake.state.actions[0].params.message === '【流程授权】验证码' && okFake.state.actions[0].timeoutMs === 8000);
  check('action 成功：返回 delivered + messageId', res.ok === true && res.status === 'delivered' && res.results[0].messageId === 55, json(res));

  const failFake = makeFake({ config: qqCfg, actionResult: { ok: false, error: '协议不支持' } });
  const res2 = await failFake.outbound.sendPrivateText('10001', 'fallback text');
  const frame = failFake.state.sent[0];
  check('action 失败：退到 send 帧且不带 markdown 字段', failFake.state.actions.length === 1 && failFake.state.sent.length === 1 && frame.type === 'send' && frame.message_type === 'private' && frame.target_id === '10001' && frame.text === 'fallback text' && !('markdown' in frame), json(frame));
  check('action 失败回退后仍 delivered', res2.ok === true && res2.status === 'delivered' && res2.results[0].kind === 'text');
}

console.log('\n7. 同会话串行队列 + 累积延迟调度（scheduledDelayMs）');
{
  const cfgGap = { protocol: 'onebot11', reply: { maxChars: 1200, bubbleSplit: false, officialMarkdown: true, bubbleGapMinMs: 100, bubbleGapMaxMs: 100 } };
  const fake = makeFake({ config: cfgGap });
  const env = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '一[/br/]\n二[/br/]\n三' });
  const res = await fake.outbox.deliver(env);
  check('[/br/] 拆成 3 条 send 帧且顺序正确', fake.state.sent.length === 3 && fake.state.sent.map((f) => f.text).join('|') === '一|二|三' && res.status === 'delivered');
  check('累积延迟按剩余时间等待（100ms + 余下 100ms，不重复等 200ms）', json(fake.state.sleeps) === json([100, 100]), json(fake.state.sleeps));
  check('每帧独立 echo 序号', fake.state.sent.map((f) => f.echo).join(',') === ['0', '1', '2'].map((n) => 'qqo-' + env.id + '-' + n).join(','));

  const cfgZero = { protocol: 'onebot11', reply: { maxChars: 1200, bubbleSplit: false, officialMarkdown: true, bubbleGapMinMs: 0, bubbleGapMaxMs: 0 } };
  const zero = makeFake({ config: cfgZero });
  await zero.outbox.deliver(createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '一[/br/]\n二' }));
  check('gap=0 时不等待', zero.state.sleeps.length === 0 && zero.state.sent.length === 2);

  const serial = makeFake({ config: cfgGap });
  const envA = createOutboundMessage({ to: { kind: 'group', id: '9' }, text: 'A1[/br/]\nA2' });
  const envB = createOutboundMessage({ to: { kind: 'group', id: '9' }, text: 'B1' });
  const [r1, r2] = await Promise.all([serial.outbox.deliver(envA), serial.outbox.deliver(envB)]);
  check('同会话并发投递按队列严格串行（envA 两条都在 envB 之前）', r1.ok === true && r2.ok === true && serial.state.sent.map((f) => f.text).join('|') === 'A1|A2|B1', json(serial.state.sent.map((f) => f.text)));
  check('串行队列跑完自动清理', serial.outbox.stats().queues === 0);

  const bubbleCfg = { protocol: 'onebot11', reply: { maxChars: 1200, bubbleSplit: true, bubbleGapMinMs: 100, bubbleGapMaxMs: 100, officialMarkdown: true } };
  const bubbleFake = makeFake({ config: bubbleCfg });
  const bubbleEnv = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '第一句\n\n第二句', reply: { messageId: 5, quote: true } });
  const bubbleRes = await bubbleFake.outbox.deliver(bubbleEnv);
  check('自动气泡拆分也走 outbox 调度（延迟 100ms、两帧按序）', bubbleRes.ok === true && bubbleFake.state.sent.length === 2 && bubbleFake.state.sent.map((f) => f.text).join('|') === '第一句|第二句' && json(bubbleFake.state.sleeps) === json([100]), json({ delays: bubbleFake.state.sleeps, texts: bubbleFake.state.sent.map((f) => f.text) }));
  check('延迟气泡的引用只放首帧', bubbleFake.state.sent[0].reply_to === 5 && bubbleFake.state.sent[1].reply_to === undefined);
}

console.log('\n8. deliverSync（授权卡同步写帧 + 后续回执）');
{
  const qqCfg = { protocol: 'qq-official', reply: { maxChars: 1200, officialMarkdown: true } };
  const fake = makeFake({ config: qqCfg, writeMode: 'manual' });
  const env = createOutboundMessage({
    to: { kind: 'private', id: 'owner-1' },
    content: [{ type: 'card', data: { markdown: '# 授权', plainText: '授权', keyboard: { content: { rows: [] } } } }],
  });
  const res = fake.outbound.deliverSync(env);
  const frame = fake.state.sent[0];
  check('同步写帧即刻落到适配器', fake.state.sent.length === 1 && frame.type === 'send' && frame.message_type === 'private' && frame.target_id === 'owner-1' && frame.markdown === '# 授权' && frame.text === '授权' && frame.keyboard !== undefined, json(frame));
  check('deliverSync 返回 accepted + echo', res.ok === true && res.status === 'accepted' && env.status === 'accepted' && typeof frame.echo === 'string' && res.results[0].echo === frame.echo, json(res));
  check('同步路径也登记 pending 回执', fake.outbox.pendingReceipts().length === 1 && env.receipts.some((r) => r.stage === 'write' && r.ok === true));
  fake.outbox.handleFrame({ type: 'send_result', ok: true, echo: frame.echo, message_id: 'CARD-1' });
  check('后续 send_result 结算回执并清 pending', fake.outbox.pendingReceipts().length === 0 && env.receipts.some((r) => r.stage === 'send_result' && r.ok === true && r.messageId === 'CARD-1'));

  const fail = makeFake({ config: qqCfg, writeMode: 'manual', writeOk: false });
  const resFail = fail.outbound.deliverSync(createOutboundMessage({ to: { kind: 'private', id: 'owner-1' }, text: 'x' }));
  check('同步写失败 → ok=false status=failed', resFail.ok === false && resFail.status === 'failed' && resFail.error === '适配器未接受');
  const dropped = fail.outbound.deliverSync(createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '' }));
  check('空文本同步投递 → dropped 且不写帧', dropped.status === 'dropped' && dropped.ok === false);
}

console.log('\n9. 丢弃 / translate 纯函数 / 统计');
{
  const fake = makeFake();
  const envEmpty = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: '' });
  const res = await fake.outbox.deliver(envEmpty);
  check('空文本 deliver → dropped、不写帧', res.ok === false && res.status === 'dropped' && envEmpty.status === 'dropped' && fake.state.sent.length === 0);
  check('dropped 计数 +1', fake.outbox.stats().dropped === 1);
  const envInvalid = createOutboundMessage({ text: 'x' });
  const resInv = await fake.outbox.deliver(envInvalid);
  check('缺目标 → dropped', resInv.status === 'dropped' && fake.state.sent.length === 0);

  const plain = makeFake();
  const envT = createOutboundMessage({ to: { kind: 'group', id: '1' }, text: 'hi' });
  const plan = plain.outbox.translate(envT);
  check('translate 只返回 Plan 不写帧不登记回执', plan.status === 'compiled' && plan.frames.length === 1 && plain.state.sent.length === 0 && plain.outbox.pendingReceipts().length === 0 && envT.status === 'created');
}

console.log('\n10. OutboundService 门面：sendReply 快路径 / send / upload / stream');
{
  const fake = makeFake();
  const frame = { message_type: 'group', group_id: '123456', user_id: '9', message_id: 98765 };
  const res = await fake.outbound.sendReply(frame, 'hello', true);
  const sent = fake.state.sent[0];
  const expected = { type: 'send', message_type: 'group', target_id: '123456', text: 'hello', reply_to: 98765 };
  const { echo, ...rest } = sent;
  check('sendReply 快路径帧与旧 sendReply 逐字段一致（echo 之外）', json(rest) === json(expected), json(sent));
  check('sendReply 帧带 echo 回执键', echo === 'qqo-' + res.envelopeId + '-0' && res.status === 'delivered');
  check('纯文本帧不含 message 字段', !('message' in sent));

  const noQuote = await fake.outbound.sendReply({ message_type: 'group', group_id: '123456', user_id: '9', message_id: 98765 }, 'hello', false);
  check('withQuote=false 不带 reply_to', noQuote.ok === true && fake.state.sent[1].reply_to === undefined);
  const priv = await fake.outbound.sendReply({ message_type: 'private', user_id: '88888', message_id: 98765 }, 'hello', true);
  check('私聊即使 quote=true 也不带 reply_to', priv.ok === true && fake.state.sent[2].message_type === 'private' && fake.state.sent[2].target_id === '88888' && fake.state.sent[2].reply_to === undefined);

  const sent0 = fake.state.sent.length;
  const mix = await fake.outbound.send({ kind: 'group', id: '42' }, [{ type: 'text', text: 'a' }, { type: 'image', data: { file: 'base64://A' } }, { type: 'text', text: 'b' }]);
  const mixFrame = fake.state.sent[sent0];
  check('send 信封 content 走同帧保序段数组', mix.ok === true && mixFrame.message.map((s) => s.type).join(',') === 'text,image,text' && mixFrame.message[0].data.text === 'a' && mixFrame.message[2].data.text === 'b');
  const textSend = await fake.outbound.send({ kind: 'private', id: '7' }, 'hi');
  check('send 文本快路径 target_id 字符串', textSend.ok === true && fake.state.sent[sent0 + 1].message_type === 'private' && fake.state.sent[sent0 + 1].target_id === '7' && fake.state.sent[sent0 + 1].text === 'hi');
  const stickerRes = await fake.outbound.send({ kind: 'group', id: '1' }, [{ type: 'text', text: '晚安' }, { type: 'image', data: { file: 'base64://U0' } }], { source: { kind: 'tool', toolName: 'qq_sticker' }, meta: { atomic: false } });
  const stickerFrame = fake.state.sent[fake.state.sent.length - 1];
  check('qq_sticker 图文同条 → 单帧 message [text,image]（caption 不被吃掉、无顶层 text）', stickerRes.ok === true && stickerFrame.message.map((s) => s.type).join(',') === 'text,image' && stickerFrame.message[0].data.text === '晚安' && stickerFrame.message[1].data.file === 'base64://U0' && stickerFrame.text === undefined, json(stickerFrame));

  const gapCfg = { protocol: 'onebot11', reply: { maxChars: 1200, bubbleSplit: false, bubbleGapMinMs: 100, bubbleGapMaxMs: 100 } };
  const splitFake = makeFake({ config: gapCfg });
  const splitRes = await splitFake.outbound.send({ kind: 'group', id: '1' }, '甲[/br/]\n乙');
  check('send 文本里的行末 [/br/] 由 outbox 串行分条并延迟', splitRes.ok === true && splitFake.state.sent.length === 2 && splitFake.state.sent.map((f) => f.text).join('|') === '甲|乙' && json(splitFake.state.sleeps) === json([100]), json(splitFake.state.sleeps));

  const upFake = makeFake({ config: { protocol: 'qq-official', reply: {} }, callAction: async () => ({ ok: true, data: { message_id: 'UP-1' } }) });
  const up = await upFake.outbound.upload({ kind: 'group', id: 'g-openid' }, '/tmp/report.zip', 'report.zip', { timeoutMs: 120000 });
  check('upload 走 action 信封 upload_group_file', up.ok === true && upFake.state.actions.length === 1 && upFake.state.actions[0].action === 'upload_group_file' && upFake.state.actions[0].params.group_id === 'g-openid' && upFake.state.actions[0].params.file === '/tmp/report.zip' && upFake.state.actions[0].params.name === 'report.zip' && upFake.state.actions[0].timeoutMs === 120000, json(upFake.state.actions));

  const qqCfg = { protocol: 'qq-official', reply: { maxChars: 1200, officialMarkdown: true, bubbleGapMinMs: 0, bubbleGapMaxMs: 0 } };
  const streamFake = makeFake({ config: qqCfg });
  const s1 = await streamFake.outbound.stream({ messageType: 'private', targetId: 'u1', msgId: 'm1', text: '你', done: false });
  const f1 = streamFake.state.sent[0];
  check('stream 私聊纯文本 → stream 帧（done 随 payload）', s1.ok === true && f1.type === 'stream' && f1.message_type === 'private' && f1.target_id === 'u1' && f1.msg_id === 'm1' && f1.text === '你' && f1.done === false && typeof f1.echo === 'string', json(f1));
  const s2 = await streamFake.outbound.stream({ messageType: 'private', targetId: 'u1', msgId: 'm1', text: '你好', done: true });
  check('stream done=true 收尾帧', s2.ok === true && streamFake.state.sent[1].done === true);
  const sGroup = await streamFake.outbound.stream({ messageType: 'group', targetId: 'g1', msgId: 'm1', text: 'hi', done: true });
  check('群聊不走 stream（返回不适用且不写帧）', sGroup.ok === false && String(sGroup.error).includes('stream 不适用') && streamFake.state.sent.length === 2);
  const sSplit = await streamFake.outbound.stream({ messageType: 'private', targetId: 'u1', msgId: 'm1', text: '甲[/br/]\n乙', done: true });
  check('含 [/br/] 的文本不走 stream（返回不适用，由调用方改走 sendReply）', sSplit.ok === false && String(sSplit.error).includes('stream 不适用') && streamFake.state.sent.length === 2);
  const onebotFake = makeFake();
  const sOne = await onebotFake.outbound.stream({ messageType: 'private', targetId: 'u1', msgId: 'm1', text: 'hi', done: true });
  check('非官方协议不走 stream', sOne.ok === false && String(sOne.error).includes('stream 不适用') && onebotFake.state.sent.length === 0);
  check('OutboundService.capabilities 按配置返回协议能力', streamFake.outbound.capabilities().protocol === 'qq-official' && onebotFake.outbound.capabilities().protocol === 'onebot11');
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
