/**
 * dsh-qq-bot —— 把 QQ 接到 DSH Agent 的 Cordis 插件（Host 侧 · composition root）。
 *
 *   QQ/其它平台 -> 协议适配器（lib/transport/adapters）-> 统一中间表示 -> DSH Agent -> 回复回原平台
 *
 * 依赖的宿主服务（peerDependency，由 DSH 运行时提供）：
 *   subprocess         拉起并监管适配器子进程
 *   sessionController  用官方组装路径创建/取出每个 QQ 会话的 Agent
 *   std:timer          慢回合提示 + 适配器重启退避（DSH 0.4 起的服务名）
 *   settings（可选）    声明设置页由本插件自带的「QQ 机器人」选项卡负责
 *
 * 配置契约（DSH ≥ 0.1.7）：本模块导出 schemastery 的 `Config`。DSH 直接把它当作
 * 设置表单的来源，并把界面上的修改写回 profile 的 cordis.patch.yml。标了 `.volatile()`
 * 的字段可以热改：cordis-plugin-loader 会就地更新运行中 fiber 的配置引用并发
 * 'loader/volatile-update'，不重新挂载插件。
 *
 * P1-5 拆分后本文件只做装配（composition root）与生命周期：
 *   runtime/context.js（Config 唯一 owner + logger）、host-services.js（宿主 ctx 适配 / 设置面板 / 审批通道）、
 *   workspace-service.js、gate-edit.js、adapter-events.js、reply-probe.js、valve-wiring.js、
 *   startup-report.js 各自承担一段职责；业务模块仍是单插件内的工厂服务。
 */

import process from 'node:process';
import { join } from 'node:path';
import { promises as fsPromises } from 'node:fs';
import { runWebSearch } from '../tools/websearch.js';
import { runImageSearch, uploadToHost, imgSearchSoutubotFile, imgSearchTraceMoeFile, meIsAllowedImageFile } from '../tools/imgsearch.js';
import { meFindMoli, meMoliFetchText } from '../tools/moli.js';
import { Config, DEFAULTS, staleConfigPaths, describeError } from '../config.js';
import { createAdmin } from '../api/group-admin.js';
import { createSession } from '../session/manager.js';
import { createTurnQueue } from '../session/turn-queue.js';
import { createSessionArchive } from '../session/session-archive.js';
import { createTools } from '../tools/index.js';
import { qqMsgRootSync, sessionWorkdir } from '../session/workspace.js';
import { createOwnerSettings } from '../valve/security/owner-settings.js';
import { createMsgIdCache } from '../message/msgid-cache.js';
import { dropConfigPaths, redactUrl } from './turn-text.js';
import { buildPersonaHint, sanitizeDisplayName, stripUnsafeCodepoints, summarizeTurnReason } from './turn-text.js';
import { createProactiveSurface } from './proactive-surface.js';
import { createRouteGlue } from './routes-glue.js';
import { createFlowDelivery } from './flow-delivery.js';
import { createInboundLimits } from './inbound-limits.js';
import { createAuthFlow } from './auth-flow.js';
import { createQqApproval } from './qq-approval.js';
import { createArtifactCollect } from './artifact-collect.js';
import { createStickerGate } from '../tools/sticker-gate.js';
import { createTurnRuntime } from './turn-runtime.js';
import { parseModelCommand } from '../session/model-router.js';
import { flowInterceptKind, stripInvisible } from './commands.js';
import { compatibilityInfo, describeCompatibility } from '../shared/compat.js';
import { resolveAdapterPath } from '../transport/index.js';

// P1-5 拆分模块
import { createRuntimeContext } from './runtime/context.js';
import { createHostServices, readHostService, attachApprovalChannel, createStaleCleanupScheduler } from './host-services.js';
import { createWorkspaceService } from './workspace-service.js';
import { createGateEdit } from './gate-edit.js';
import { createReplyProbe } from './reply-probe.js';
import { createAdapterFrameHandler } from './adapter-events.js';
import { createValveWiring } from './valve-wiring.js';
import { reportStartup } from './startup-report.js';
import { createNoticeStack } from './notice-wiring.js';
import { attachHotReload } from './hot-reload.js';
import { createMediaServices } from './media-services.js';
import { createMessagingStack } from './messaging-stack.js';

export { Config };

