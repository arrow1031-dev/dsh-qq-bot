/**
 * 准入 stage 6：正文组装。
 * 无正文占位 → 单条长度上限截断 → accepted += 1。
 * 被引用正文不再拼进用户正文：改由 turn-runtime 在本回合经 agent/pre-step 动态上下文注入（quote-context.js）；
 * 宿主缺 pre-step 能力时 turn-runtime 自行回退内联。
 */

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
