/**
 * 准入 stage 3：指令拦截（群管理 / /model / /auth / /flow）。
 * 实际解析与执行在 commands-registry.js（统一注册）；这里只调用注册表并把它当成一道 stage。
 */
export function createCommandsStage(deps) {
  const { commandRegistry } = deps;
  return async function commandsStage(rt, input) {
    if (commandRegistry === null || commandRegistry === undefined) return 'continue';
    const handled = await commandRegistry.dispatch(input.frame, input, rt);
    return handled === true ? 'handled' : 'continue';
  };
}
