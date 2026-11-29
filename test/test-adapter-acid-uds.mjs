#!/usr/bin/env node
/**
 * acid-uds 适配器自测：用本地假 acidHost（UDS + 4 字节长度帧）跑通握手、事件、发送、动作、关闭。
 *
 *   node test/test-adapter-acid-uds.mjs
 *
 * 覆盖（对齐 CONTRACT.md §6）：
 *   1. 握手（hello → hello_ack → status connected + hello 帧）
 *   2. 事件 → message 帧（群/私聊、image_urls、reply_to、sender 角色映射）
 *   3. send → 平台 payload（send_group_msg / send_private_msg、段数组、引用段）
 *   4. action 透传 + 不支持的动作返回 ok:false
 *   5. ping / shutdown
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import process from 'node:process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const ADAPTER = path.join(here, '..', 'lib', 'transport', 'adapters', 'acid-uds.mjs');

let failures = 0;
const results = [];
function check(name, condition, detail = '') {
  const ok = Boolean(condition);
  results.push({ name, ok });
  if (!ok) failures += 1;
  console.log('  [' + (ok ? 'PASS' : 'FAIL') + '] ' + name + (ok || detail === '' ? '' : ' — ' + detail));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = predicate();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
    await sleep(30);
  }
}

// ------------------------------------------------------------------ 假 acidHost

const dir = mkdtempSync(join(tmpdir(), 'acid-uds-'));
// Windows 上 Node 的 UDS 是命名管道语义（\\.\\pipe\\name），不能用普通文件路径；
// Linux 才是文件系统路径。生产的 acidHost 在 Linux，所以两边都要能跑。
const SOCK = process.platform === 'win32'
  ? '\\\\.\\pipe\\acid-uds-test-' + String(Date.now())
  : join(dir, 'core.sock');

const encode = (o) => {
  const body = Buffer.from(JSON.stringify(o), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
};

const serverCalls = [];
let serverConn = null;
let deltas = Buffer.alloc(0);

const server = net.createServer((sock) => {
  serverConn = sock;
  sock.on('data', (chunk) => {
    deltas = Buffer.concat([deltas, chunk]);
    while (deltas.length >= 4) {
      const n = deltas.readUInt32BE(0);
      if (deltas.length < 4 + n) break;
      const body = deltas.subarray(4, 4 + n);
      deltas = deltas.subarray(4 + n);
      let msg;
      try { msg = JSON.parse(body.toString('utf8')); } catch { continue; }
      if (msg.type === 'hello') {
        sock.write(encode({ type: 'hello_ack', uin: 10001, online: true, api_version: '1' }));
        continue;
      }
      if (msg.type === 'call') {
        serverCalls.push(msg);
        if (msg.action === 'send_group_msg' || msg.action === 'send_private_msg') {
          sock.write(encode({ id: msg.id, type: 'result', ok: true, data: { message_id: '9001', sequence: 9001 } }));
        } else if (msg.action === 'get_login_info') {
          sock.write(encode({ id: msg.id, type: 'result', ok: true, data: { user_id: 10001, nickname: '' } }));
        } else {
          sock.write(encode({ id: msg.id, type: 'result', ok: false, error: { code: 'unsupported', message: 'no such action' } }));
        }
      }
    }
  });
  sock.on('error', () => {});
});

await new Promise((resolve) => server.listen(SOCK, resolve));
console.log('mock acidHost listening: ' + SOCK);

// ------------------------------------------------------------------ 起适配器

const child = spawn(process.execPath, [ADAPTER, '--sock', SOCK, '--reconnect-ms', '200'], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env },
});

const frames = [];
let outBuf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  outBuf += chunk;
  let idx;
  while ((idx = outBuf.indexOf('\n')) >= 0) {
    const line = outBuf.slice(0, idx).trim();
    outBuf = outBuf.slice(idx + 1);
    if (line === '') continue;
    try { frames.push(JSON.parse(line)); } catch { /* 非帧输出忽略 */ }
  }
});
let stderrText = '';
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => { stderrText += chunk; });

const sendToAdapter = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
const findFrame = (pred, from = 0) => frames.slice(from).find(pred);

// ------------------------------------------------------------------ 1. 握手

