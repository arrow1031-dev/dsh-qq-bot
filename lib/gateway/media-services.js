/**
 * 识图 / 表情包图库 / 模型选择 / 流式桥的装配（从 gateway/plugin.js 抽出，只搬不改）。
 * modelPicker 先建：stickerApi 的第三级回退要读会话模型（原实现是惰性闭包反过来依赖，这里按依赖顺序解开）。
 */
import { createVision } from './vision.js';
import { createStickerLibrary } from '../tools/sticker.js';
import { createModelPicker } from './model-pick.js';
import { createStreamBridge } from '../message/stream.js';
import { createStorage } from '../shared/storage.js';

/**
 * @param {{ TAG: string, runtime: any, host: any, ctx: any, describeError: (e: any) => string, outbound: any, storage?: any, qqMsgRootSync?: () => string }} deps
 */
export function createMediaServices(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const { TAG, runtime, host, ctx, describeError, outbound } = d;
  const storage = (d.storage !== null && d.storage !== undefined && typeof d.storage.root === 'function')
    ? d.storage
    : createStorage({ rootSync: (typeof d.qqMsgRootSync === 'function') ? d.qqMsgRootSync : undefined });
  const getConfig = runtime.getConfig;
  const log = runtime.log;
  const modelPicker = createModelPicker({
    getService: (id) => host.get(id),
    prefsFile: storage.file('model-prefs.json'),
    getPrefix: () => runtime.config().admin.prefix,
    log,
  });
  // 识图：实现搬到 gateway/vision.js（P3 2.4 第三阶段，只搬不改）。
  const vision = createVision({ TAG, getConfig, ctx, describeError, log, logError: runtime.error, storage });
  // 表情包图库：目录默认 QQ_msg/sticker，索引写目录根部的 index.json；每次现取 CONFIG（热更新即时生效）。
  const stickerApi = createStickerLibrary({
    getConfig,
    getRoot: () => storage.root(),
    ctx,
    describeError,
    // 第三级回退：表情包与 vision 都没填模型时跟随会话模型（DSH 的 agentDefaultModel）。
    getDefaultModel: () => {
      try { return modelPicker.modelRouter.currentSelection(); } catch (error) { return null; }
    },
    log,
  });
  // 流式桥：只有官方 v2 私聊会用；send 交给统一出站（outbound.stream 按能力表判断）。
  const streamBridge = createStreamBridge({
    send: async (payload) => outbound.stream(payload),
    log,
  });
  return {
    modelPicker,
    modelRouter: modelPicker.modelRouter,
    handleModelCommand: modelPicker.handleModelCommand,
    vision,
    describeImages: vision.describeImages,
    downloadImage: vision.downloadImage,
    askVision: vision.askVision,
    describeHistoryImages: vision.describeHistoryImages,
    stickerApi,
    streamBridge,
  };
}
