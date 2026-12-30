/**
 * 准入 stage 6：正文组装。
 * 无正文占位 → 被引用正文单行化拼到正文前（防注入，限额预算）→ 单条长度上限截断 → accepted += 1。
 */
import { readReplyContext, composeQuotedReply } from '../reply-context.js';

export function createComposeStage(deps) {
  const { getState, inboundMaxChars } = deps;
  return async function composeStage(_rt, input) {
    const frame = input.frame;
    let text = input.text;
    if (text === '' && !(typeof frame.images === 'number' && frame.images > 0)) {
      if (input.botMentioned !== true) { getState().stats.skipped += 1; return 'skip'; }
      text = '（本条消息只有 @，没有文字也没有图片。如果对方紧接着发了图片或文字，' +
        '用 qq_history 看最近几条再回答，别凭空猜。）';
    }
    text = composeQuotedReply(readReplyContext(frame), text, inboundMaxChars());
    const inboundCap = inboundMaxChars();
    if (text.length > inboundCap) {
      const original = text.length;
      const suffix = '\n…（消息过长，已截断：原文 ' + original + ' 字，只处理前 ' + inboundCap + ' 字）';
      const keep = Math.max(0, inboundCap - suffix.length);
      text = text.slice(0, keep) + suffix;
    }
    input.text = text;
    getState().stats.accepted += 1;
    return 'continue';
  };
}