export const name = 'dsh-qq-bot';
// attachments / llm：图片视觉用（把 QQ 图片注册成 DSH image 块并探测模型能力）。
// 两者都由 dsh-base 恒常挂载（attachment-local 与 dsh-llm），声明为硬依赖。
// 只面向 DSH 0.4.0+：内置 timer 服务固定为 `std:timer`（0.4 起由它提供 ctx.timeout 等 mixin），
// 不再按版本切换成旧 `timer` 服务；不在插件里自造定时器。
export const inject = ['subprocess', 'sessionController', 'std:timer', 'attachments', 'llm', 'tools'];

/**
 * 诊断出口的存放处（ctx → { state }）。
 *
 * 为什么是侧信道而不是 apply 的返回值：cordis 把 **apply 的返回值当 effect 校验** ——
 * 函数 = dispose、null/undefined = 放行、thenable / iterator = 收下，**普通对象一律
 * `throw new TypeError("Invalid effect")`**，插件当场装不上。
 * 而单测是直接调用 apply（不经 fiber.effect），所以「测试全绿、生产全红」这个坑只有真装才暴露。
 * WeakMap 的好处是 ctx 丢掉即回收，不留全局状态。
 */
const DIAGNOSTICS = new WeakMap();

// 本插件的「自报身份」：npm 包名（带作用域，0.12 起）+ 条目 id（一直是 dsh-qq-bot）。
// 配置残留清理按这两个名字**精确**认自己的条目，不做后缀正则（会误伤 my-qq-bot）。
const SELF_IDS = new Set(['dsh-qq-bot', '@sputnikzaychik/dsh-qq-bot']);

// 适配器路径由传输层统一解析（协议 -> 脚本），这里不再自己拼目录：
// 0.10 起适配器统一放 lib/transport/，OneBot 11 保留旧入口文件名做向前兼容。

/**
 * 把本插件配置里 schema 不认识的键从 patch 里清掉。
 *
 * 为什么需要：DSH 的设置写入是「合并」语义（settings.write 里 mergeLayers(strip(raw), next)），
 * 只有 schema 认识的字段才会被替换；版本升级删掉的旧字段没人管，会一直躺在 cordis.patch.yml 里。
 * Schemastery 校验也不报错（未知键原样保留），所以它们既不生效、也不会自己消失。
 *
 * 这里走 configEditor.edit：返回什么就落盘什么，是唯一能真正删掉键的入口
 * （settings.update / settings.mutate 都是合并语义，删不掉键）。
 *
 * 两条安全边界：
 *  1. 只认本插件自己那一行 entry，id / name 精确匹配——不做前后缀模糊匹配，
 *     否则 "my-qq-bot" 这种别人的插件会被误删配置；
 *  2. 以 profile 层（configuration().override）为基座，而不是 edit 回调给的 current。
 *     current 是「各层同 id 后行整段替换」之后的最终配置，拿它当基座会把上层
 *     patch（~/.dsh/cordis.patch.yml、--patch overlay）的内容整段抄进 profile 行。
 *
 * 删掉的键和旧值都会打进日志，升级/降级来回折腾时能照着加回去。
 *
 * @param {Record<string, any>} ctx 插件上下文
 * @param {{tag?: string, log?: (line: string) => void}} [options]
 * @returns {Promise<string[]>} 实际清掉的路径（点号连接，仅供日志与测试使用）
 */
