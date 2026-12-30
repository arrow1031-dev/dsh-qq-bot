// 工具定义（从 lib/tools/index.js 的 registerTools 按工具拆出，只搬不改）。
import { flowReasonZh } from '../../gateway/commands.js';

export function createQqAuthTool(env) {
  const { defineTool, entryForAgent, flowAuthApi, ownerPrivateGate } = env;
  return defineTool({
      name: 'qqauth',
      description: '流程授权（私聊 6 位动态码）管理。action="request"：请主人私聊回一次动态码（子代理 / 队友 / 工作流被拦下时调它）；'
        + 'action="status"：看开关、待授权数量与活动流程；action="enroll"：只回一条「去服务器跑 CLI」的指引，'
        + '密钥本身不经 QQ（防止聊天记录泄露就等于拿到授权）。只有拥有者本人在私聊里能调用。',
      parameters: {
        action: { type: 'string', description: 'request | status | enroll' },
        purpose: { type: 'string', description: 'request 用：一句话说明要跑什么（会出现在私聊提示里）' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        const action = (args !== null && args !== undefined && typeof args.action === 'string') ? args.action : '';
        const entry = entryForAgent(exec !== null && exec !== undefined ? exec.agent : null);
        const blocked = ownerPrivateGate(entry);
        if (blocked !== '') return { ok: false, error: blocked };
        if (flowAuthApi === undefined || flowAuthApi === null) return { ok: false, error: '流程授权未初始化' };
        if (action === 'status') {
          return {
            ok: true,
            enabled: flowAuthApi.enabled() === true,
            active: flowAuthApi.active(),
            counters: flowAuthApi.status(),
          };
        }
        if (action === 'request') {
          if (flowAuthApi.enabled() !== true) return { ok: false, error: '流程授权没有开启（设置页 → 高级 → 流程授权）' };
          const purpose = (args !== null && args !== undefined && typeof args.purpose === 'string') ? args.purpose : '';
          const result = await flowAuthApi.request(purpose, entry, entry === null ? null : entry.currentFrame);
          if (result.ok !== true) return { ok: false, reason: result.reason, error: '申请被拒：' + flowReasonZh(result.reason) };
          return { ok: true, hint: '已在主人私聊里发起授权请求；主人回 /auth 动态码后，重试刚才被拦下的工具即可（一次一用）。' };
        }
        if (action === 'enroll') {
          // 密钥绝不从聊天通道出去：动态码是「持有即可放行」，密钥一旦过 QQ 就等于泄露，撤回也追不回。
          return {
            ok: false,
            error: '密钥不经 QQ 导入：在服务器上跑 node lib/valve/security/totp-cli.mjs enroll，它会直接打印二维码，用认证器 App 扫码离线绑定（或把 secret 粘进设置页）',
          };
        }
        return { ok: false, error: '未知 action ' + JSON.stringify(action) };
      },
  });
}
