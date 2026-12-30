// 工具定义（从 lib/tools/index.js 的 registerTools 按工具拆出，只搬不改）。
import { resolveTargetAuthority } from '../../api/group-admin.js';
import { GROUP_ACTIONS, GROUP_ACTION_NAMES } from '../../api/group-actions.js';
import { currentSpeaker } from '../runtime.js';
import { resolveAdapterClient } from '../../gateway/adapter-client.js';

export function createQqgroupTool(env) {
  const { defineTool, cfg, state, entryForAgent, resolveAuthority, hasPerm, describeAuthority, groupInScope, permissionList } = env;
  const adapter = resolveAdapterClient(env);
  return defineTool({
      name: 'qqgroup',
      description: 'QQ 群管理／查询（动作按 OneBot 风格下发，由当前协议适配器翻译；QQ 官方 API 不支持群管理）。action 取值：' + GROUP_ACTION_NAMES.join(' | ') + '。'
        + '被问「这个群多少人」「他是不是管理员」「群名片是什么」这类事时直接查（group-info / member-list / member-info），不用等用户喊指令。'
        + '破坏性操作要求当前会话最近一条消息来自管理员白名单（或已打开 admin.allowConsole）。',
      parameters: {
        action: { type: 'string', description: '要执行的动作，见工具描述' },
        group_id: { type: 'string', description: '群号；留空则用当前会话所在的群' },
        user_id: { type: 'string', description: '目标成员 QQ 号' },
        duration: { type: 'number', description: '禁言秒数（mute；0 = 解禁，上限 43200）' },
        text: { type: 'string', description: 'set-card 的新名片 / rename 的新群名' },
        message_id: { type: 'number', description: 'recall 的消息 id' },
        enable: { type: 'boolean', description: 'whole-ban / set-admin 的开关' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        const admin = cfg().admin;
        if (admin.enabled !== true) return { ok: false, error: '管理功能未启用（admin.enabled=false）' };
        // 与 QQ 侧指令走同一套三路鉴权：静态名单 / 动态授权 / 本群身份。
        // 「说话人」来自本会话最近一条消息，所以群里普通成员无法靠一句话驱动管理动作。
        const entry = entryForAgent(exec.agent);
        const speaker = currentSpeaker(entry);
        if (speaker === null || speaker === undefined) {
          if (admin.allowConsole !== true) {
            return { ok: false, error: '未授权：无法确定调用者身份（非 QQ 会话）；确需从控制台调用请打开 admin.allowConsole' };
          }
        }
        const authority = (speaker === null || speaker === undefined)
          ? { tier: 'owner', owner: true, userId: 'console', groupId: null, perms: new Set(permissionList), sources: ['控制台(allowConsole)'] }
          : await resolveAuthority(speaker.userId, speaker.groupId);

        const action = typeof args.action === 'string' ? args.action : '';
        const groupId = (args.group_id === undefined || args.group_id === null || String(args.group_id) === '')
          ? (entry !== null && entry.groupId !== null ? entry.groupId : null)
          : String(args.group_id);
        const uid = (args.user_id === undefined || args.user_id === null || String(args.user_id) === '') ? null : String(args.user_id);
        const dur = Math.min(Math.max(0, Math.round(Number(args.duration === undefined ? 600 : args.duration))), 43200);
        const want = args.enable !== false;

        // 跨群防护：动作目标是群 B、说话人在群 A 时，权限必须按**目标群**重算。
        // 默认 manageGroups / group.allow 为空让 groupInScope 对所有群为真，
        // 少了这一步就是「A 群管理员一句话把 B 群全员禁言」。
        const targetAuthority = await resolveTargetAuthority(authority, speaker, groupId, resolveAuthority);

        const def = GROUP_ACTIONS[action];
        if (def === undefined) {
          return { ok: false, error: '未知 action：' + JSON.stringify(action), available: GROUP_ACTION_NAMES.slice() };
        }
        const needed = def.permission;
        if (hasPerm(targetAuthority, needed) !== true) {
          return { ok: false, error: '缺少权限：' + needed + '｜' + describeAuthority(targetAuthority) };
        }

        const plan = def.build({
          groupId,
          uid,
          durationSec: dur,
          text: args.text,
          enable: want,
          messageId: args.message_id,
        });
        if (plan === null) return { ok: false, error: '缺少必要参数（group_id / user_id / text / message_id）' };
        if (groupId !== null && !groupInScope(groupId)) return { ok: false, error: '群 ' + groupId + ' 不在可管理范围内' };
        // 撤回要绑定群：delete_msg 只认 message_id，不按群隔离，能删到别的群的消息。
        if (action === 'recall') {
          const looked = await adapter.getMessage({ message_id: Number(plan.params.message_id) }, 8000);
          const msgGroup = (looked !== null && looked !== undefined && looked.ok === true && looked.data
            && looked.data.group_id !== undefined && looked.data.group_id !== null) ? String(looked.data.group_id) : '';
          if (msgGroup === '' || msgGroup !== String(groupId)) {
            return { ok: false, error: '只能撤回本群消息（目标消息不在群 ' + String(groupId) + '）' };
          }
        }
        if (admin.dryRun === true) return { ok: true, dryRun: true, wouldRun: plan };

        state.stats.admin += 1;
        const result = await adapter.call(plan.action, plan.params);
        return {
          ok: result.ok === true,
          action: plan.action,
          error: result.ok === true ? null : String(result.error === undefined ? '未知错误' : result.error),
          data: result.data === undefined ? null : result.data,
        };
      },
  });
}
