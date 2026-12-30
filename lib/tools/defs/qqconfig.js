// 工具定义（从 lib/tools/index.js 的 registerTools 按工具拆出，只搬不改）。
import { checkCaller } from '../../valve/security/owner-settings.js';

export function createQqconfigTool(env) {
  const { defineTool, getConfig, entryForAgent, ownerSettings } = env;
  return defineTool({
      name: 'qqconfig',
      description: '【仅拥有者私聊可用】修改本插件的运行时设置。'
        + '主人问「现在某个设置是多少 / 开没开」时先 action="show" 看当前值再答，别猜。'
        + 'action="show" 列出可改项和当前值；action="propose" 预约一次改动（path + value，只校验不写盘，返回一次性 token 和改动预览）；'
        + 'action="apply" 凭 token 真正落盘（走 DSH 设置服务，自动热重载）；action="cancel" 撤销预约。'
        + '安全策略：只有拥有者本人在私聊里能调用；密钥、连接参数、拥有者名单等敏感项一律拒绝；'
        + 'propose 的 token 5 分钟内一次性有效，期间设置被别处改过就作废。',
      parameters: {
        action: { type: 'string', description: 'show | propose | apply | cancel' },
        path: { type: 'string', description: 'propose 用：设置路径，如 group.allow、proactive.enabled、proactive.groups' },
        value: { type: 'string', description: 'propose 用：新值。布尔写 true/false；整数直接写数字；QQ 号列表写 ["123456789","987654321"] 或逗号分隔；时段写 ["23:00-08:00"]；文本直接写' },
        token: { type: 'string', description: 'apply / cancel 用：propose 返回的确认码' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        const action = (args !== null && args !== undefined && typeof args.action === 'string') ? args.action : '';
        const entry = entryForAgent(exec !== null && exec !== undefined ? exec.agent : null);
        const gate = checkCaller(getConfig(), entry);
        if (gate.ok !== true) return { ok: false, code: gate.code, error: gate.error };
        if (ownerSettings === undefined || ownerSettings === null) {
          return { ok: false, error: '设置通道未初始化' };
        }
        if (action === 'show') return await ownerSettings.show(gate.ownerId);
        if (action === 'cancel') return ownerSettings.cancel(gate.ownerId, args.token);
        if (action === 'apply') return await ownerSettings.apply(gate.ownerId, args.token);
        if (action === 'propose') {
          const rawValue = args.value;
          let value = rawValue;
          if (typeof rawValue === 'string') {
            const trimmed = rawValue.trim();
            if (trimmed.startsWith('[') || trimmed.startsWith('{') || trimmed.startsWith('"')) {
              try { value = JSON.parse(trimmed); } catch (error) { value = rawValue; }
            }
          }
          return await ownerSettings.propose(gate.ownerId, args.path, value);
        }
        return { ok: false, error: '未知 action ' + JSON.stringify(action) };
      },
  });
}
