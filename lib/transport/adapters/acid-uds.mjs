#!/usr/bin/env node
/**
 * acid-uds 协议适配器（零 npm 依赖）——直接连 acidHost 的 Unix socket。
 *
 * 为什么单独做一个：acidHost 在 UDS 上本身就说 OneBot 语义（action 名、event 名、
 * data 结构都是 OneBot 风格），再套一层 onebot11 适配器 + 独立 WS 进程只是多一次
 * 序列化和多一个故障点。这里直接吃 UDS 帧，省掉那一跳。
 *
 * 帧格式（与 acidHost.mjs 的 sendF 一致）：4 字节大端长度 + UTF-8 JSON
 *   出  { type:'hello' }                      → 入 { type:'hello_ack', uin, online, api_version }
 *   出  { type:'call', id, action, params }   → 入 { id, type:'result', ok, data?, error? }
 *   入  { type:'event', event:'message'|'notice', time, self_id, data }
 *
 * 与插件之间的 stdio 契约见 lib/transport/bridge/CONTRACT.md。
 */
import process from 'node:process';
import net from 'node:net';
import { createEmitter, createSendQueue, installStdin, installCrashHandlers } from '../bridge/stdio.mjs';

// ------------------------------------------------------------------ 参数

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = 'true';
    else { out[key] = next; i += 1; }
  }
  return out;
}

const argv = parseArgs(process.argv.slice(2));
const SOCK = argv.sock ?? process.env.ACID_CORE_SOCK ?? '/root/lagrange/run/core.sock';
const RECONNECT_MS = Number(argv['reconnect-ms'] ?? 5000);
const CALL_TIMEOUT_MS = Number(argv['call-timeout-ms'] ?? 12000);
const SEND_GAP_MS = Number(argv['send-gap-ms'] ?? 350);

// ------------------------------------------------------------------ 输出

const { emit, log, fail } = createEmitter();
let shuttingDown = false;
let selfId = null;
let connected = false;
let lastReason = '';
let nextCallId = 1;
const pending = new Map(); // id -> { resolve, reject, timer }

function setStatus(reason) {
  if (connected) lastReason = '';
  else if (reason !== undefined) lastReason = reason;
  emit({
    type: 'status',
    connected,
    links: connected ? 1 : 0,
    reason: lastReason || null,
    mode: 'uds',
    selfId: selfId ?? null,
    platform: 'qq',
  });
}

// ------------------------------------------------------------------ 帧编解码

function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}

// ------------------------------------------------------------------ 连接与重连

let sock = null;
let buf = Buffer.alloc(0);
let helloTimer = null;
let reconnectTimer = null;

function connect() {
  if (shuttingDown) return;
  sock = net.connect(SOCK);
  buf = Buffer.alloc(0);

  sock.on('connect', () => {
    log('已连上 ' + SOCK);
    send({ type: 'hello' });
    // 等 hello_ack；超时就断开重来，避免连上一个不说话的 socket 干等
    helloTimer = setTimeout(() => {
      if (!connected) {
        log('hello_ack 超时，重连', 'warn');
        try { sock.destroy(); } catch { /* ignore */ }
      }
    }, 5000);
  });

  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const n = buf.readUInt32BE(0);
      if (buf.length < 4 + n) break;
      const body = buf.subarray(4, 4 + n);
      buf = buf.subarray(4 + n);
      let msg;
      try { msg = JSON.parse(body.toString('utf8')); } catch { continue; }
      onFrame(msg);
    }
  });

  sock.on('error', (error) => {
    lastReason = String(error && error.message ? error.message : error);
    if (!connected) log('连接出错：' + lastReason, 'warn');
  });

  sock.on('close', () => {
    const wasUp = connected;
    connected = false;
    if (helloTimer !== null) { clearTimeout(helloTimer); helloTimer = null; }
    for (const [, job] of pending) { clearTimeout(job.timer); job.reject(new Error('链接已断开')); }
    pending.clear();
    setStatus('closed');
    if (wasUp) log('链接断开，' + RECONNECT_MS + 'ms 后重连', 'warn');
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, RECONNECT_MS);
  if (reconnectTimer.unref) reconnectTimer.unref();
}

