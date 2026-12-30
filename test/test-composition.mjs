#!/usr/bin/env node
/**
 * 组合根基础装配自测：`node test/test-composition.mjs`
 *
 * 覆盖 gateway/composition.js（R6 从 plugin.js apply 抽出的基础装配，只搬不改）：
 *   - createPluginBootstrap：state 初始形状、uid 生成、transportKey 只认连接字段、
 *     currentAdapterPath、stickerGate、scheduleStaleCleanup 调度语义；
 *   - resolveNodePath：配置优先 / 空值解析 / 解析失败退回当前进程并记日志。
 */
import process from 'node:process';
import { createPluginBootstrap, resolveNodePath } from '../lib/gateway/composition.js';
import { resolveAdapterPath } from '../lib/transport/index.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const json = (v) => JSON.stringify(v);

function baseCfg(over = {}) {
  return {
    protocol: 'onebot11', mode: 'forward', adapterPath: '',
    onebot: { wsUrl: 'ws://127.0.0.1:3001', listen: '', httpUrl: '', accessToken: 'tok' },
    protocols: { onebot12: {}, satori: {}, milky: {}, qqOfficial: {} },
    sticker: { chance: 1 },
    ...over,
  };
}

function makeHost() {
  const timeouts = [];
  return {
    timeouts,
    timeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
  };
}

console.log('1. createPluginBootstrap：state / uid / 配置派生');
{
  let cfg = baseCfg();
  const runtime = { config: () => cfg, getConfig: () => cfg };
  const host = makeHost();
  const logs = [];
  const errors = [];
  const b = createPluginBootstrap({
    runtime, host,
    log: (line) => logs.push(String(line)),
    logError: (line) => errors.push(String(line)),
    cleanup: async () => [],
  });
  check('返回六项装配件', json(Object.keys(b).sort()) === json(['currentAdapterPath', 'scheduleStaleCleanup', 'state', 'stickerGate', 'transportKey', 'uid']), json(Object.keys(b).sort()));
  check('state 基础字段', b.state.connected === false && b.state.restarts === 0 && b.state.stopping === false && b.state.adapterPid === null && b.state.actionSeq === 0 && b.state.convos instanceof Map && b.state.pending instanceof Map);
  const statKeys = ['inbound', 'accepted', 'skipped', 'duplicates', 'replies', 'chunks', 'errors', 'admin', 'actions', 'notices', 'guestBlocked', 'flowBlocked'];
  check('stats 12 个计数全 0', statKeys.every((k) => b.state.stats[k] === 0), json(b.state.stats));
  check('proactive / flow 初始形状', b.state.proactive.timer === null && b.state.proactive.groups instanceof Map && b.state.flow.promptIds instanceof Map && b.state.flow.recoveryUsed instanceof Set);
  check('dsh 兼容自检写入 state 并打一行启动日志', b.state.dsh !== undefined && b.state.dsh !== null && logs.some((l) => l.includes('DSH')), json(logs));
  const a = b.uid('qqmsg');
  const c = b.uid('qqmsg');
  check('uid 带前缀且两次不重复', a.startsWith('qqmsg-') && c.startsWith('qqmsg-') && a !== c, a + ' / ' + c);

  const key1 = b.transportKey(cfg);
  check('transportKey 对同一配置稳定', key1 === b.transportKey(baseCfg()));
  check('transportKey 对连接字段敏感（wsUrl / accessToken / protocol）',
    key1 !== b.transportKey(baseCfg({ onebot: { ...cfg.onebot, wsUrl: 'ws://other:3001' } }))
      && key1 !== b.transportKey(baseCfg({ onebot: { ...cfg.onebot, accessToken: 'tok2' } }))
      && key1 !== b.transportKey(baseCfg({ protocol: 'satori' })));
  check('transportKey 对非连接配置不敏感（reply.maxChars / admin 等）',
    key1 === b.transportKey(baseCfg({ reply: { maxChars: 999 }, admin: { allowConsole: true } })));
  check('currentAdapterPath：配置为空时按 protocol 解析', b.currentAdapterPath() === resolveAdapterPath('onebot11'), b.currentAdapterPath());
  cfg = baseCfg({ protocol: 'satori', adapterPath: '/opt/custom-adapter.mjs' });
  check('currentAdapterPath：配置了 adapterPath 时优先且随配置热更新', b.currentAdapterPath() === '/opt/custom-adapter.mjs');
  check('stickerGate 读取 runtime.config().sticker（可调用 conf/decide）', typeof b.stickerGate.conf === 'function' && b.stickerGate.conf().chance === 1);
}

console.log('\n2. scheduleStaleCleanup：挂起去重 / 触发 cleanup / 失败记日志');
{
  const host = makeHost();
  let cleaned = 0;
  let rejectCleanup = false;
  const errors = [];
  const b = createPluginBootstrap({
    runtime: { config: () => baseCfg() }, host, log: () => {}, logError: (line) => errors.push(String(line)),
    cleanup: async () => { cleaned += 1; if (rejectCleanup === true) throw new Error('cleanup boom'); return []; },
  });
  b.scheduleStaleCleanup(1200);
  b.scheduleStaleCleanup(300);
  check('清理挂起期间重复调度不叠加（只排一个 timeout，取首次延迟）', host.timeouts.length === 1 && host.timeouts[0].ms === 1200, json(host.timeouts.map((t) => t.ms)));
  host.timeouts[0].fn();
  await Promise.resolve();
  await Promise.resolve();
  check('timeout 到点调用 cleanup 一次', cleaned === 1);
  b.scheduleStaleCleanup(300);
  check('上一轮跑完后可再次调度', host.timeouts.length === 2 && host.timeouts[1].ms === 300);
  rejectCleanup = true;
  host.timeouts[1].fn();
  await Promise.resolve();
  await Promise.resolve();
  check('cleanup 失败只记 logError（不抛 unhandled）', errors.some((l) => l.includes('清理废弃配置失败') && l.includes('cleanup boom')), json(errors));
}

console.log('\n3. resolveNodePath：配置优先 / 解析 / 失败退回');
{
  const logs = [];
  const runtimeWith = (nodePath) => ({ config: () => ({ nodePath }) });
  let resolvedCalls = 0;
  const subprocess = { resolveExecutable: async (name) => { resolvedCalls += 1; return '/resolved/' + name; } };
  check('配置了 nodePath 直接返回（不调 subprocess）',
    (await resolveNodePath({ runtime: runtimeWith('/custom/node'), subprocess, log: () => {} })) === '/custom/node' && resolvedCalls === 0);
  check('留空时向宿主解析 node', (await resolveNodePath({ runtime: runtimeWith(''), subprocess, log: () => {} })) === '/resolved/node' && resolvedCalls === 1);
  const failing = { resolveExecutable: async () => { throw new Error('not found'); } };
  const out = await resolveNodePath({ runtime: runtimeWith(''), subprocess: failing, log: (line) => logs.push(String(line)) });
  check('解析失败退回当前进程 node 并记日志', out === process.execPath && logs.some((l) => l.includes('未能解析 node')), out);
  check('缺省 log 时静默（不抛）', (await resolveNodePath({ runtime: runtimeWith('/x'), subprocess })) === '/x');
}

console.log('\n' + pass + '/' + (pass + fail) + ' 项通过');
if (fail > 0) { console.log('组合根装配自测失败'); process.exit(1); }
console.log('组合根装配自测通过');
process.exit(0);
