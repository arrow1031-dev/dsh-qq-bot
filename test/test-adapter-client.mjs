#!/usr/bin/env node
/**
 * AdapterClient 单测（P2-2）：node test/test-adapter-client.mjs
 *
 * 守的是 lib/gateway/adapter-client.js：
 *   - sendFrame / sendFrameAsync / call 对底层 write/writeAsync/call 的封装与默认超时；
 *   - 语义化动作名映射（getMessage / getLoginInfo / getGroupMessageHistory / uploadPrivateFile / deleteMessage ...），
 *     线协议动作名与方法名一一对应；
 *   - onFrame 订阅 / dispatchFrame 分发 / 取消订阅 / 单订阅者抛错隔离；
 *   - resolveAdapterClient 对旧裸函数注入的兼容包装；messaging-stack 用同一 client 分发入站帧。
 */
import { createAdapterClient, resolveAdapterClient, ADAPTER_ACTIONS } from '../lib/gateway/adapter-client.js';
import { createMessagingStack } from '../lib/gateway/messaging-stack.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const json = (v) => JSON.stringify(v);

console.log('1. ADAPTER_ACTIONS：语义名 → 线协议动作名（唯一映射）');
{
  check('核心动作名映射完整且值正确',
    ADAPTER_ACTIONS.getMessage === 'get_msg'
      && ADAPTER_ACTIONS.getLoginInfo === 'get_login_info'
      && ADAPTER_ACTIONS.getGroupMessageHistory === 'get_group_msg_history'
      && ADAPTER_ACTIONS.getFriendMessageHistory === 'get_friend_msg_history'
      && ADAPTER_ACTIONS.getGroupMemberInfo === 'get_group_member_info'
      && ADAPTER_ACTIONS.sendPrivateMessage === 'send_private_msg'
      && ADAPTER_ACTIONS.sendGroupMessage === 'send_group_msg'
      && ADAPTER_ACTIONS.deleteMessage === 'delete_msg'
      && ADAPTER_ACTIONS.uploadPrivateFile === 'upload_private_file'
      && ADAPTER_ACTIONS.uploadGroupFile === 'upload_group_file',
    json(ADAPTER_ACTIONS));
  check('映射表冻结（不可被运行期改写）', Object.isFrozen(ADAPTER_ACTIONS) === true);
}

console.log('\n2. sendFrame / sendFrameAsync / call 封装');
{
  const writes = [];
  const writeResults = { next: true };
  const calls = [];
  const client = createAdapterClient({
    write: (frame) => { writes.push(frame); return writeResults.next; },
    writeAsync: async (frame, timeoutMs) => { writes.push({ async: true, frame, timeoutMs }); return writeResults.next; },
    call: async (action, params, timeoutMs) => { calls.push({ action, params, timeoutMs }); return { ok: true, data: {} }; },
  });
  check('sendFrame 透传帧并返回 true', client.sendFrame({ type: 'send', text: 'hi' }) === true && json(writes[0]) === json({ type: 'send', text: 'hi' }));
  writeResults.next = false;
  check('sendFrame 底层返回 false 时原样返回 false', client.sendFrame({ type: 'send' }) === false);
  const throwing = createAdapterClient({ write: () => { throw new Error('boom'); } });
  check('sendFrame 底层抛错时返回 false 而不抛', throwing.sendFrame({}) === false);
  writeResults.next = true;
  const asyncOk = await client.sendFrameAsync({ type: 'send', message: [1] });
  check('sendFrameAsync 默认超时 8000ms 并透传给底层', asyncOk === true && writes[writes.length - 1].async === true && writes[writes.length - 1].timeoutMs === 8000, json(writes[writes.length - 1]));
  const asyncOk2 = await client.sendFrameAsync({ type: 'send' }, 15000);
  check('sendFrameAsync 可指定超时', asyncOk2 === true && writes[writes.length - 1].timeoutMs === 15000);
  writeResults.next = false;
  check('sendFrameAsync 底层 false 返回 false', (await client.sendFrameAsync({})) === false);
  const throwingAsync = createAdapterClient({ writeAsync: async () => { throw new Error('boom'); } });
  check('sendFrameAsync 底层拒绝时 resolve false', (await throwingAsync.sendFrameAsync({})) === false);
  writeResults.next = true;
  const raw = await client.call('custom_action', { a: 1 }, 3000);
  check('call 泛用动作原样透传 action/params/timeoutMs', raw.ok === true && calls[calls.length - 1].action === 'custom_action' && calls[calls.length - 1].params.a === 1 && calls[calls.length - 1].timeoutMs === 3000, json(calls[calls.length - 1]));
  const noChannel = createAdapterClient({});
  check('未配置 call 通道时 call 返回可读错误', (await noChannel.call('x', {})).ok === false && /callAdapterAction/.test((await noChannel.call('x', {})).error));
  check('未配置 write 通道时 sendFrame 返回 false，sendFrameAsync resolve false',
    noChannel.sendFrame({}) === false && (await noChannel.sendFrameAsync({})) === false);
  check('旧别名 write/writeAsync 指向同一封装',
    client.write({ type: 'send', via: 'alias' }) === true && writes[writes.length - 1].via === 'alias'
      && (await client.writeAsync({ type: 'send' }, 1234)) === true && writes[writes.length - 1].timeoutMs === 1234);
  const viaAsyncOption = await client.sendFrame({ type: 'send', via: 'async-option' }, { async: true, timeoutMs: 4321 });
  check('sendFrame(frame, { async:true, timeoutMs }) 走异步写帧并透传超时',
    viaAsyncOption === true && writes[writes.length - 1].async === true && writes[writes.length - 1].timeoutMs === 4321
      && writes[writes.length - 1].frame.via === 'async-option', json(writes[writes.length - 1]));
}

