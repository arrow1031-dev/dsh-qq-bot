/**
 * 准入 stage 4：命令前缀剥离 + 点名判定（@bot / 回复 bot / 前缀指令）。
 * - 回帖（reply_to）在 botReply 开启时查被引用发送者是否 bot 自己；
 * - 点名判定只认「at 段」（frame.mentions），无该字段时退化成「@数字 + 数字边界」保守匹配。
 */
export function createMentionStage(deps) {
  const { getConfig, getState, isReplyToSelf } = deps;
  return async function mentionStage(_rt, input) {
    const frame = input.frame;
    const isGroup = input.isGroup;
    const policy = input.policy;
    let text = typeof frame.text === 'string' ? frame.text : '';
    // 命令前缀（如 /ai）：命中视同点名，豁免 requireAt。
    let prefixHit = false;
    if (getConfig().commandPrefix !== '') {
      if (!text.startsWith(getConfig().commandPrefix)) { getState().stats.skipped += 1; return 'skip'; }
      text = text.slice(getConfig().commandPrefix.length).trim();
      prefixHit = true;
    }
    // 被回复（引用）了 bot 消息：视同 @ 处理（群聊 + 开关开启时）。
    let repliedToBot = false;
    if (!prefixHit && isGroup && getConfig().reply.botReply === true
      && frame.reply_to !== null && frame.reply_to !== undefined) {
      repliedToBot = await isReplyToSelf(frame);
    }
    let botMentioned = repliedToBot || prefixHit;
    let mentionHit = false;
    if (isGroup && policy.requireAt === true && !prefixHit) {
      const mentions = Array.isArray(frame.mentions) ? frame.mentions.map((qq) => String(qq)) : null;
      const mention = input.selfId === null ? null : '@' + input.selfId;
      const mentionPattern = mention === null ? null : mention.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?!\\d)';
      const atMe = (mentions !== null && input.selfId !== null)
        ? mentions.includes(input.selfId)
        : (mentionPattern === null ? text.includes('@') : new RegExp(mentionPattern).test(text));
      if (atMe === true) {
        if (mentionPattern !== null) text = text.replace(new RegExp(mentionPattern, 'g'), ' ').trim();
        botMentioned = true;
        mentionHit = true;
      } else if (!repliedToBot) { getState().stats.skipped += 1; return 'skip'; }
    }
    // 例外：回复了 bot 但正文 @ 的是别人（剥离 @bot 后仍有 @）—— 不强制引用回复。
    if (repliedToBot && !mentionHit && /@/.test(text)) botMentioned = false;
    input.text = text;
    input.prefixHit = prefixHit;
    input.repliedToBot = repliedToBot;
    input.botMentioned = botMentioned;
    input.mentionHit = mentionHit;
    return 'continue';
  };
}