await waitFor(() => findFrame((f) => f.type === 'status' && f.connected === true), 4000, 'status connected');
check('握手后报 status connected', true);
const hello = findFrame((f) => f.type === 'hello');
check('发了 hello 帧且协议名正确', hello && hello.adapter === 'acid-uds', JSON.stringify(hello));
check('hello 帧带 selfId', hello && hello.selfId === 10001, JSON.stringify(hello && hello.selfId));

// ------------------------------------------------------------------ 2. 事件 → message 帧

const groupEvent = {
  type: 'event', event: 'message', time: 1796000000, self_id: 10001,
  data: {
    message_type: 'group', message_id: '55501', group_id: 488136808, user_id: 319543886,
    self_id: 10001, time: 1796000000, sequence: 555,
    sender: { user_id: 319543886, nickname: '主人', card: '群名片', permission: 'Owner' },
    message: [
      { type: 'text', data: { text: '看这个' } },
      { type: 'image', data: { url: 'https://example.com/a.png' } },
      { type: 'reply', data: { sequence: 444 } },
    ],
    text: '看这个', raw_message: '看这个[图片]',
  },
};
const before = frames.length;
serverConn.write(encode(groupEvent));
await waitFor(() => findFrame((f) => f.type === 'message', before), 4000, 'group message frame');

const gm = findFrame((f) => f.type === 'message', before);
check('群消息 message_type=group', gm && gm.message_type === 'group', JSON.stringify(gm && gm.message_type));
check('群消息 group_id 正确', gm && gm.group_id === 488136808, String(gm && gm.group_id));
check('群消息 user_id 正确', gm && gm.user_id === 319543886, String(gm && gm.user_id));
check('群消息 text 正确', gm && gm.text === '看这个', JSON.stringify(gm && gm.text));
check('images 计数 = 1', gm && gm.images === 1, String(gm && gm.images));
check('image_urls 提取到 http 地址', gm && Array.isArray(gm.image_urls) && gm.image_urls[0] === 'https://example.com/a.png', JSON.stringify(gm && gm.image_urls));
check('reply_to 提取到 444', gm && gm.reply_to === 444, String(gm && gm.reply_to));
check('sender.role 由 Owner 映射为 owner', gm && gm.sender && gm.sender.role === 'owner', JSON.stringify(gm && gm.sender));
check('sender.card 保留', gm && gm.sender && gm.sender.card === '群名片', JSON.stringify(gm && gm.sender));

// 私聊：group_id 必须 null
const beforeP = frames.length;
serverConn.write(encode({
  type: 'event', event: 'message', time: 1796000001, self_id: 10001,
  data: {
    message_type: 'private', message_id: '55502', group_id: null, user_id: 319543886,
    self_id: 10001, time: 1796000001, sequence: 556, sender: { user_id: 319543886, nickname: '主人' },
    message: [{ type: 'text', data: { text: '私聊' } }], text: '私聊',
  },
}));
await waitFor(() => findFrame((f) => f.type === 'message', beforeP), 4000, 'private message frame');
const pm = findFrame((f) => f.type === 'message', beforeP);
check('私聊 message_type=private', pm && pm.message_type === 'private');
check('私聊 group_id 必须是 null', pm && pm.group_id === null, JSON.stringify(pm && pm.group_id));

// notice 帧
const beforeN = frames.length;
serverConn.write(encode({ type: 'event', event: 'notice', time: 1796000002, self_id: 10001, data: { sub_type: 'group_recall', group_id: 488136808, user_id: 1, operator_id: 1, sequence: 10 } }));
await waitFor(() => findFrame((f) => f.type === 'notice', beforeN), 4000, 'notice frame');
check('notice 转成契约 notice 帧', Boolean(findFrame((f) => f.type === 'notice', beforeN)));

// ------------------------------------------------------------------ 3. send → 平台 payload

const beforeSend = serverCalls.length;
sendToAdapter({ type: 'send', message_type: 'group', target_id: '488136808', text: '你好', echo: 'e1' });
await waitFor(() => serverCalls.length > beforeSend, 4000, 'send_group_msg call');
const callGroup = serverCalls[serverCalls.length - 1];
check('send 群消息 → action=send_group_msg', callGroup && callGroup.action === 'send_group_msg', JSON.stringify(callGroup && callGroup.action));
check('send 群消息 → group_id 数字', callGroup && callGroup.params && callGroup.params.group_id === 488136808, JSON.stringify(callGroup && callGroup.params && callGroup.params.group_id));
check('send 文本 → text 段', callGroup && Array.isArray(callGroup.params.message) && callGroup.params.message[0].type === 'text' && callGroup.params.message[0].data.text === '你好', JSON.stringify(callGroup && callGroup.params.message));