console.log('\n3. 语义化方法：线协议动作名与默认超时');
{
  const calls = [];
  const client = createAdapterClient({
    call: async (action, params, timeoutMs) => { calls.push({ action, params, timeoutMs }); return { ok: true, data: {} }; },
  });
  const last = () => calls[calls.length - 1];
  await client.getMessage({ message_id: 1 });
  check('getMessage → get_msg，默认 8000ms', last().action === 'get_msg' && last().timeoutMs === 8000 && last().params.message_id === 1);
  await client.getLoginInfo();
  check('getLoginInfo → get_login_info，默认 {} 与 8000ms', last().action === 'get_login_info' && json(last().params) === '{}' && last().timeoutMs === 8000);
  await client.getGroupMessageHistory({ group_id: 1, count: 5 });
  check('getGroupMessageHistory → get_group_msg_history，默认 8000ms', last().action === 'get_group_msg_history' && last().timeoutMs === 8000);
  await client.getGroupHistory({ group_id: 6, count: 3 });
  check('getGroupHistory 别名 → get_group_msg_history，默认 8000ms', last().action === 'get_group_msg_history' && last().timeoutMs === 8000 && last().params.group_id === 6);
  await client.getFriendMessageHistory({ user_id: 2, message_seq: 9 });
  check('getFriendMessageHistory → get_friend_msg_history，默认 8000ms', last().action === 'get_friend_msg_history' && last().timeoutMs === 8000);
  await client.getMessageHistory('group', { group_id: 3 });
  const groupHistory = last();
  await client.getMessageHistory('private', { user_id: 4 });
  const privateHistory = last();
  check('getMessageHistory 按 kind 分流到群/私聊动作',
    groupHistory.action === 'get_group_msg_history' && privateHistory.action === 'get_friend_msg_history');
  await client.getGroupMemberInfo({ group_id: 1, user_id: 2 });
  check('getGroupMemberInfo → get_group_member_info（不显式传超时，沿用底层默认）',
    last().action === 'get_group_member_info' && last().timeoutMs === undefined);
  await client.sendPrivateMessage({ user_id: 1, message: 'x' });
  check('sendPrivateMessage → send_private_msg，默认 8000ms', last().action === 'send_private_msg' && last().timeoutMs === 8000);
  await client.sendGroupMessage({ group_id: 1, message: 'x' });
  check('sendGroupMessage → send_group_msg，默认 8000ms', last().action === 'send_group_msg' && last().timeoutMs === 8000);
  await client.deleteMessage({ message_id: 7 });
  check('deleteMessage → delete_msg，默认 8000ms', last().action === 'delete_msg' && last().timeoutMs === 8000);
  await client.uploadPrivateFile({ user_id: 1, file: '/x', name: 'x.txt' });
  check('uploadPrivateFile → upload_private_file，默认 120000ms', last().action === 'upload_private_file' && last().timeoutMs === 120000);
  await client.uploadGroupFile({ group_id: 1, file: '/x', name: 'x.txt' });
  check('uploadGroupFile → upload_group_file，默认 120000ms', last().action === 'upload_group_file' && last().timeoutMs === 120000);
  await client.uploadFile('group', { group_id: 1, file: '/x', name: 'x.txt' });
  const uploadGroup = last();
  await client.uploadFile('private', { user_id: 1, file: '/x', name: 'x.txt' });
  const uploadPrivate = last();
  check('uploadFile 按 kind 分流到群/私聊上传动作',
    uploadGroup.action === 'upload_group_file' && uploadPrivate.action === 'upload_private_file'
      && uploadGroup.timeoutMs === 120000 && uploadPrivate.timeoutMs === 120000);
  const explicit = createAdapterClient({ call: async (action, params, timeoutMs) => ({ ok: true, action, timeoutMs }) });
  const res = await explicit.getMessage({ message_id: 2 }, 500);
  check('语义方法可覆盖超时（显式 timeoutMs 透传）', res.timeoutMs === 500 && res.action === 'get_msg');
}

