/**
 * 消息基础设施装配：适配器监管 + outbox + OutboundService + 行内媒体登记表。
 * 从 gateway/plugin.js 抽出（只搬不改）；帧处理回调由 composition root 在模块就绪后注入。
 */
import { createAdapterSupervision } from './adapter-supervision.js';
import { createOutbox } from '../message/outbound/outbox.js';
import { createOutboundService } from './outbound.js';
import { createReplyMediaRegistry } from './reply-media.js';

/**
 * @param {{ TAG: string, runtime: any, ctx: any, state: any, subprocess: any, describeError: (e: any) => string, nodePath?: string, getAdapterPath: () => string, qqMsgRootSync: () => string }} deps
 */
export function createMessagingStack(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const { TAG, runtime, ctx, state, subprocess, describeError, nodePath, getAdapterPath, qqMsgRootSync } = d;
  const getConfig = runtime.getConfig;
  const log = runtime.log;
  /** @type {any} */
  let outbox = null;
  /** @type {any} */
  let frameHandler = null;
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
    qqMsgRoot: qqMsgRootSync,
    onFrame: (frame) => { if (frameHandler !== null) frameHandler(frame); },
    onAdapterExit: (label) => { if (outbox !== null) outbox.adapterDown(label); },
  });
  const { writeToAdapter, writeToAdapterAsync, callAdapterAction, spawnAdapter, stopAdapter } = adapterSupervision;
  outbox = createOutbox({
    getConfig,
    getState: () => state,
    writeToAdapter,
    writeToAdapterAsync,
    callAdapterAction,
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
