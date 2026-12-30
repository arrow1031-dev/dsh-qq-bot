#!/usr/bin/env node
/**
 * 配置热更新接线自测：`node test/test-hot-reload.mjs`
 *
 * 覆盖 gateway/hot-reload.js 的 attachHotReload（P1-5 从 plugin.js 抽出后一直没有独立单测）：
 *   - 监听 'loader/volatile-update'，刷新配置、复核闸门、重排主动发言与废弃字段清理；
 *   - 只有「连接方式」key 变化才重启适配器（先等旧适配器退出再 spawn，250ms 延迟，restarts 归零）；
 *   - 出错只记日志不抛；监听注册失败降级。
 */
import { attachHotReload } from '../lib/gateway/hot-reload.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

function makeHarness(options = {}) {
  const cfg = { transport: options.initialTransport || 'A' };
  const logs = [];
  const errors = [];
  const calls = { refresh: 0, gate: 0, proactive: 0, stale: [], stop: 0, spawn: 0 };
  const handlers = [];
  const timeouts = [];
  const runtime = {
    config: () => cfg,
    refresh: () => { calls.refresh += 1; if (options.refreshThrows === true) throw new Error('refresh boom'); },
    log: (line) => logs.push(String(line)),
    error: (line) => errors.push(String(line)),
  };
  const host = {
    on: (event, handler) => { handlers.push({ event, handler }); if (options.onThrows === true) throw new Error('on boom'); },
    timeout: (fn, ms) => {
      timeouts.push({ fn, ms });
      if (options.timeoutThrows === true) throw new Error('timeout boom');
      return () => {};
    },
  };
  const state = { restarts: 5 };
  let releaseStop = () => {};
  const deps = {
    runtime,
    host,
    state,
    stopAdapter: () => { calls.stop += 1; return new Promise((resolve) => { releaseStop = resolve; }); },
    spawnAdapter: () => { calls.spawn += 1; },
    scheduleProactive: () => { calls.proactive += 1; },
    scheduleStaleCleanup: (ms) => { calls.stale.push(ms); },
    enforceGateEdit: () => { calls.gate += 1; return Promise.resolve(); },
    transportKey: (c) => String(c.transport),
  };
  const attach = attachHotReload(deps);
  return { attach, cfg, logs, errors, calls, handlers, timeouts, state, releaseStop: () => releaseStop() };
}

console.log('1. 注册监听与初始 transport 快照');
{
  const h = makeHarness();
  check('监听 loader/volatile-update 一次', h.handlers.length === 1 && h.handlers[0].event === 'loader/volatile-update' && typeof h.handlers[0].handler === 'function');
  check('返回 onVolatileUpdate 与 lastTransport', typeof h.attach.onVolatileUpdate === 'function' && h.attach.lastTransport() === 'A');
  check('attach 阶段不触发重启/刷新', h.calls.refresh === 0 && h.calls.stop === 0 && h.calls.spawn === 0);
}

console.log('\n2. 连接方式没变：刷新配置/复核闸门/重排，但不重启适配器');
{
  const h = makeHarness();
  h.handlers[0].handler([['onebot', 'accessToken']]);
  await Promise.resolve();
  check('refresh / enforceGateEdit / scheduleProactive / scheduleStaleCleanup(300) 都被调用',
    h.calls.refresh === 1 && h.calls.gate === 1 && h.calls.proactive === 1 && h.calls.stale.length === 1 && h.calls.stale[0] === 300,
    JSON.stringify(h.calls));
  check('transport 未变：不 stopAdapter / 不 spawn / 不打重启日志',
    h.calls.stop === 0 && h.calls.spawn === 0 && h.timeouts.length === 0 && h.logs.length === 0, JSON.stringify(h.logs));
  check('lastTransport 不变', h.attach.lastTransport() === 'A');
}

console.log('\n3. 连接方式变化：先等旧适配器退出，再 250ms 后 spawn');
{
  const h = makeHarness({ initialTransport: 'A' });
  h.cfg.transport = 'B';
  h.handlers[0].handler([['onebot', 'wsUrl']]);
  check('同步阶段已调用 stopAdapter、尚未 spawn', h.calls.stop === 1 && h.calls.spawn === 0);
  check('日志记「连接配置已更新，重启适配器」', h.logs.some((l) => l.includes('连接配置已更新，重启适配器')), JSON.stringify(h.logs));
  check('lastTransport 立刻更新为 B', h.attach.lastTransport() === 'B');
  // 旧适配器还没退出前，不能起新的
  await Promise.resolve();
  check('旧适配器未退出前不 spawn、不排 timeout', h.calls.spawn === 0 && h.timeouts.length === 0);
  h.releaseStop();
  await Promise.resolve();
  await Promise.resolve();
  check('stopAdapter resolve 后 restarts 归零并排 250ms timeout', h.state.restarts === 0 && h.timeouts.length === 1 && h.timeouts[0].ms === 250, JSON.stringify({ state: h.state, timeouts: h.timeouts.length }));
  check('timeout 回调触发 spawnAdapter', (() => { h.timeouts[0].fn(); return h.calls.spawn === 1; })(), 'spawn=' + h.calls.spawn);
  // 同 key 再触发不重启
  h.handlers[0].handler([]);
  await Promise.resolve();
  check('同 transport 再触发不重复重启', h.calls.stop === 1 && h.calls.spawn === 1 && h.timeouts.length === 1);
}

console.log('\n4. 降级与错误隔离');
{
  const h = makeHarness({ refreshThrows: true });
  let threw = false;
  try { h.handlers[0].handler([]); } catch { threw = true; }
  check('runtime.refresh 抛错：onVolatileUpdate 不向外抛', threw === false);
  check('错误记进 runtime.error 且含原因', h.errors.some((l) => l.includes('应用设置变更失败') && l.includes('refresh boom')), JSON.stringify(h.errors));
  check('refresh 抛错后不再执行后续排程', h.calls.proactive === 0 && h.calls.stale.length === 0 && h.calls.stop === 0);

  const h2 = makeHarness({ onThrows: true });
  check('host.on 抛错：降级为日志、仍返回可用接口',
    h2.logs.some((l) => l.includes('未能监听配置热更新') && l.includes('on boom')) && typeof h2.attach.onVolatileUpdate === 'function',
    JSON.stringify(h2.logs));
  h2.cfg.transport = 'C';
  h2.attach.onVolatileUpdate();
  check('监听注册失败后手动调用 onVolatileUpdate 仍正常刷新并重启',
    h2.calls.refresh === 1 && h2.calls.stop === 1, JSON.stringify(h2.calls));

  const h3 = makeHarness({ initialTransport: 'A', timeoutThrows: true });
  h3.cfg.transport = 'B';
  h3.attach.onVolatileUpdate();
  h3.releaseStop();
  await Promise.resolve();
  await Promise.resolve();
  check('host.timeout 抛错被吞掉（不产生未处理拒绝），restarts 已归零',
    h3.state.restarts === 0 && h3.calls.spawn === 0 && h3.errors.length === 0, JSON.stringify({ errors: h3.errors }));
}

console.log('\n' + pass + '/' + (pass + fail) + ' 项通过');
if (fail > 0) { console.log('热更新接线自测失败'); process.exit(1); }
console.log('热更新接线自测通过');
process.exit(0);
