/**
 * 通知回合接线（P1-2 的装配从 gateway/plugin.js 抽出，只搬不改）：
 * 动态加载可选宿主 @deepseek-ai/dsh-llm（解析不到退回 notice-service 本地等价实现），
 * 构造 NoticeKinds → SessionNoticeService → TurnRunner。
 */
import { createNoticeKinds } from '../session/notice-kinds.js';
import { createSessionNoticeService } from '../session/notice-service.js';
import { createTurnRunner } from './turn-runner.js';

/**
 * @param {{ TAG: string, runtime: any, getState: () => any, describeError: (e: any) => string, sessionApi: any, turnQueue: any, outbound: any, runTurn: any, summarizeTurnReason: any, cleanupImageCache?: any }} deps
 */
export async function createNoticeStack(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const { TAG, runtime, getState, describeError, sessionApi, turnQueue, outbound, runTurn, summarizeTurnReason, cleanupImageCache } = d;
  const log = runtime.log;
  const getConfig = runtime.getConfig;
  let hostCreateUserMessage;
  let hostBoundContextSummary;
  try {
    const llmModuleId = '@deepseek-ai/dsh-llm';
    const llmModule = await import(llmModuleId);
    if (llmModule !== null && typeof llmModule.createUserMessage === 'function') hostCreateUserMessage = llmModule.createUserMessage;
    if (llmModule !== null && typeof llmModule.boundContextSummary === 'function') hostBoundContextSummary = llmModule.boundContextSummary;
  } catch { /* 没有该包：用本地等价实现 */ }
  const noticeKinds = createNoticeKinds();
  const noticeService = createSessionNoticeService({
    getConfig,
    getState,
    kinds: noticeKinds,
    ...(hostCreateUserMessage === undefined ? {} : { createUserMessage: hostCreateUserMessage }),
    ...(hostBoundContextSummary === undefined ? {} : { boundContextSummary: hostBoundContextSummary }),
    log,
  });
  const turnRunner = createTurnRunner({
    TAG,
    getConfig,
    getState,
    describeError,
    log,
    logError: runtime.error,
    sessionApi,
    turnQueue,
    noticeService,
    outbound,
    runTurn,
    summarizeTurnReason,
    cleanupImageCache,
  });
  return { noticeService, turnRunner };
}
