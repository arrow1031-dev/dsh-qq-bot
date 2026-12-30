#!/usr/bin/env node
/**
 * TurnQueue 单测（P1-3）：同会话串行、pendingTurns 记账、generation 作废、
 * queueMax 判据与到达顺序锁（含超时兜底）。纯内存，不起适配器、不联网。
 *
 *   node test/test-turn-queue.mjs
 */
import { createTurnQueue } from '../lib/session/turn-queue.js';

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

console.log('1. enqueue：同会话按序串行 + pendingTurns 记账');
{
  const queue = createTurnQueue({ log: () => {} });
  const entry = { queue: Promise.resolve(), pendingTurns: 0, generation: 0 };
  const order = [];
  const gate = deferred();
  const first = queue.enqueue(entry, async () => {
    order.push('a-start');
    await gate.promise;
    order.push('a-end');
    return 'A';
  });
  const second = queue.enqueue(entry, async () => {
    order.push('b');
    return 'B';
  });
  check('入队即记 pendingTurns（两轮都算上）', entry.pendingTurns === 2, String(entry.pendingTurns));
  check('isBusy 看得见排队中的会话', queue.isBusy(entry) === true && queue.pendingOf(entry) === 2);
  await sleep(5);
  check('前一回合未结束，后一回合不启动', order.join(',') === 'a-start', order.join(','));
  gate.resolve();
  const [ra, rb] = await Promise.all([first, second]);
  check('结果按各自任务返回', ra === 'A' && rb === 'B', JSON.stringify([ra, rb]));
  check('执行顺序严格串行', order.join(',') === 'a-start,a-end,b', order.join(','));
  check('全部结束后 pendingTurns 归零', entry.pendingTurns === 0 && queue.isBusy(entry) === false, String(entry.pendingTurns));
  check('entry.queue 落成已决 promise（await 不抛错）', entry.queue instanceof Promise);
}

console.log('\n2. enqueue：任务抛错不堵队列，onError 收到原错，pendingTurns 照样减回来');
{
  const queue = createTurnQueue({ log: () => {} });
  const entry = { queue: Promise.resolve(), pendingTurns: 0 };
  const seen = [];
  const failed = queue.enqueue(entry, async () => { throw new Error('turn boom'); }, {
    onError: (error) => seen.push(String(error.message)),
  });
  let rejected = '';
  try { await failed; } catch (error) { rejected = String(error.message); }
  check('返回的 promise 跟随任务失败（错误原样抛出）', rejected === 'turn boom', rejected);
  check('onError 收到同一个错误', seen.length === 1 && seen[0] === 'turn boom', JSON.stringify(seen));
  check('失败后 pendingTurns 归零', entry.pendingTurns === 0, String(entry.pendingTurns));
  let queueResolved = false;
  await entry.queue.then(() => { queueResolved = true; });
  check('失败后 entry.queue 仍为已决 promise（不堵死后续）', queueResolved === true);
  const later = await queue.enqueue(entry, async () => 'next');
  check('失败之后下一轮照常执行', later === 'next');
  check('后续轮次结束后 pendingTurns 归零', entry.pendingTurns === 0);
}

console.log('\n3. enqueue：count:false 不记 pendingTurns；非法入参抛 TypeError');
{
  const queue = createTurnQueue({ log: () => {} });
  const entry = { queue: Promise.resolve(), pendingTurns: 0 };
  const gate = deferred();
  queue.enqueue(entry, () => gate.promise, { count: false });
  check('count:false 不增加 pendingTurns', entry.pendingTurns === 0 && queue.isBusy(entry) === false, String(entry.pendingTurns));
  gate.resolve();
  await entry.queue;
  let threwEntry = false;
  let threwTask = false;
  try { queue.enqueue(null, () => {}); } catch (error) { threwEntry = error instanceof TypeError; }
  try { queue.enqueue(entry, null); } catch (error) { threwTask = error instanceof TypeError; }
  check('空 entry / 非函数 task 抛 TypeError', threwEntry === true && threwTask === true);
  check('pendingOf / isBusy / generationOf 对空值安全', queue.pendingOf(null) === 0 && queue.isBusy(undefined) === false && queue.generationOf(null) === 0);
}