function send(obj) {
  if (sock === null || sock.destroyed) return false;
  try { sock.write(encodeFrame(obj)); return true; } catch { return false; }
}

// ------------------------------------------------------------------ 调用

function call(action, params) {
  return new Promise((resolve) => {
    if (!connected) { resolve({ ok: false, error: '尚未连上协议端' }); return; }
    const id = nextCallId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: '动作超时：' + action });
    }, CALL_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    pending.set(id, {
      timer,
      resolve: (result) => { clearTimeout(timer); resolve(result); },
      reject: (error) => { clearTimeout(timer); resolve({ ok: false, error: String(error.message ?? error) }); },
    });
    if (!send({ type: 'call', id, action, params: params ?? {} })) {
      clearTimeout(timer);
      pending.delete(id);
      resolve({ ok: false, error: '写入协议端失败' });
    }
  });
}

/** 把 acidHost 的 result 形状化成适配器内部用的 { ok, data, error, retcode }。 */
function normalizeResult(res, extra) {
  const ok = res && res.ok === true;
  return {
    ok,
    data: res && res.data !== undefined ? res.data : null,
    error: ok ? null : String((res && res.error && (res.error.message || res.error.code)) || (extra ?? '协议端返回失败')),
    retcode: res && typeof res.retcode === 'number' ? res.retcode : (ok ? 0 : -1),
  };
}

// ------------------------------------------------------------------ 入帧处理

function onFrame(msg) {
  if (msg === null || typeof msg !== 'object') return;

  if (msg.type === 'hello_ack') {
    if (helloTimer !== null) { clearTimeout(helloTimer); helloTimer = null; }
    connected = true;
    selfId = Number(msg.uin) || null;
    log('协议端就绪 uin=' + String(selfId) + ' api_version=' + String(msg.api_version ?? '?'));
    emit({ type: 'hello', adapter: 'acid-uds', mode: 'uds', pid: process.pid, sock: SOCK, selfId });
    setStatus();
    return;
  }

  if (msg.type === 'result') {
    const job = pending.get(msg.id);
    if (job === undefined) return;
    pending.delete(msg.id);
    job.resolve(msg);
    return;
  }

  if (msg.type !== 'event') return;
  const data = msg.data ?? {};

  if (msg.event === 'message') { emitMessage(data, msg); return; }
  if (msg.event === 'notice') {
    emit({
      type: 'notice',
      notice_type: String(data.sub_type ?? data.notice_type ?? 'unknown'),
      sub_type: data.sub_type ?? null,
      user_id: data.user_id ?? null,
      group_id: data.group_id ?? null,
      operator_id: data.operator_id ?? null,
      message_id: data.message_id ?? data.sequence ?? null,
      raw: data,
    });
    return;
  }
  if (msg.event === 'request') {
    emit({ type: 'request', request_type: String(data.request_type ?? 'unknown'), flag: data.flag ?? null, raw: data });
  }
  // 其他 event 静默忽略：契约只消费已知的几类。
}

function countImages(segments) {
  if (!Array.isArray(segments)) return 0;
  let n = 0;
  for (const seg of segments) if (seg && seg.type === 'image') n += 1;
  return n;
}

function imageUrlsOf(segments) {
  if (!Array.isArray(segments)) return [];
  const urls = [];
  for (const seg of segments) {
    if (!seg || seg.type !== 'image') continue;
    const d = seg.data ?? {};
    const url = d.url ?? d.file ?? '';
    if (typeof url === 'string' && /^https?:/i.test(url)) urls.push(url);
  }
  return urls;
}

function replyToOf(segments) {
  if (!Array.isArray(segments)) return null;
  for (const seg of segments) {
    if (!seg || seg.type !== 'reply') continue;
    const d = seg.data ?? {};
    const id = d.id ?? d.sequence ?? null;
    return id === null ? null : id;
  }
  return null;
}

function senderOf(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const roleRaw = String(raw.role ?? raw.permission ?? '').toLowerCase();
  let role = 'member';
  if (roleRaw.includes('owner')) role = 'owner';
  else if (roleRaw.includes('admin')) role = 'admin';
  return {
    user_id: raw.user_id ?? null,
    nickname: raw.nickname ?? (raw.card ?? ''),
    card: raw.card ?? null,
    role,
  };
}

