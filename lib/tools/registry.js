// 工具注册表（ToolRegistry，P2-2）：声明式工具表 + 统一挂载/卸载（effect disposer）。
// 实现拆分（P1-5）：公共前置在 ./runtime.js，各工具定义在 ./defs/*.js，index.js 保留旧导出。
// 每个工具在 TOOL_SPECS 里声明：名字、工厂、条件（when/skipLog）与成功日志；createTools 仍返回
// registerTools()（兼容旧调用），并新增 disposeTools() 统一注销本次注册的全部工具。
import { createOutboundMessage } from '../message/outbound/envelope.js';
import { supportsSendFileTool } from '../shared/protocol-capabilities.js';
import { createAdapterClient } from '../gateway/adapter-client.js';
import { createStorage } from '../shared/storage.js';
import { registerToolManaged, ownerPrivateGateFor, sessionRootOf } from './runtime.js';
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

/**
 * 声明式工具表（顺序即注册顺序，日志文案与拆分前逐字一致）。
 *   name     工具标识（用于诊断/list）
 *   create   (env) => tool 定义
 *   when     (env) => boolean，条件不满足时跳过；skipLog 给出跳过日志（可选）
 *   log      (immediate, env) => 成功日志
 */
export const TOOL_SPECS = Object.freeze([
  {
    name: 'qqbot',
    create: createQqbotTool,
    log: (immediate) => '已注册 qqbot 工具' + (immediate === true ? '' : '（等待 tools 服务就绪后挂载）'),
  },
  { name: 'qqconfig', create: createQqconfigTool, log: () => '已注册 qqconfig 工具（仅拥有者私聊）' },
  {
    name: 'qqgroup',
    create: createQqgroupTool,
    log: (immediate) => '已注册 qqgroup 工具' + (immediate === true ? '' : '（等待 tools 服务就绪后挂载）'),
  },
  { name: 'qq_websearch', create: createQqWebsearchTool, log: () => '已注册 qq_websearch 工具' },
  { name: 'qq_webfetch', create: createQqWebfetchTool, log: () => '已注册 qq_webfetch 工具' },
  { name: 'qq_imgsearch', create: createQqImgsearchTool, log: () => '已注册 qq_imgsearch 工具' },
  { name: 'qq_history', create: createQqHistoryTool, log: () => '已注册 qq_history 工具' },
  { name: 'qq_draw', create: createQqDrawTool, log: () => '已注册 qq_draw 工具' },
  {
    name: 'qq_sticker',
    create: createQqStickerTool,
    when: (env) => env.sticker !== undefined && env.sticker !== null,
    log: () => '已注册 qq_sticker 工具',
  },
  { name: 'qqauth', create: createQqAuthTool, log: () => '已注册 qqauth 工具（仅拥有者私聊）' },
  {
    name: 'qq_send_file',
    create: createQqSendFileTool,
    // 只在官方协议下注册：其它协议连工具列表里都不出现，也不让模型对着不支持的动作瞎调。
    when: (env) => supportsSendFileTool(env.cfg()),
    skipLog: (env) => '跳过 qq_send_file 工具注册（当前协议 ' + String(env.cfg().protocol ?? '?') + '，该能力仅 qq-official 提供）',
    log: () => '已注册 qq_send_file 工具（QQ 官方协议专用，仅拥有者）',
  },
]);

/**
 * ToolRegistry：按声明表依次构造并注册工具，收集 disposer 供统一卸载。
 *
 * @param {{
 *   ctx: any,
 *   env?: any,
 *   log?: (line: string) => void,
 *   specs?: Array<any>,
 *   register?: (ctx: any, make: () => any) => ({ immediate: boolean, dispose: () => void } | boolean),
 * }} options
 */
