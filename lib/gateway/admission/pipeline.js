/**
 * 入站准入管线（InboundPipeline）：把原 acceptMessage 前半段（去重 → 策略 → 指令 → 点名 →
 * 引用上下文 → 正文组装）拆成有序 stage 数组，逐个执行直到 skip / handled。
 *
 * 语义与拆分前逐条对齐（每个 stage 的注释里保留了原顺序/安全理由）；acceptMessage 只负责
 * 建 input、跑管线并做会话路由/顺序锁/鉴权/限流/入队。
 */
import { createDedupeStage } from './dedupe.js';
import { createPolicyStage } from './policy.js';
import { createCommandsStage } from './commands.js';
import { createMentionStage } from './mention.js';
import { createReplyContextStage } from './reply-context.js';
import { createComposeStage } from './compose.js';

/**
 * @param {any} deps 运行时依赖（getConfig/getState/... 与 commandRegistry）
 * @returns {{ run: (frame: any) => Promise<{ action: string, input: any }>, stages: any[] }}
 */
export function createAdmissionPipeline(deps) {
  const stages = [
    createDedupeStage(deps),
    createPolicyStage(deps),
    createCommandsStage(deps),
    createMentionStage(deps),
    createReplyContextStage(deps),
    createComposeStage(deps),
  ];

  /**
   * 跑完整条管线；每个 stage 返回 'skip' / 'handled' / 'continue'。
   * input 上会累积 text / botMentioned / prefixHit / mentionHit / repliedToBot。
   */
  async function run(frame) {
    const isGroup = frame.message_type === 'group';
    const policy = isGroup ? deps.getConfig().group : deps.getConfig().private;
    const chatId = isGroup ? frame.group_id : frame.user_id;
    const selfId = frame.self_id === null || frame.self_id === undefined ? null : String(frame.self_id);
    const input = {
      frame, isGroup, chatId, policy, selfId,
      text: typeof frame.text === 'string' ? frame.text : '',
      prefixHit: false, repliedToBot: false, botMentioned: false, mentionHit: false,
    };
    for (const stage of stages) {
      const verdict = await stage(deps, input);
      if (verdict === 'skip' || verdict === 'handled') return { action: verdict, input };
    }
    return { action: 'continue', input };
  }

  return { run, stages };
}
