/**
 * 消息基础设施装配：适配器监管 + outbox + OutboundService + 行内媒体登记表。
 * 从 gateway/plugin.js 抽出（只搬不改）；帧处理回调由 composition root 在模块就绪后注入。
 */
import { createAdapterSupervision } from './adapter-supervision.js';
import { createOutbox } from '../message/outbound/outbox.js';
import { createOutboundService } from './outbound.js';
import { createReplyMediaRegistry } from './reply-media.js';
import { createAdapterClient } from './adapter-client.js';
import { createStorage } from '../shared/storage.js';

/**
 * @param {{ TAG: string, runtime: any, ctx: any, state: any, subprocess: any, describeError: (e: any) => string, nodePath?: string, getAdapterPath: () => string, storage?: any, qqMsgRootSync?: () => string }} deps
 */
export function createMessagingStack(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const { TAG, runtime, ctx, state, subprocess, describeError, nodePath, getAdapterPath } = d;
  const storage = (d.storage !== null && d.storage !== undefined && typeof d.storage.root === 'function')
    ? d.storage
    : createStorage({ rootSync: (typeof d.qqMsgRootSync === 'function') ? d.qqMsgRootSync : undefined });
  const getConfig = runtime.getConfig;
  const log = runtime.log;
  /** @type {any} */
  let outbox = null;
  /** @type {any} */
  let frameHandler = null;
  /** @type {any} */
  let adapter = null;
  const adapterSupervision = createAdapterSupervision({
    TAG,
    getConfig,
    getState: () => state,
    ctx,
    describeError,
    log,
    logError: runtime.error,
    nodePath,
    getAdapterPath,
    // 必须 bind：DSH 的 subprocess.spawn 是服务对象上的方法，内部要读 this（选容器模式）。
    // 裸传裸函数会让 this 变成 undefined，表现为适配器永远起不来、每 30 秒重试一次。
    spawn: subprocess.spawn.bind(subprocess),
    qqMsgRoot: () => storage.root(),
    // 入站帧统一先进 AdapterClient 分发（订阅者由 onFrame 注册）；没有订阅者时不影响原有帧处理。
    onFrame: (frame) => { if (adapter !== null) adapter.dispatchFrame(frame); },
    onAdapterExit: (label) => { if (outbox !== null) outbox.adapterDown(label); },
  });
  const { writeToAdapter, writeToAdapterAsync, callAdapterAction, spawnAdapter, stopAdapter } = adapterSupervision;
  adapter = createAdapterClient({ write: writeToAdapter, writeAsync: writeToAdapterAsync, call: callAdapterAction });
  adapter.onFrame((frame) => {
    if (frameHandler === null) return;
    // 与拆分前 adapter-supervision 的 onFrame 回调保持同一失败口径：帧处理抛错计入 errors 并记一行日志。
    try { frameHandler(frame); }
    catch (error) {
      if (state !== null && state !== undefined && state.stats !== undefined && state.stats !== null) state.stats.errors += 1;
      runtime.error('帧处理失败：' + describeError(error));
    }
  });
  outbox = createOutbox({
    getConfig,
    getState: () => state,
    writeToAdapter,
    writeToAdapterAsync,
    callAdapterAction,
    adapter,
    log,
    now: () => Date.now(),
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => { clearTimeout(handle); },
    },
  });
  const outbound = createOutboundService({ getConfig, outbox });
  // 行内媒体占位符登记表（P1-4）：工具登记本回合的图片/表情包并拿占位符 token。
  const replyMedia = createReplyMediaRegistry();
  return {
    adapterSupervision,
    adapter,
    adapterClient: adapter,
    storage,
    outbox,
    outbound,
    replyMedia,
    writeToAdapter,
    writeToAdapterAsync,
    callAdapterAction,
    spawnAdapter,
    stopAdapter,
    setFrameHandler(fn) { frameHandler = fn; },
  };
}