export function createToolRegistry(options) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const ctx = opts.ctx;
  const specs = Array.isArray(opts.specs) ? opts.specs : TOOL_SPECS;
  const log = (typeof opts.log === 'function') ? opts.log : () => {};
  const register = (typeof opts.register === 'function') ? opts.register : registerToolManaged;
  /** @type {Array<{ name: string, immediate: boolean, dispose: () => void }>} */
  const mounted = [];
  /** @type {Array<{ name: string, reason: string }>} */
  const skipped = [];

  function mountAll(env) {
    for (const spec of specs) {
      if (typeof spec.when === 'function' && spec.when(env) !== true) {
        if (typeof spec.skipLog === 'function') {
          const line = spec.skipLog(env);
          if (typeof line === 'string' && line !== '') log(line);
        }
        skipped.push({ name: spec.name, reason: 'condition' });
        continue;
      }
      const tool = spec.create(env);
      const result = register(ctx, () => tool);
      const immediate = (result !== null && result !== undefined && typeof result === 'object')
        ? result.immediate === true
        : result === true;
      const dispose = (result !== null && result !== undefined && typeof result === 'object' && typeof result.dispose === 'function')
        ? result.dispose
        : () => {};
      if (typeof spec.log === 'function') log(spec.log(immediate, env));
      mounted.push({ name: spec.name, immediate, dispose });
    }
    return api;
  }

  /** 逆序注销本次已注册的全部工具（幂等）。 */
  function dispose() {
    for (let index = mounted.length - 1; index >= 0; index -= 1) {
      try { mounted[index].dispose(); } catch { /* 注销失败不影响其余工具 */ }
    }
    mounted.length = 0;
  }

  function names() { return specs.map((spec) => spec.name); }
  function mountedNames() { return mounted.map((item) => item.name); }
  function skippedNames() { return skipped.map((item) => item.name); }

  const api = { mountAll, dispose, names, mountedNames, skippedNames, specs: specs.slice() };
  return api;
}

export function createTools(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const { getConfig, state, ctx, describeError, entryForAgent, net, resolveAuthority, hasPerm, describeAuthority, groupInScope, permissionList, runWebSearch, meFindMoli, meMoliFetchText, runImageSearch, uploadToHost, imgSearchSoutubotFile, imgSearchTraceMoeFile, meIsAllowedImageFile, downloadImage, askVision, describeHistoryImages, qqMsgRootSync, currentAdapterPath, writeToAdapter, writeToAdapterAsync, callAdapterAction, ownerSettings, flowAuthApi, sticker, stickerGate, runProactiveTickFor, outbound, outbox, getNoticeService, sessionApi, replyMedia, log: depsLog, logError: depsLogError } = d;
  // StorageService：生产由 plugin.js 注入；旧单测只传 qqMsgRootSync 时按它为根包一个。
  const storage = (d.storage !== null && d.storage !== undefined && typeof d.storage.rootSync === 'function')
    ? d.storage
    : createStorage({ rootSync: (typeof qqMsgRootSync === 'function') ? qqMsgRootSync : undefined });
  // AdapterClient：生产注入同一实例；单测只传裸函数时按旧动作名包一层（线协议不变）。
  const adapter = (d.adapter !== null && d.adapter !== undefined && typeof d.adapter.getMessage === 'function')
    ? d.adapter
    : createAdapterClient({ call: callAdapterAction, write: writeToAdapter, writeAsync: writeToAdapterAsync });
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
    TAG, cfg, getConfig, state, ctx, adapter, storage,
    callAdapterAction: (action, params, timeoutMs) => adapter.call(action, params, timeoutMs),
    writeToAdapter: (frame) => adapter.sendFrame(frame),
    writeToAdapterAsync: (frame, timeoutMs) => adapter.sendFrameAsync(frame, timeoutMs),
    describeError, entryForAgent, net,
    resolveAuthority, hasPerm, describeAuthority, groupInScope, permissionList,
    runWebSearch, meFindMoli, meMoliFetchText, runImageSearch, uploadToHost,
    imgSearchSoutubotFile, imgSearchTraceMoeFile, meIsAllowedImageFile, downloadImage,
    askVision, describeHistoryImages, currentAdapterPath,
    ownerSettings, flowAuthApi, sticker, stickerGate,
    runProactiveTickFor, outbound, outbox, getNoticeService: typeof getNoticeService === 'function' ? getNoticeService : () => null, sessionApi, replyMedia,
    listConversations, interruptConversations, hasOutbound, deliverEnvelope, ownerPrivateGate, log, logError,
    sessionRootOf: (agent, entry) => sessionRootOf(agent, entry, () => storage.rootSync()),
  };

  /** @type {any} */
  let toolRegistry = null;

  async function registerTools() {
    const { defineTool } = await import('@deepseek-ai/dsh-tools');
    const env = Object.assign({ defineTool }, envBase);
    toolRegistry = createToolRegistry({ ctx, env, log, register: registerToolManaged });
    toolRegistry.mountAll(env);
    return toolRegistry;
  }

  /** 注销已注册的工具（幂等；插件卸载/测试收尾用）。 */
  function disposeTools() {
    if (toolRegistry !== null) toolRegistry.dispose();
  }

  function currentToolRegistry() {
    return toolRegistry;
  }

  return { registerTools, disposeTools, toolRegistry: currentToolRegistry };
}