export async function cleanupStaleConfig(ctx, options) {
  const opts = options === undefined || options === null ? {} : options;
  const tag = typeof opts.tag === 'string' && opts.tag !== '' ? opts.tag : '[dsh-qq-bot]';
  const log = typeof opts.log === 'function' ? opts.log : (line) => { console.log(line); };
  const read = (name) => readHostService(ctx, name);
  const editor = read('configEditor');
  if (editor === undefined || editor === null || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') return [];
  let rows;
  try { rows = editor.configuration(); } catch (error) {
    log(tag + ' 读取配置清单失败，本次跳过废弃字段清理：' + describeError(error));
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const mine = rows.find((row) => {
    const entryOptions = row === null || row === undefined || row.entry === null || row.entry === undefined ? undefined : row.entry.options;
    if (entryOptions === undefined || entryOptions === null) return false;
    const name = entryOptions.name === undefined || entryOptions.name === null ? '' : String(entryOptions.name);
    const id = entryOptions.id === undefined || entryOptions.id === null ? '' : String(entryOptions.id);
    // 自报名字：0.12 起包名带作用域，而条目 id 仍是 dsh-qq-bot，两个都要认。
    // 这里**只做精确匹配**——用 /(^|[-_] )qq-bot$/ 之类的正则会误伤 my-qq-bot 这类别的插件。
    return SELF_IDS.has(name) || SELF_IDS.has(id);
  });
  if (mine === undefined) return [];
  const override = mine.override === undefined || mine.override === null ? {} : mine.override;
  const stale = staleConfigPaths(override);
  if (stale.length === 0) return [];
  const labels = stale.map((path) => path.join('.'));
  const readValue = (path) => {
    let node = override;
    for (const part of path) {
      if (node === null || typeof node !== 'object') return undefined;
      node = node[part];
    }
    return node;
  };
  // **不再把字段值写进日志**：清理的是「本版本已不存在」的旧键，用户可能在那些键里填过任何东西
  // （包括别处的 token）。以前把值原样打成 `旧键=值` 写进 journalctl —— 日志属于「一旦落盘就不再受控」
  // 的通道，只要某个人事后翻日志就能看到。改成只记「键名 + 有值/空」，够排障、不落值。
  const removed = stale.map((path, index) => {
    const value = readValue(path);
    const hasValue = value !== undefined && value !== null && String(value) !== '';
    return labels[index] + (hasValue === true ? '（有值，已省略）' : '（空）');
  }).join('、');
  try {
    // 基座是 profile 层的 override：current 含上层 patch 的合并结果，拿它写回会把别人的层抄进来。
    await editor.edit(mine.entry, () => dropConfigPaths(override, stale));
  } catch (error) {
    log(tag + ' 清理废弃配置失败（不影响运行）：' + describeError(error));
    return [];
  }
  log(tag + ' 清理了 ' + stale.length + ' 个本版本已不存在的配置字段：' + removed);
  return labels;
}


export async function apply(ctx, rawConfig) {
  const TAG = '[dsh-qq-bot]';
  const runtime = createRuntimeContext({ rawConfig, defaults: DEFAULTS, tag: TAG });
  const logger = runtime.logger;
  const log = runtime.log;
  const logError = runtime.error;
  const host = createHostServices(ctx, { logger });
  const subprocess = host.subprocess();
  const getConfig = runtime.getConfig;

  // 表情包闸门：概率 + 每群每小时上限 + 同图去重。状态只在内存里——这是观感节流，不是账本。
  const stickerGate = createStickerGate({
    getConfig: () => (runtime.config().sticker === undefined || runtime.config().sticker === null ? {} : runtime.config().sticker),
    log,
  });

  // 本插件自带设置面板（入口：首页侧边栏「插件 → 已安装 → QQ 机器人」）
  host.declareSettingsPanel();

  // 废弃字段清理：启动 1200ms 后跑一次，之后每次保存设置 300ms 后再跑一次（装配见 host-services.js）。
  const scheduleStaleCleanup = createStaleCleanupScheduler({
    host,
    cleanup: () => cleanupStaleConfig(ctx, { tag: TAG }),
    logError,
  });
  scheduleStaleCleanup(1200);

  // 只关心影响「连接方式」的那几项：变了才重启适配器。
  const transportKey = (cfg) => JSON.stringify([
    cfg.protocol, cfg.mode,
    cfg.onebot.wsUrl, cfg.onebot.listen, cfg.onebot.httpUrl, cfg.onebot.accessToken,
    cfg.protocols.onebot12, cfg.protocols.satori, cfg.protocols.milky, cfg.protocols.qqOfficial,
  ]);
  // 工作区根（QQ_msg）不依赖 CONFIG：模块级 qqMsgRootSync() 解析一次即缓存。
  // 适配器路径依赖 CONFIG（会被热更新整体替换），所以用取值函数而不是快照常量。
  const currentAdapterPath = () => {
    const cfg = runtime.config();
    if (cfg.adapterPath !== '') return cfg.adapterPath;
    return resolveAdapterPath(cfg.protocol);
  };

  const workspaceService = createWorkspaceService({ host, sessionWorkdir, qqMsgRootSync, logger });
  const { ensureSessionWorkspace, ensureQqMsgWorkspace } = workspaceService;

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

  const flowAuditFile = join(qqMsgRootSync(), 'qqbot-flow-audit.jsonl');
  const valveWiring = createValveWiring({
    runtime, state, flowAuditFile, flowRoot: join(qqMsgRootSync(), 'flows'),
    log, appendLog: runtime.append,
    getRequestFlowAuth: () => requestFlowAuth,
  });
  const { valves, flowAuth, flowGate, flowStore, flowAuthApi, flowEnabled } = valveWiring;

  let nodePath = runtime.config().nodePath;
  if (nodePath === '') {
    nodePath = process.execPath;
    try { nodePath = await subprocess.resolveExecutable('node'); }
    catch (error) { log('未能解析 node，改用 ' + nodePath); }
  }

  // -------------------------------------------------------------- 适配器监管 + 统一出站
  const messaging = createMessagingStack({
    TAG, runtime, ctx, state, subprocess, describeError, nodePath,
    getAdapterPath: currentAdapterPath, qqMsgRootSync,
  });
  const { writeToAdapter, writeToAdapterAsync, callAdapterAction, spawnAdapter, stopAdapter, outbox, outbound, replyMedia } = messaging;
  // 主动发言（P1-2）：经 SessionNoticeService 投递会话通知 → TurnRunner 常规回合 → OutboundService。
  // turnRunner/sessionApi 在后面构造（惰性闭包引用，tick 触发时一定已就绪）。
  const proactive = createProactiveSurface({
    TAG,
    getConfig,
    getState: () => state,
    ctx,
    describeError,
    log,
    logError,
    callAdapterAction: (action, params, timeoutMs) => callAdapterAction(action, params, timeoutMs),
    getSessionApi: () => sessionApi,
    runNoticeTurn: (entry, options) => turnRunner.runNoticeTurn(entry, options),
  });
  const { scheduleProactive, stopProactive, runProactiveTickFor } = proactive;

  /** QQ 授权卡通道：真正的实例在创建 sessionApi 前赋值，handler 通过 getter 懒取。 */
  /** @type {any} */
  let qqApproval = null;
  messaging.setFrameHandler(createAdapterFrameHandler({
    runtime,
    state,
    getApproval: () => qqApproval,
    getAcceptMessage: () => turnRuntime.acceptMessage,
    getOutbox: () => outbox,
  }));

  const allowlistOk = (allow, id) => {
    if (!Array.isArray(allow) || allow.length === 0) return true;
    for (const entry of allow) if (String(entry) === String(id)) return true;
    return false;
  };

  // ============================================== 回复探针 / 流程授权 / 入站限制
  const isReplyToSelf = createReplyProbe({ callAdapterAction });

  // 没配拥有者只提示一次：默认装配下每条消息都会走到这里，逐条 warn 会把日志刷满。
  let ownerMissingWarned = false;
  function warnOwnerMissingOnce() {
    if (ownerMissingWarned === true) return;
    ownerMissingWarned = true;
    log('警告：auth.owners 为空，插件不驱动任何会话（fail-closed）。请先在「插件 → 已安装 → QQ 机器人 → 基本 → 拥有者账号」填上自己的账号（OneBot 填 QQ 号，QQ 官方协议填 OpenID）。');
  }

  // 入站限制：实现搬到 gateway/inbound-limits.js（P3 2.4 第三阶段，只搬不改）。
  const inboundLimits = createInboundLimits({
    getConfig,
    sendReply: (frame, text) => sendReply(frame, text),
  });
  const { inboundQueueMax, inboundMaxChars, takeTurnSlot, notifyThrottled } = inboundLimits;

  // 会话队列/顺序锁（TurnQueue）：用户回合、授权续跑、主动/通知回合并列串行与 pendingTurns 记账的唯一 owner。
  const turnQueue = createTurnQueue({ log: (line) => logError(line) });

  // 授权/流程：实现搬到 gateway/auth-flow.js（P3 2.4 第三阶段，只搬不改）。
  const authFlow = createAuthFlow({
    TAG,
    getConfig,
    getState: () => state,
    ctx,
    describeError,
    log,
    logError,
    sendReply: (frame, text, quote) => sendReply(frame, text, quote),
    callAdapterAction: (action, params, timeoutMs) => callAdapterAction(action, params, timeoutMs),
    flowGate,
    writeToAdapter: (frame) => writeToAdapter(frame),
    flowEnabled,
    flowAuth,
    getDeliverFlowArtifacts: () => deliverFlowArtifacts,
    getRunTurn: () => turnRuntime.runTurn,
    turnQueue,
    flowStore,
    outbound,
  });
  const { ownerQq, requestFlowAuth, handleAuthMessage, handleFlowCommand } = authFlow;

  // 产物收集 + 投递：实现搬到 gateway/artifact-collect.js 与 flow-delivery.js（只搬不改）。
  const artifactCollect = createArtifactCollect({ TAG, log, logError });
  const { listFreshFiles, packFlowFiles, artifactDirs } = artifactCollect;
  const flowDelivery = createFlowDelivery({
    TAG,
    getConfig,
    log,
    logError,
    callAdapterAction: (action, params, timeoutMs) => callAdapterAction(action, params, timeoutMs),
    describeError,
    sendReply: (frame, text) => sendReply(frame, text),
    ownerQq: () => ownerQq(),
    artifactDirs,
    listFreshFiles,
    packFlowFiles,
    outbound,
    // flowArmedAt 的读取/清空走 SessionService（sessionApi 在后面才构造，用惰性闭包）。
    getSessionApi: () => sessionApi,
  });
  const { deliverFlowArtifacts } = flowDelivery;

  // 识图 / 表情包图库 / 模型选择 / 流式桥：装配见 gateway/media-services.js。
  const mediaServices = createMediaServices({ TAG, runtime, host, ctx, describeError, outbound, qqMsgRootSync });
  const { describeImages, downloadImage, askVision, describeHistoryImages, stickerApi, streamBridge } = mediaServices;
  /** 发回复：薄包装到统一出站层（OutboundService.sendReply → outbox）。 */
  function sendReply(frame, text, withQuote) {
    return outbound.sendReply(frame, text, withQuote);
  }

  // 业务模块装配：权限/指令（admin）、会话（session）、动态工具（tools）。
  const adminApi = createAdmin({ getConfig, callAdapterAction, sendReply, state, log, logError });
  const sessionArchive = createSessionArchive({ ctx, log: (message) => log(message) });
  qqApproval = createQqApproval({
    getConfig,
    flowGate,
    writeToAdapter,
    ownerQq: () => ownerQq(),
    isOwner: (qq) => adminApi.isOwner(qq),
    log: (message) => log(message),
    outbound,
  });

  const sessionApi = createSession({ getConfig, ctx, state, turnQueue, ensureQqMsgWorkspace, ensureSessionWorkspace, sessionWorkdir, callAdapterAction, describeError, isOwner: adminApi.isOwner, flowGate, qqApproval, archiveApi: sessionArchive, log, logError });
  // 把 dsh 自己的审批弹窗改投到 QQ 私聊（只接管属于本插件 QQ 会话的 agent）。
  attachApprovalChannel(host, {
    getApproval: () => qqApproval,
    entryForAgent: sessionApi.entryForAgent,
    approvalEnabledText: String(runtime.config().approval.enabled !== false),
    log,
    logError,
  });

  // 拥有者专用设置通道：落盘只走 DSH settings 服务（schema 校验 + 原子写 + 热重载），每次写入追加审计日志。
  const ownerSettings = createOwnerSettings({
    getSettings: () => host.settings(),
    getConfig,
    audit: async (line) => {
      try {
        await fsPromises.appendFile(join(qqMsgRootSync(), 'qqbot-config-audit.jsonl'), JSON.stringify(line) + '\n', 'utf8');
      } catch (error) {
        log('设置审计写入失败：' + describeError(error));
      }
    },
    log: (message) => log(message),
  });

  const toolsApi = createTools({ getConfig, log, logError, state, ctx, net: valves.network, outbound, writeToAdapter, writeToAdapterAsync, callAdapterAction, describeError, sessionApi, entryForAgent: sessionApi.entryForAgent, resolveAuthority: adminApi.resolveAuthority, hasPerm: adminApi.hasPerm, describeAuthority: adminApi.describeAuthority, groupInScope: adminApi.groupInScope, permissionList: adminApi.PERMISSION_LIST, runWebSearch, meFindMoli, meMoliFetchText, runImageSearch, uploadToHost, imgSearchSoutubotFile, imgSearchTraceMoeFile, meIsAllowedImageFile, downloadImage, askVision, describeHistoryImages, qqMsgRootSync, currentAdapterPath, ownerSettings, flowAuthApi, sticker: stickerApi, stickerGate, runProactiveTickFor, replyMedia });

  // -------------------------------------------------------------- 动态工具
  // 用动态 import 拿 defineTool：即使这个包不在，桥接本身照样工作，只是少一个工具。
  try {
    await toolsApi.registerTools();
  } catch (error) {
    log('跳过 qqbot 工具注册：' + describeError(error));
  }

  // -------------------------------------------------------------- 闸门区
  const gateEdit = createGateEdit({ runtime, host, log, error: logError });
  const { enforceGateEdit, writeSettingsPatch } = gateEdit;

  const { modelRouter, handleModelCommand } = mediaServices;
  // 回合运行时：实现搬到 gateway/turn-runtime.js（只搬不改）。
  const turnRuntime = createTurnRuntime({
    TAG,
    getConfig,
    getState: () => state,
    ctx,
    describeError,
    log,
    logError,
    sendReply,
    adminApi,
    sessionApi,
    turnQueue,
    takeTurnSlot,
    notifyThrottled,
    inboundMaxChars,
    inboundQueueMax,
    handleAuthMessage,
    handleFlowCommand,
    ownerQq,
    describeImages,
    deliverFlowArtifacts,
    handleModelCommand,
    parseModelCommand,
    flowInterceptKind,
    stripInvisible,
    buildPersonaHint,
    sanitizeDisplayName,
    stripUnsafeCodepoints,
    summarizeTurnReason,
    streamBridge,
    allowlistOk,
    qqMsgRootSync,
    uid,
    warnOwnerMissingOnce,
    isReplyToSelf,
    sticker: stickerApi,
    outbound,
    replyMedia,
  });
  const { scheduleImageSweep } = turnRuntime;

  // 会话通知服务 + 回合执行器（P1-2）：装配见 gateway/notice-wiring.js。
  const { noticeService, turnRunner } = await createNoticeStack({
    TAG, runtime, getState: () => state, describeError, sessionApi, turnQueue, outbound,
    runTurn: turnRuntime.runTurn, summarizeTurnReason,
  });
  // 扫码 / 版本探测 / 路由挂载：实现搬到 gateway/routes-glue.js（只搬不改）。
  const routeGlue = createRouteGlue({
    ctx,
    TAG,
    getConfig,
    getState: () => state,
    log,
    logError,
    setConfig: (next) => runtime.set(next),
    writeSettingsPatch: (...args) => writeSettingsPatch(...args),
    packageUrl: import.meta.url,
    resolveConfig: () => runtime.resolve(),
    sticker: stickerApi,
    qqMsgRootSync,
  });
  // 这里必须**调用** createRouteGlue —— 它内部会通过 mountRoutesWhenReady 挂上设置页/扫码等路由。
  // 它的返回值本文件一个都不读，所以别再解构（noUnusedLocals 会报）。
  void routeGlue;

  // 配置热更新：cordis-plugin-loader 在 volatile 字段变化时只就地更新引用并发 'loader/volatile-update'。
  // 只有「连接方式」那几项需要重启适配器；其它改动下一轮消息自然生效。
  attachHotReload({
    runtime, host, state, stopAdapter, spawnAdapter, scheduleProactive, scheduleStaleCleanup,
    enforceGateEdit, transportKey,
  });
  // -------------------------------------------------------------- 生命周期
  host.effect(() => () => {
    state.stopping = true;
    stopProactive();
    try {
      for (const entry of sessionApi.entries()) noticeService.cancelEntry(entry);
    } catch { /* 卸载清理尽力而为 */ }
    stopAdapter();
    sessionApi.cancelAll();
    log('已停止');
  });

  const wsInfo = await ensureQqMsgWorkspace();
  reportStartup({ runtime, modelRouter, flowEnabled, wsInfo, qqMsgRootSync, redactUrl, describeError });
  spawnAdapter();
  scheduleProactive();
  scheduleImageSweep();

  // ─────────────────────────────────────── 诊断出口（给单测观察内部状态）
  // 只放 `state` 一个引用（getConfig/getSessionApi 不是只读的，不能放进来）。
  DIAGNOSTICS.set(ctx, { state });
}

/**
 * 取插件的诊断出口（只读观察用，给单测）。回收靠 WeakMap：ctx 被丢弃时自动释放。
 * 没装过该插件（或传入的不是那次 apply 的 ctx）返回 undefined。
 * @param {any} ctx 传给 apply 的那个上下文对象
 * @returns {{ state: object } | undefined}
 */
export function pluginDiagnostics(ctx) {
  return DIAGNOSTICS.get(ctx);
}
