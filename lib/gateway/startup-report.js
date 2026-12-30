/**
 * 启动自检日志：模型接口探测 / 流程授权状态 / 启动横幅。从 gateway/plugin.js 抽出（只搬不改）。
 */
export function reportStartup(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const { runtime, modelRouter, flowEnabled, wsInfo, redactUrl, describeError } = d;
  const rootOf = (d.storage !== null && d.storage !== undefined && typeof d.storage.root === 'function')
    ? () => d.storage.root()
    : (typeof d.qqMsgRootSync === 'function' ? d.qqMsgRootSync : () => '');
  const cfg = runtime.config();
  // 启动时把模型接口探出来：用户一眼看到 /model 走的是哪条路（native / 只读 / 无）。
  try {
    const modelKind = modelRouter.detect().kind;
    runtime.log('模型接口：' + (modelKind === 'agent-default-model' ? 'DSH 原生 agentDefaultModel（可切换）'
      : modelKind === 'llm-readonly' ? 'DSH llm（只读列举）' : '未检测到（/model 只能记录偏好）'));
  } catch (error) { runtime.log('模型接口探测失败（忽略）：' + describeError(error)); }
  // 启动时把授权闸门状态写进日志：开了但没配密钥属于「开了却不生效」，必须一眼看见。
  if (flowEnabled()) {
    const secretReady = String((cfg.flowAuth && cfg.flowAuth.totpSecret) || '').trim() !== '';
    runtime.log('流程授权已开启：' + (secretReady ? '密钥已配置' : '⚠️ 还没配 TOTP 密钥（node lib/valve/security/totp-cli.mjs enroll）')
      + ' | 需要授权的工具=' + ((Array.isArray(cfg.flowAuth.gatedTools) ? cfg.flowAuth.gatedTools.join(',') : '') || '（空）')
      + ' | 产物投递=' + String((cfg.flow && cfg.flow.deliver) || 'private'));
  }
  runtime.log('启动中：' + (cfg.protocol !== 'onebot11' ? cfg.protocol + ' / ' : '') + cfg.mode + ' 模式'
    // wsUrl 可能带 ?access_token=（USAGE.md 明确支持这种写法），进日志前必须脱敏。
    + (cfg.mode === 'reverse' ? ' listen=' + cfg.onebot.listen : ' ws=' + redactUrl(cfg.onebot.wsUrl))
    + ' | 群=' + (cfg.group.enabled ? (cfg.group.requireAt ? '仅@' : '全部') : '关')
    + ' | 私聊=' + (cfg.private.enabled ? '开' : '关')
    + ' | 工作区=' + rootOf()
    + (wsInfo.id !== null ? ' | 分组=QQ_msg（已注册）' : ' | 分组=不可用（会话回退 cwd）'));
}
