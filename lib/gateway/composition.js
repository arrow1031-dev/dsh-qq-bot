/**
 * 组合根基础装配（P1-5 / REPORT.md §9 R6）：把 plugin.js apply 里与生命周期编排无关的
 * 「基础状态与配置派生」抽成一个装配函数（只搬不改），让 apply 保持在 ≤300 行、只读装配顺序。
 *
 * 负责：
 *   - 插件内存状态 state（连接/统计/会话表/去重缓存/主动发言/流程授权）；
 *   - uid 生成器、transportKey（只关心影响连接方式的配置项：变了才重启适配器）、
 *     currentAdapterPath（配置热更新后重新解析适配器路径）；
 *   - stickerGate（表情包闸门：概率 + 每群每小时上限 + 同图去重，状态只在内存里）；
 *   - scheduleStaleCleanup（废弃配置字段清理调度，cleanup 回调由 plugin.js 注入）。
 */
import process from 'node:process';
import { createMsgIdCache } from '../message/msgid-cache.js';
import { compatibilityInfo, describeCompatibility } from '../shared/compat.js';
import { resolveAdapterPath } from '../transport/index.js';
import { createStickerGate } from '../tools/sticker-gate.js';
import { createStaleCleanupScheduler } from './host-services.js';

/**
 * @param {{
 *   runtime: any,
 *   host: any,
 *   log: (line: string) => void,
 *   logError: (line: string) => void,
 *   cleanup: () => Promise<any>
 * }} deps
 * @returns {{ state: any, uid: (prefix: string) => string, transportKey: (cfg: any) => string, currentAdapterPath: () => string, stickerGate: any, scheduleStaleCleanup: (ms: number) => any }}
 */
export function createPluginBootstrap(deps) {
  const d = (deps !== null && deps !== undefined && typeof deps === 'object') ? deps : {};
  const { runtime, host, logError, cleanup } = d;
  const log = typeof d.log === 'function' ? d.log : () => {};

  // 表情包闸门：状态只在内存里——这是观感节流，不是账本。
  const stickerGate = createStickerGate({
    getConfig: () => (runtime.config().sticker === undefined || runtime.config().sticker === null ? {} : runtime.config().sticker),
    log,
  });

  // 废弃字段清理调度：启动 1200ms 后跑一次，之后每次保存设置 300ms 后再跑一次（装配见 host-services.js）。
  const scheduleStaleCleanup = createStaleCleanupScheduler({
    host,
    cleanup: typeof cleanup === 'function' ? cleanup : () => [],
    logError,
  });

  // 只关心影响「连接方式」的那几项：变了才重启适配器。
  const transportKey = (cfg) => JSON.stringify([
    cfg.protocol, cfg.mode,
    cfg.onebot.wsUrl, cfg.onebot.listen, cfg.onebot.httpUrl, cfg.onebot.accessToken,
    cfg.protocols.onebot12, cfg.protocols.satori, cfg.protocols.milky, cfg.protocols.qqOfficial,
  ]);
  // 工作区根（QQ_msg）由 StorageService 统一归属；适配器路径依赖 CONFIG（会被热更新整体替换），
  // 所以用取值函数而不是快照常量。
  const currentAdapterPath = () => {
    const cfg = runtime.config();
    if (cfg.adapterPath !== '') return cfg.adapterPath;
    return resolveAdapterPath(cfg.protocol);
  };

  let uidCounter = 0;
  const uid = (prefix) => prefix + '-' + Date.now().toString(36) + '-'
    + (uidCounter++).toString(36) + '-' + Math.random().toString(36).slice(2, 8);

  const state = {
    connected: false, statusReason: '', restarts: 0, stopping: false,
    restartPending: false, restartCancel: null,
    adapterPid: null, listenPort: null,
    convos: new Map(),
    stats: { inbound: 0, accepted: 0, skipped: 0, duplicates: 0, replies: 0, chunks: 0, errors: 0, admin: 0, actions: 0, notices: 0, guestBlocked: 0, flowBlocked: 0 },
    msgIds: createMsgIdCache({ max: 512, ttlMs: 10 * 60 * 1000 }),
    pending: new Map(),
    actionSeq: 0,
  };
  // 兼容自检：读当前实际加载的 DSH 版本，启动日志与 qqbot status 都给出结论。
  state.dsh = compatibilityInfo();
  log(describeCompatibility(state.dsh));
  state.proactive = { timer: null, groups: new Map(), selfId: null, warned: '', banner: '' };
  // 流程授权状态（不跨会话共享）：promptIds = 授权提示消息；resume = 续跑回合；active = 活动流程名。
  state.flow = { promptIds: new Map(), resume: null, active: '', recoveryUsed: new Set() };

  return { state, uid, transportKey, currentAdapterPath, stickerGate, scheduleStaleCleanup };
}

/**
 * 解析 node 可执行文件路径：配置的 nodePath 留空时用当前进程或宿主 subprocess 解析出的 node。
 * @param {{ runtime: any, subprocess: any, log: (line: string) => void }} deps
 * @returns {Promise<string>}
 */
export async function resolveNodePath(deps) {
  const d = (deps !== null && deps !== undefined && typeof deps === 'object') ? deps : {};
  const { runtime, subprocess } = d;
  const log = typeof d.log === 'function' ? d.log : () => {};
  let nodePath = runtime.config().nodePath;
  if (nodePath === '') {
    nodePath = process.execPath;
    try { nodePath = await subprocess.resolveExecutable('node'); }
    catch (error) { log('未能解析 node，改用 ' + nodePath); }
  }
  return nodePath;
}