console.log('\n4. queueMax 判据（canEnqueue 与 acceptMessage 同口径）');
{
  const queue = createTurnQueue({ log: () => {} });
  const entry = { queue: Promise.resolve(), pendingTurns: 0 };
  check('空队列：上限 1 还能进 1 个', queue.canEnqueue(entry, 1) === true);
  const gate = deferred();
  queue.enqueue(entry, () => gate.promise);
  check('占满上限后 canEnqueue=false', queue.canEnqueue(entry, 1) === false && entry.pendingTurns === 1);
  check('上限 2 时同一时刻仍可再进 1 个', queue.canEnqueue(entry, 2) === true);
  check('非法上限（NaN）按不限处理', queue.canEnqueue(entry, NaN) === true);
  gate.resolve();
  await entry.queue;
  check('释放后恢复可入队', queue.canEnqueue(entry, 1) === true && queue.pendingOf(entry) === 0);
}

console.log('\n5. generation：interrupt 推进后旧回合作废');
{
  const queue = createTurnQueue({ log: () => {} });
  const entry = { queue: Promise.resolve(), generation: 0 };
  const g0 = queue.generationOf(entry);
  check('初始 generation=0', g0 === 0);
  const g1 = queue.advanceGeneration(entry);
  check('advanceGeneration +1 并写回 entry', g1 === 1 && entry.generation === 1);
  check('旧 generation 被作废、新 generation 有效', queue.isCurrentGeneration(entry, g0) === false && queue.isCurrentGeneration(entry, g1) === true);
  const g2 = queue.advanceGeneration(entry);
  check('连续 interrupt 继续推进', g2 === 2 && entry.generation === 2);
  check('缺失 generation 的条目按 0 起算', queue.generationOf({}) === 0 && queue.advanceGeneration({}) === 1);
}

console.log('\n6. acquireOrder：同键串行、异键独立、release 幂等');
{
  const queue = createTurnQueue({ log: () => {} });
  const events = [];
  const rel1 = await queue.acquireOrder('group-A');
  const second = (async () => {
    const rel2 = await queue.acquireOrder('group-A');
    events.push('second-acquired');
    rel2();
  })();
  const other = (async () => {
    const relOther = await queue.acquireOrder('group-B');
    events.push('other-acquired');
    relOther();
  })();
  await other;
  check('不同键互不阻塞', events.includes('other-acquired') && !events.includes('second-acquired'), events.join(','));
  await sleep(5);
  check('同键后到者等待前一个 release', events.includes('other-acquired') && !events.includes('second-acquired'), events.join(','));
  rel1();
  await second;
  check('前一个 release 后后到者拿到顺序锁', events.includes('second-acquired'), events.join(','));
  rel1();
  check('release 幂等（重复调用不抛错）', true);
  check('全部释放后无残留顺序锁', queue.snapshot().orderLocks === 0, JSON.stringify(queue.snapshot()));
}

console.log('\n7. acquireOrder：调用方漏 release 时超时兜底强制放行');
{
  const logs = [];
  const queue = createTurnQueue({ log: (line) => logs.push(line), orderTimeoutMs: 25 });
  const rel1 = await queue.acquireOrder('group-slow');
  let acquiredSecond = false;
  const second = (async () => {
    const rel2 = await queue.acquireOrder('group-slow');
    acquiredSecond = true;
    rel2();
  })();
  await sleep(8);
  check('未超时前后到者仍在等', acquiredSecond === false);
  await sleep(50);
  await second;
  check('超时兜底后后到者被强制放行', acquiredSecond === true);
  check('超时走了可读日志', logs.some((line) => line.includes('顺序锁超过') && line.includes('强制放行')), logs.join(' | '));
  rel1();
  rel1();
  check('被兜底释放后原调用方再 release 也不抛错', true);
}

console.log('\n8. pendingTurns 在异步任务抛错时也保持成对（LRU 保护不漏账）');
{
  const queue = createTurnQueue({ log: () => {} });
  const entry = { queue: Promise.resolve(), pendingTurns: 0 };
  const first = queue.enqueue(entry, async () => { await sleep(2); throw new Error('async boom'); }, { onError: () => {} });
  const second = queue.enqueue(entry, async () => 'ok');
  await first.catch(() => {});
  const value = await second;
  check('异步失败后下一轮仍执行、pendingTurns 归零', value === 'ok' && entry.pendingTurns === 0, String(entry.pendingTurns));
}

console.log('\n' + pass + '/' + (pass + fail) + ' 项通过');
if (fail > 0) { console.log('TurnQueue 自测失败'); process.exit(1); }
console.log('TurnQueue 自测通过');
process.exit(0);
