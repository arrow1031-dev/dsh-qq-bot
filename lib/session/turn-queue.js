import { createLogger } from '../shared/logger.js';
/**
 * 会话回合队列（TurnQueue）：同会话串行链 + pendingTurns 记账 + generation 作废 + 到达顺序锁。
 *
 * 从 plugin.js（acquireOrder / orderChains）、turn-runtime.js（entry.queue / pendingTurns）与
 * auth-flow.js（授权续跑直接挂 entry.queue）里拆出的唯一写入口（P1-3）：
 *   - 用户回合、授权续跑、主动/通知回合都走 enqueue，统一记 pendingTurns；
 *   - 会话池 LRU 用 pendingOf / isBusy 判断能否淘汰，忙会话不再被误淘汰；
 *   - entry.queue 始终落成一个已决 promise，单个回合失败绝不堵死后续队列。
 */

/** 顺序锁的兜底持有上限：调用方漏 release（异常路径）时也不能让这个会话永久哑掉。 */
export const ORDER_HOLD_TIMEOUT_MS = 120000;

/**
 * 创建回合队列服务。纯内存、无 IO；timers 用 setTimeout（unref）保证不拖住进程退出。
 *
 * @param {{ log?: (line: string) => void, orderTimeoutMs?: number }} [deps]
 */
export function createTurnQueue(deps) {
  const options = (deps !== null && typeof deps === 'object') ? deps : {};
  const rawTimeout = Number(options.orderTimeoutMs);
  const orderTimeoutMs = (Number.isFinite(rawTimeout) && rawTimeout > 0) ? Math.floor(rawTimeout) : ORDER_HOLD_TIMEOUT_MS;
  const defaultLogger = createLogger();
  const log = (typeof options.log === 'function') ? options.log : (line) => defaultLogger.error(line);

  // 同会话处理顺序锁：到达时同步占位，处理完（消息已挂上会话队列）再释放。
  // 不这样做的话，getEntry / 查群成员鉴权这些 await 谁先完成谁先入队，连发两条会反着执行。
  const orderChains = new Map();

  /**
   * 占住某个会话键的到达顺序：同键后到者等前一个 release（或超时兜底放行）；
   * 返回幂等的 release 函数。调用方需 `await acquireOrder(key)` 才真正串行等待。
   * @param {string} key
   * @returns {Promise<() => void>}
   */
  async function acquireOrder(key) {
    const prev = orderChains.get(key);
    /** @type {(value?: any) => void} */
    let resolveGate = () => {};
    let released = false;
    const mine = new Promise((resolve) => { resolveGate = resolve; });
    const chained = (prev === undefined ? Promise.resolve() : prev).then(() => mine);
    orderChains.set(key, chained);
    // 真正等前一个持有者释放（其自身有超时兜底，不会永久卡住后到者）。
    if (prev !== undefined) {
      try { await prev; } catch { /* 前一个链异常也照常放行后到者 */ }
    }
    // release 幂等 + 超时兜底：显式出口有好几处，但从这里到 acceptMessage 拿到锁之间还有
    // 未包的 await（resolveAuthority 会往适配器发动作），任何一处抛出都会漏掉释放，之后该会话
    // 的每条消息都卡在 prev 上永不入队（表现是「一个人突然不说话了」）。
    const timer = setTimeout(() => {
      log('顺序锁超过 ' + String(orderTimeoutMs) + 'ms 未释放，强制放行（' + String(key) + '）');
      release();
    }, orderTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    function release() {
      if (released === true) return;
      released = true;
      clearTimeout(timer);
      resolveGate();
      if (orderChains.get(key) === chained) orderChains.delete(key);
    }
    return release;
  }

  /** 当前排在该会话条目上的回合数（排队中 + 正在跑）。 */
  function pendingOf(entry) {
    if (entry === null || entry === undefined || typeof entry !== 'object') return 0;
    const n = Number(entry.pendingTurns);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
  }

  /** 会话是否还有未完成的回合（LRU 淘汰保护、队列入队判断都用它）。 */
  function isBusy(entry) {
    return pendingOf(entry) > 0;
  }

  /** 队列入队后是否会超过上限（与 acceptMessage 的 queueMax 判据同口径）。 */
  function canEnqueue(entry, max) {
    const limit = Number(max);
    if (!Number.isFinite(limit)) return true;
    return pendingOf(entry) + 1 <= limit;
  }

  /** 当前 generation（interrupt 会前进它，用于作废排队中/残留的回合）。 */
  function generationOf(entry) {
    if (entry === null || entry === undefined || typeof entry !== 'object') return 0;
    return Number(entry.generation || 0);
  }

  /** interrupt 语义：前进 generation，让已排队/残留的回合在检查点早退。 */
  function advanceGeneration(entry) {
    if (entry === null || entry === undefined || typeof entry !== 'object') return 0;
    const next = generationOf(entry) + 1;
    entry.generation = next;
    return next;
  }

  /** 该回合的 generation 是否仍是当前的（不一致 = 已被 interrupt 作废）。 */
  function isCurrentGeneration(entry, generation) {
    return generationOf(entry) === generation;
  }

  /**
   * 把任务挂到会话条目的串行队列上（唯一队列写入点）。
   *
   * - count !== false：入队即 pendingTurns+1，任务成功/失败/抛错后都减回去（LRU 才看得见忙会话）；
   * - 返回的 promise 跟随任务结果（调用方可以 await 或忽略）；entry.queue 永远落成已决 promise；
   * - onError：任务失败时先回调再继续抛（调用方仍可 await 捕获）。
   *
   * @param {any} entry 会话条目
   * @param {() => any} task 任务（同步或异步；返回 promise 时按其结果结算）
   * @param {{ count?: boolean, onError?: (error: any) => void }} [options]
   * @returns {Promise<any>}
   */
  function enqueue(entry, task, options) {
    if (entry === null || entry === undefined || typeof entry !== 'object') {
      throw new TypeError('enqueue requires a session entry');
    }
    if (typeof task !== 'function') throw new TypeError('enqueue requires a task function');
    const opts = (options !== null && typeof options === 'object') ? options : {};
    const count = opts.count !== false;
    const onError = (typeof opts.onError === 'function') ? opts.onError : null;
    if (count === true) entry.pendingTurns = pendingOf(entry) + 1;
    const base = (entry.queue !== null && typeof entry.queue === 'object' && typeof entry.queue.then === 'function')
      ? entry.queue
      : Promise.resolve();
    const work = () => Promise.resolve().then(task);
    const settle = (value, error) => {
      if (error === undefined) {
        if (count === true) entry.pendingTurns = Math.max(0, pendingOf(entry) - 1);
        return value;
      }
      if (count === true) entry.pendingTurns = Math.max(0, pendingOf(entry) - 1);
      if (onError !== null) {
        try { onError(error); } catch { /* 回调自己的错不能盖住原错 */ }
      }
      throw error;
    };
    const settled = base.then(work).then(
      (value) => settle(value, undefined),
      (error) => settle(undefined, error),
    );
    // entry.queue 永远落成已决 promise：单回合失败不堵死后续，也不产生未处理拒绝。
    entry.queue = settled.then(() => undefined, () => undefined);
    return settled;
  }

  /** 只读诊断快照（测试/排障用）。 */
  function snapshot() {
    return { orderLocks: orderChains.size };
  }

  return {
    acquireOrder,
    enqueue,
    pendingOf,
    isBusy,
    canEnqueue,
    generationOf,
    advanceGeneration,
    isCurrentGeneration,
    snapshot,
  };
}