console.log('\n4. onFrame / dispatchFrame');
{
  const client = createAdapterClient({});
  const seen = [];
  const off1 = client.onFrame((frame) => seen.push('h1:' + frame.type));
  client.onFrame((frame) => seen.push('h2:' + frame.type));
  check('onFrame 订阅后 handlerCount 递增', client.handlerCount() === 2);
  const delivered = client.dispatchFrame({ type: 'message' });
  check('dispatchFrame 按注册顺序分发给所有订阅者', delivered === 2 && json(seen) === json(['h1:message', 'h2:message']), json(seen));
  off1();
  check('取消订阅后不再收到帧', client.handlerCount() === 1 && client.dispatchFrame({ type: 'send_result' }) === 1
    && json(seen) === json(['h1:message', 'h2:message', 'h2:send_result']), json(seen));
  const boom = createAdapterClient({});
  const after = [];
  boom.onFrame(() => { throw new Error('handler boom'); });
  boom.onFrame((frame) => after.push(frame.type));
  check('单个订阅者抛错不影响后续订阅者', boom.dispatchFrame({ type: 'notice' }) === 2 && json(after) === json(['notice']));
  const offBad = boom.onFrame(null);
  check('onFrame 非函数返回空操作且不增加计数', typeof offBad === 'function' && offBad() === undefined && boom.handlerCount() === 2);
}

console.log('\n5. resolveAdapterClient：优先注入的 client，旧裸函数自动包装');
{
  const provided = createAdapterClient({ call: async () => ({ ok: true, source: 'provided' }) });
  check('已注入 adapter 时原样返回同一对象', resolveAdapterClient({ adapter: provided }) === provided);
  const calls = [];
  const legacy = resolveAdapterClient({
    callAdapterAction: async (action, params, timeoutMs) => { calls.push({ action, params, timeoutMs }); return { ok: true }; },
    writeToAdapter: () => true,
    writeToAdapterAsync: async () => true,
  });
  const r = await legacy.getMessage({ message_id: 5 }, 8000);
  check('旧 callAdapterAction 包装后：语义方法仍发线协议动作名',
    r.ok === true && calls[0].action === 'get_msg' && calls[0].timeoutMs === 8000);
  check('旧 writeToAdapter 包装后 sendFrame 可用', legacy.sendFrame({ type: 'send' }) === true);
  check('旧 writeToAdapterAsync 包装后 sendFrameAsync 可用', (await legacy.sendFrameAsync({ type: 'send' }, 9000)) === true);
  const empty = resolveAdapterClient({});
  check('空 deps 也能构造（调用返回可读错误，不抛）', (await empty.getMessage({})).ok === false);
}

console.log('\n6. messaging-stack：入站帧经 AdapterClient 分发（onFrame 生效）');
{
  const stack = createMessagingStack({
    TAG: '[t]',
    runtime: { getConfig: () => ({ protocol: 'onebot11', mode: 'forward', onebot: {} }), config: () => ({ protocol: 'onebot11' }), log: () => {}, error: () => {}, logger: { tag: '[t]', raw: () => {}, child: () => ({}) } },
    ctx: { timeout() { return () => {}; }, on() { return () => {}; }, effect() { return () => {}; } },
    state: { stats: {} },
    subprocess: { spawn() {}, resolveExecutable: async () => 'node' },
    describeError: (e) => String(e),
    nodePath: 'node',
    getAdapterPath: () => '/fake/adapter.mjs',
    storage: { root: () => '/tmp/qqadapter-test' },
  });
  const seen = [];
  stack.setFrameHandler((frame) => seen.push('handler:' + frame.type));
  const extra = [];
  const off = stack.adapter.onFrame((frame) => extra.push('sub:' + frame.type));
  const delivered = stack.adapter.dispatchFrame({ type: 'message' });
  check('messaging-stack 暴露 adapter（AdapterClient）并接到同一帧入口',
    stack.adapter !== undefined && typeof stack.adapter.dispatchFrame === 'function' && stack.adapterClient === stack.adapter);
  check('dispatchFrame 同时送达 setFrameHandler 与 onFrame 订阅者',
    delivered === 2 && json(seen) === json(['handler:message']) && json(extra) === json(['sub:message']), json({ seen, extra }));
  off();
  stack.adapter.dispatchFrame({ type: 'notice' });
  check('取消订阅后仅 setFrameHandler 继续收到帧', json(seen) === json(['handler:message', 'handler:notice']) && extra.length === 1);
  check('messaging-stack 仍保留旧导出（writeToAdapter/callAdapterAction/outbox/outbound）',
    typeof stack.writeToAdapter === 'function' && typeof stack.callAdapterAction === 'function'
      && typeof stack.outbox.deliver === 'function' && typeof stack.outbound.sendReply === 'function');
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
