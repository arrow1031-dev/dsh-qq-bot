/**
 * 命令注册表（CommandRegistry，P1-4）：把准入阶段拦截的指令统一注册成有序的
 * { id, match, run } 处理器，按注册顺序逐个尝试，命中即 handled。
 *
 * 目前登记：
 *   - admin：群管理指令（/help /whoami /mute …），只认群聊、不要求 @，由 api/group-admin.js 执行；
 *   - model：/model 查看与切换（仅拥有者，解析走 session/model-router.js 的 parseModelCommand）；
 *   - auth ：/auth 动态码（仅启用流程授权 + 拥有者私聊，flowInterceptKind 判定）；
 *   - flow ：/flow 流程脚本管理（同上）。
 * 行为与错误文案与拆分前 acceptMessage 内联代码逐项一致。
 */
export function createCommandRegistry(deps) {
  const { getConfig, adminApi, parseModelCommand, stripInvisible, flowInterceptKind, handleAuthMessage, handleFlowCommand, handleModelCommand, sendReply } = deps;
  /** @type {Array<{ id: string, match: (frame: any, input: any) => boolean, run: (frame: any, input: any) => Promise<boolean> }>} */
  const commands = [];

  commands.push({
    id: 'admin',
    match: (_frame, input) => input.isGroup === true,
    async run(frame) {
      const handled = await adminApi.handleAdminCommand(frame, typeof frame.text === 'string' ? frame.text : '');
      return handled === true;
    },
  });

  commands.push({
    id: 'model',
    match: (frame) => adminApi.isOwner(frame.user_id) === true,
    async run(frame) {
      // 群里被 @ 时文本前面会带 "@qq "，指令前也可能有空格——统一交给 parseModelCommand 剥。
      const parsedModel = parseModelCommand(stripInvisible(frame.text), String(getConfig().admin.prefix || '/'));
      if (parsedModel === null) return false;
      const chatKey = frame.message_type === 'group' ? 'g' + String(frame.group_id) : 'p' + String(frame.user_id);
      sendReply(frame, await handleModelCommand(parsedModel.rest, chatKey), true);
      return true;
    },
  });

  commands.push({
    id: 'auth',
    match: (frame, input) => flowKindOf(frame, input) === 'auth',
    async run(frame, input) {
      // 判定与解析必须用同一份文本：只剥一次，否则零宽串会被「拦下来但解析失败」，消息人间蒸发。
      await handleAuthMessage(frame, input.flowText);
      return true;
    },
  });

  commands.push({
    id: 'flow',
    match: (frame, input) => flowKindOf(frame, input) === 'flow',
    async run(frame, input) {
      await handleFlowCommand(frame, input.flowText);
      return true;
    },
  });

  function flowKindOf(frame, input) {
    const flowInterceptOn = getConfig().flowAuth !== undefined && getConfig().flowAuth !== null && getConfig().flowAuth.enabled === true;
    if ('flowText' in input && input.flowText !== undefined) {
      // 复用已算好的 flowText（同一份文本）。
    } else {
      input.flowText = stripInvisible(frame.text);
    }
    if ('flowKind' in input) return input.flowKind;
    input.flowKind = flowInterceptOn === true
      ? flowInterceptKind({ isGroup: input.isGroup, isOwner: adminApi.isOwner(frame.user_id), text: input.flowText })
      : null;
    return input.flowKind;
  }

  /**
   * 按注册顺序尝试匹配；命中即执行并返回 true（handled）。未命中返回 false。
   * 注意：match 可能有副作用（写入 input.flowText/flowKind），与旧内联代码的计算顺序一致。
   */
  async function dispatch(frame, input) {
    for (const command of commands) {
      if (command.match(frame, input) !== true) continue;
      const handled = await command.run(frame, input);
      if (handled === true) return true;
    }
    return false;
  }

  return Object.freeze({ commands, dispatch, register: (command) => { commands.push(command); } });
}