function emitMessage(data, envelope) {
  const type = data.message_type === 'group' ? 'group' : 'private';
  const segments = Array.isArray(data.message) ? data.message : null;
  const text = typeof data.text === 'string' && data.text !== '' ? data.text : '';
  emit({
    type: 'message',
    message_type: type,
    sub_type: null,
    message_id: data.message_id ?? data.sequence ?? null,
    // 契约要求私聊的 group_id 必须是 null（不能用 0 兜底）
    group_id: type === 'group' ? (data.group_id ?? null) : null,
    user_id: data.user_id ?? null,
    self_id: data.self_id ?? envelope.self_id ?? selfId,
    time: Number(data.time ?? envelope.time ?? Math.floor(Date.now() / 1000)),
    text,
    images: countImages(segments),
    image_urls: imageUrlsOf(segments),
    reply_to: replyToOf(segments),
    raw_message: data.raw_message ?? null,
    sender: senderOf(data.sender),
    message: segments,
  });
}

// ------------------------------------------------------------------ 入站命令（插件 → 适配器）

/** 契约的 message 段数组 → acidHost 的段数组（结构基本一致，做一次防御性拷贝）。 */
function toAcidSegments(frame) {
  if (Array.isArray(frame.message) && frame.message.length > 0) {
    return frame.message.map((seg) => ({ type: String(seg && seg.type ? seg.type : 'text'), data: (seg && seg.data) || {} }));
  }
  const text = typeof frame.text === 'string' ? frame.text : '';
  return text === '' ? [] : [{ type: 'text', data: { text } }];
}

const queue = createSendQueue({
  gapMs: SEND_GAP_MS,
  emit,
  send: async (action, params) => {
    const res = await call(action, params);
    const norm = normalizeResult(res);
    const messageId = norm.ok && norm.data && (norm.data.message_id ?? norm.data.sequence) !== undefined
      ? norm.data.message_id ?? norm.data.sequence
      : null;
    return { ok: norm.ok, messageId, error: norm.error, retcode: norm.retcode, data: norm.data };
  },
});

function handleSend(frame) {
  const type = frame.message_type === 'group' ? 'group' : 'private';
  const segments = toAcidSegments(frame);
  let action;
  const params = { message: segments };
  if (type === 'group') {
    action = 'send_group_msg';
    params.group_id = Number(frame.target_id);
  } else {
    action = 'send_private_msg';
    params.user_id = Number(frame.target_id);
  }
  // acidHost 没有 reply 参数位：引用靠段数组里的 reply 段
  if (frame.reply_to !== undefined && frame.reply_to !== null && frame.reply_to !== '') {
    segments.unshift({ type: 'reply', data: { sequence: frame.reply_to } });
  }
  queue.enqueue({ action, params, echo: frame.echo ?? null });
}

function handleCommand(frame) {
  if (frame.type === 'send') { handleSend(frame); return; }
  if (frame.type === 'action') {
    const action = String(frame.action ?? '');
    if (action === '') { emit({ type: 'error', text: 'action 缺少 action 名' }); return; }
    call(action, frame.params ?? {}).then((res) => {
      const norm = normalizeResult(res);
      emit({
        type: 'action_result',
        action,
        echo: frame.echo ?? null,
        ok: norm.ok,
        data: norm.data,
        error: norm.ok ? null : '本协议不支持或调用失败：' + norm.error,
        retcode: norm.retcode,
      });
    });
    return;
  }
  if (frame.type === 'stream') {
    emit({ type: 'send_result', ok: false, echo: frame.echo ?? null, message_id: null, error: '本协议不支持流式私聊' });
    return;
  }
}

function onShutdown() {
  shuttingDown = true;
  if (helloTimer !== null) clearTimeout(helloTimer);
  if (reconnectTimer !== null) clearTimeout(reconnectTimer);
  try { if (sock !== null) sock.destroy(); } catch { /* ignore */ }
  process.exit(0);
}

installStdin({
  onCommand: handleCommand,
  onShutdown,
  onError: (text) => emit({ type: 'error', text }),
  onPing: () => emit({ type: 'pong', at: Date.now() }),
});

installCrashHandlers({
  onShutdown,
  onError: (text) => { fail(String(text)); },
});

connect();
setStatus('connecting');