await waitFor(() => findFrame((f) => f.type === 'send_result' && f.echo === 'e1'), 4000, 'send_result e1');
const sr = findFrame((f) => f.type === 'send_result' && f.echo === 'e1');
check('send 有 send_result 且 ok', sr && sr.ok === true, JSON.stringify(sr));
check('send_result 带 message_id', sr && sr.message_id === '9001', JSON.stringify(sr && sr.message_id));

// 带引用 + 图片段
const beforeSend2 = serverCalls.length;
sendToAdapter({ type: 'send', message_type: 'private', target_id: '319543886', message: [{ type: 'image', data: { file: 'base64://AAAA' } }], reply_to: 777, echo: 'e2' });
await waitFor(() => serverCalls.length > beforeSend2, 4000, 'send_private_msg call');
const callPriv = serverCalls[serverCalls.length - 1];
check('send 私聊 → action=send_private_msg', callPriv && callPriv.action === 'send_private_msg', JSON.stringify(callPriv && callPriv.action));
check('send 私聊 → user_id 数字', callPriv && callPriv.params.user_id === 319543886, String(callPriv && callPriv.params.user_id));
check('reply_to 变成首个 reply 段', callPriv && callPriv.params.message[0].type === 'reply' && callPriv.params.message[0].data.sequence === 777, JSON.stringify(callPriv && callPriv.params.message[0]));
check('图片段透传', callPriv && callPriv.params.message[1].type === 'image', JSON.stringify(callPriv && callPriv.params.message[1]));

// ------------------------------------------------------------------ 4. action 透传与失败

const beforeAct = frames.length;
sendToAdapter({ type: 'action', action: 'get_login_info', params: {}, echo: 'a1' });
await waitFor(() => findFrame((f) => f.type === 'action_result' && f.echo === 'a1', beforeAct), 4000, 'action_result a1');
const ar = findFrame((f) => f.type === 'action_result' && f.echo === 'a1', beforeAct);
check('action 透传并回 ok', ar && ar.ok === true, JSON.stringify(ar));
check('action_result 带 data.user_id', ar && ar.data && ar.data.user_id === 10001, JSON.stringify(ar && ar.data));

const beforeBad = frames.length;
sendToAdapter({ type: 'action', action: 'set_group_special_title', params: {}, echo: 'a2' });
await waitFor(() => findFrame((f) => f.type === 'action_result' && f.echo === 'a2', beforeBad), 4000, 'action_result a2');
const bad = findFrame((f) => f.type === 'action_result' && f.echo === 'a2', beforeBad);
check('不支持的动作回 ok=false', bad && bad.ok === false, JSON.stringify(bad));
check('不支持的动作 error 含"不支持"', bad && typeof bad.error === 'string' && bad.error.includes('不支持'), JSON.stringify(bad && bad.error));

// ------------------------------------------------------------------ 5. ping / shutdown

const beforePing = frames.length;
sendToAdapter({ type: 'ping' });
await waitFor(() => findFrame((f) => f.type === 'pong', beforePing), 3000, 'pong');
check('ping → pong', Boolean(findFrame((f) => f.type === 'pong', beforePing)));

const exitCode = await new Promise((resolve) => {
  child.once('exit', (code) => resolve(code));
  sendToAdapter({ type: 'shutdown' });
  setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 4000);
});
check('shutdown 后退出码 0', exitCode === 0, String(exitCode));

server.close();
try { rmSync(dir, { recursive: true, force: true }); } catch {}

const passed = results.filter((r) => r.ok).length;
// run-all 认这几种自报格式：N 通过 / M 失败、N / M 项通过、N / M checks passed
console.log('\nacid-uds adapter: ' + passed + ' / ' + results.length + ' checks passed');
if (failures > 0) {
  console.log('stderr:', stderrText.slice(0, 500));
  process.exit(1);
}
process.exit(0);
