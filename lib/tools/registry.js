// 工具注册表：createTools(deps) 组装共享 env，按固定顺序构造并注册 11 个动态工具。
// 实现拆分（P1-5）：公共前置在 ./runtime.js，各工具定义在 ./defs/*.js，index.js 保留旧导出。
import { createOutboundMessage } from '../message/outbound/envelope.js';
import { registerTool, ownerPrivateGateFor, sessionRootOf } from './runtime.js';
import { createQqbotTool } from './defs/qqbot.js';
import { createQqconfigTool } from './defs/qqconfig.js';
import { createQqgroupTool } from './defs/qqgroup.js';
import { createQqWebsearchTool } from './defs/qq_websearch.js';
import { createQqWebfetchTool } from './defs/qq_webfetch.js';
import { createQqImgsearchTool } from './defs/qq_imgsearch.js';
import { createQqHistoryTool } from './defs/qq_history.js';
import { createQqDrawTool } from './defs/qq_draw.js';
import { createQqStickerTool } from './defs/qq_sticker.js';
import { createQqAuthTool } from './defs/qqauth.js';
import { createQqSendFileTool } from './defs/qq_send_file.js';

export function createTools(deps) {
  const { getConfig, state, ctx, callAdapterAction, describeError, entryForAgent, net, resolveAuthority, hasPerm, describeAuthority, groupInScope, permissionList, runWebSearch, meFindMoli, meMoliFetchText, runImageSearch, uploadToHost, imgSearchSoutubotFile, imgSearchTraceMoeFile, meIsAllowedImageFile, downloadImage, askVision, describeHistoryImages, qqMsgRootSync, currentAdapterPath, writeToAdapter, writeToAdapterAsync, ownerSettings, flowAuthApi, sticker, stickerGate, runProactiveTickFor, outbound, sessionApi, replyMedia, log: depsLog, logError: depsLogError } = deps;
  // 会话池的读取/中断统一走 SessionService（convos 唯一 owner；未注入的纯工具单测不调用这两个动作）。
  const listConversations = () => {
    if (sessionApi === null || sessionApi === undefined || typeof sessionApi.listConversations !== 'function') return [];
    return sessionApi.listConversations();
  };
  const interruptConversations = (wanted) => {
    if (sessionApi === null || sessionApi === undefined || typeof sessionApi.interrupt !== 'function') return [];
    return sessionApi.interrupt({ wanted });
  };
  const TAG = '[dsh-qq-bot]';
  const log = (typeof depsLog === 'function') ? depsLog : (line) => console.log(TAG + ' ' + line);
  const logError = (typeof depsLogError === 'function') ? depsLogError : (line) => console.error(TAG + ' ' + line);
  const cfg = () => getConfig();
  /** 统一出站层（OutboundService）是否已注入；单测只造 createTools 时可退旧写帧路径。 */
  const hasOutbound = () => outbound !== null && outbound !== undefined && typeof outbound.deliver === 'function';
  /** 构造信封并交给 outbox 投递（工具直发的唯一出口）。 */
  function deliverEnvelope(input) {
    return outbound.deliver(createOutboundMessage(input));
  }
  /** 拥有者 + 私聊：qqauth 工具与 moli 渲染抓取共用这一条判据（文案见 runtime.ownerPrivateGateFor）。 */
  function ownerPrivateGate(entry) {
    return ownerPrivateGateFor(getConfig(), entry);
  }
  const envBase = {
    TAG, cfg, getConfig, state, ctx, callAdapterAction, describeError, entryForAgent, net,
    resolveAuthority, hasPerm, describeAuthority, groupInScope, permissionList,
    runWebSearch, meFindMoli, meMoliFetchText, runImageSearch, uploadToHost,
    imgSearchSoutubotFile, imgSearchTraceMoeFile, meIsAllowedImageFile, downloadImage,
    askVision, describeHistoryImages, qqMsgRootSync, currentAdapterPath, writeToAdapter,
    writeToAdapterAsync, ownerSettings, flowAuthApi, sticker, stickerGate,
    runProactiveTickFor, outbound, sessionApi, replyMedia,
    listConversations, interruptConversations, hasOutbound, deliverEnvelope, ownerPrivateGate, log, logError,
    sessionRootOf: (agent, entry) => sessionRootOf(agent, entry, qqMsgRootSync),
  };

  async function registerTools() {
    const { defineTool } = await import('@deepseek-ai/dsh-tools');
    const env = Object.assign({ defineTool }, envBase);

    const tool = createQqbotTool(env);
    const qqbotImmediate = registerTool(ctx, () => tool);
    log('已注册 qqbot 工具' + (qqbotImmediate ? '' : '（等待 tools 服务就绪后挂载）'));

    const configTool = createQqconfigTool(env);
    registerTool(ctx, () => configTool);
    log('已注册 qqconfig 工具（仅拥有者私聊）');

    const groupTool = createQqgroupTool(env);
    const groupImmediate = registerTool(ctx, () => groupTool);
    log('已注册 qqgroup 工具' + (groupImmediate ? '' : '（等待 tools 服务就绪后挂载）'));

    const wsTool = createQqWebsearchTool(env);
    registerTool(ctx, () => wsTool);
    log('已注册 qq_websearch 工具');

    const webFetchTool = createQqWebfetchTool(env);
    registerTool(ctx, () => webFetchTool);
    log('已注册 qq_webfetch 工具');

    const imgTool = createQqImgsearchTool(env);
    registerTool(ctx, () => imgTool);
    log('已注册 qq_imgsearch 工具');

    const historyTool = createQqHistoryTool(env);
    registerTool(ctx, () => historyTool);
    log('已注册 qq_history 工具');

    const drawTool = createQqDrawTool(env);
    registerTool(ctx, () => drawTool);
    log('已注册 qq_draw 工具');

    if (sticker !== undefined && sticker !== null) {
      const stickerTool = createQqStickerTool(env);
      registerTool(ctx, () => stickerTool);
      log('已注册 qq_sticker 工具');
    }

    const authTool = createQqAuthTool(env);
    registerTool(ctx, () => authTool);
    log('已注册 qqauth 工具（仅拥有者私聊）');

    const sendFileTool = createQqSendFileTool(env);
    // 只在官方协议下注册：其它协议连工具列表里都不出现，也不让模型对着不支持的动作瞎调。
    if (String(cfg().protocol ?? '') === 'qq-official') {
      registerTool(ctx, () => sendFileTool);
      log('已注册 qq_send_file 工具（QQ 官方协议专用，仅拥有者）');
    } else {
      log('跳过 qq_send_file 工具注册（当前协议 ' + String(cfg().protocol ?? '?') + '，该能力仅 qq-official 提供）');
    }
  }

  return { registerTools };
}
