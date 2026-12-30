/**
 * 准入 stage 2：策略闸门。
 * 顺序即安全契约：群/私聊开关 → 忽略自己发的 → 没有拥有者 fail-closed →
 * 群/私聊白名单（必须排在所有处理之前，2026-10-28 审计 A2）→ 偷表情包（排在 requireAt 前）。
 */
export function createPolicyStage(deps) {
  const { getState, ownerQq, warnOwnerMissingOnce, allowlistOk, sendReply, scheduleStickerCollect } = deps;
  return async function policyStage(_rt, input) {
    const frame = input.frame;
    const policy = input.policy;
    const isGroup = input.isGroup;
    const chatId = input.chatId;
    if (policy.enabled !== true) { getState().stats.skipped += 1; return 'skip'; }
    const selfId = (frame.self_id === null || frame.self_id === undefined) ? null : String(frame.self_id);
    if (selfId !== null && String(frame.user_id) === selfId) { getState().stats.skipped += 1; return 'skip'; }
    // 默认准入是 fail-closed（#27）：没有拥有者就**不驱动任何会话**。
    if (ownerQq() === '') {
      getState().stats.skipped += 1;
      warnOwnerMissingOnce();
      if (isGroup !== true) {
        sendReply(frame, '还没配置拥有者，我不会驱动会话。请到「插件 → 已安装 → QQ 机器人 → 基本 → 拥有者账号」填上你自己的账号后重试（OneBot 协议填 QQ 号，QQ 官方协议填 OpenID）。');
      }
      return 'skip';
    }
    // 白名单必须排在**所有**处理之前。
    if (!allowlistOk(policy.allow, chatId)) { getState().stats.skipped += 1; return 'skip'; }
    // 偷表情包（issue #97）：必须排在 requireAt 闸门之前、白名单之后。只看消息段元数据，不调模型。
    if (typeof scheduleStickerCollect === 'function') scheduleStickerCollect(frame);
    return 'continue';
  };
}
