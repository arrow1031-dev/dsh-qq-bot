// 会话模块门面（P1-3）：实现已搬到 session/session-service.js（SessionService）与
// session/turn-queue.js（TurnQueue）。这里保留旧导出与 createSession(deps) 入口，逐项转发，
// 让既有调用方/测试无需改 import 路径即可拿起点。
//
// 旧接口：sessionRoute / getEntry / entryForAgent / collectReplyContext / expectedScopeKey
// 新接口（createSession 返回值上可直接用）：routeOf / groupEntryKeys / entryForKey / entries /
// listConversations / noteInbound / withTurnScope / enterGuestTurnScope / enqueue / acquireOrder /
// pendingOf / isBusy / advanceGeneration / interrupt / cancelAll / …（详见 session-service.js）。

export {
  createSessionService,
  scopedSessionId,
  revivedSessionId,
  SESSION_POOL_MAX,
  applyInboundContext,
  currentSpeakerOf,
  withTurnSpeaker,
  openGuestTurnScope,
  setTurnAllowed,
  bumpEntryTurns,
  clearEntryFlowAllow,
  prepayEntryFlowAllow,
  consumeEntryFlowAllow,
  markEntryFlowArmed,
  clearEntryFlowArmed,
  takeEntryFlowArmed,
} from './session-service.js';

import { createSessionService } from './session-service.js';

/**
 * 兼容旧入口：返回 SessionService 实例（与 createSessionService 完全等价）。
 * 未注入 turnQueue 时服务内部自建一个；生产由 plugin.js 注入共享 TurnQueue 供 auth-flow /
 * turn-runtime / proactive 共用同一份队列与 pendingTurns 记账。
 *
 * @param {any} deps
 * @returns {any}
 */
export function createSession(deps) {
  return createSessionService(deps);
}
