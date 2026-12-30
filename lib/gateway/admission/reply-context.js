/**
 * 准入 stage 5：拉取被引用消息的上下文（图片 + 正文）。
 * 只在真正会触发回合时（botMentioned）调一次；查不到就静默放弃。
 */
export function createReplyContextStage(deps) {
  const { TAG, sessionApi, describeError } = deps;
  const log = (typeof deps !== 'undefined' && deps !== null && typeof deps.log === 'function') ? deps.log : (line) => console.log(TAG + ' ' + line);
  return async function replyContextStage(_rt, input) {
    const frame = input.frame;
    if (handledReply(input, frame) !== true) return 'continue';
    try {
      if (sessionApi !== null && sessionApi !== undefined && typeof sessionApi.collectReplyContext === 'function') {
        await sessionApi.collectReplyContext(frame);
      }
    } catch (error) {
      log('收集被回复上下文失败（忽略）：' + describeError(error));
    }
    return 'continue';
  };
}
function handledReply(input, frame) {
  return frame.reply_to !== null && frame.reply_to !== undefined && input.botMentioned === true;
}
