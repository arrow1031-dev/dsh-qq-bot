/**
 * 闸门区编辑控制器：跟踪 flowAuth 的「受保护面」内存基线，校验一次性动态码，
 * 不通过时回滚名单/开关/保护面，通过时清空一次性码（从 gateway/plugin.js L769-924 抽出）。
 */
import { decideGateEdit, securitySnapshot } from '../valve/tool/gate-guard.js';
import { matchNamespace } from '../valve/security/owner-settings.js';
import { describeError } from '../shared/errors.js';

/**
 * @param {{ runtime: any, host: any, log?: (line: string) => void, error?: (line: string) => void, now?: () => number }} deps
 */
export function createGateEdit(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const runtime = d.runtime;
  const host = d.host;
  const log = typeof d.log === 'function' ? d.log : () => {};
  const logError = typeof d.error === 'function' ? d.error : log;
  const now = typeof d.now === 'function' ? d.now : () => Date.now();
  const initial = runtime.config();
  // 「哪些工具需要动态码」这份名单本身也要受码保护（名单变了但码不对，回滚名单并清空码字段）。
  let lastGatedTools = Array.isArray(initial.flowAuth.gatedTools) ? initial.flowAuth.gatedTools.map((item) => String(item)) : [];
  let lastFlowEnabled = initial.flowAuth.enabled === true;
  // 保护闸门本身的字段（密钥/恢复码/试错上限/授权时长）同样要有内存基线：
  // 换掉 totpSecret 这一步不查码会让所有「改名单要码」变成「用攻击者的码验攻击者的锁」。
  let lastFlowSecurity = securitySnapshot(initial.flowAuth);
  // 闸门码的重放与失败锁定状态：flow-auth 那条路早就有，这条以前是纯无状态校验。
  const gateState = { lastCounter: undefined, fails: 0, lockedUntil: 0 };

  const writeSettingsPatch = async (patch) => {
    try {
      const settings = host.settings();
      if (settings === undefined || settings === null || typeof settings.describe !== 'function' || typeof settings.update !== 'function') {
        return { ok: false, error: '设置服务不可用' };
      }
      const descriptors = await settings.describe();
      const matched = matchNamespace(descriptors);
      if (matched.ok !== true) return { ok: false, error: matched.error };
      await settings.update(matched.descriptor.ns, patch, matched.descriptor.revision);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: describeError(error) };
    }
  };

  const enforceGateEdit = async () => {
    const cfg = runtime.config();
    const conf = (cfg.flowAuth !== undefined && cfg.flowAuth !== null) ? cfg.flowAuth : {};
    const next = Array.isArray(conf.gatedTools) ? conf.gatedTools.map((item) => String(item)) : [];
    const nextEnabled = conf.enabled === true;
    const decision = decideGateEdit({
      previousEnabled: lastFlowEnabled,
      nextEnabled,
      previous: lastGatedTools,
      next,
      previousSecurity: lastFlowSecurity,
      nextSecurity: securitySnapshot(conf),
      code: conf.gateEditCode,
      gateState,
      nowMs: now(),
    });
    if (decision.accept !== true) {
      // 关掉闸门与改名单一样要码：连开关一起回滚；回滚必须连保护面一起。
      const reverted = await writeSettingsPatch({
        flowAuth: Object.assign({}, lastFlowSecurity, {
          enabled: lastFlowEnabled,
          gatedTools: lastGatedTools,
          gateEditCode: '',
        }),
      });
      runtime.refresh();
      log('闸门名单改动被拒（' + decision.reason + '）：需要一次有效的 6 位动态码'
        + (reverted.ok === true ? '；已回滚' : '；回滚失败：' + reverted.error));
      return;
    }
    lastGatedTools = next;
    lastFlowEnabled = nextEnabled;
    lastFlowSecurity = securitySnapshot(conf);
    if (decision.clearCode !== true) return;
    // 码是改名单用的一次性凭据，不得留在配置里。
    const cleared = await writeSettingsPatch({ flowAuth: { gateEditCode: '' } });
    if (cleared.ok === true) runtime.refresh();
    else logError('清空闸门动态码失败：' + cleared.error);
  };

  return {
    enforceGateEdit,
    writeSettingsPatch,
    /** 诊断用快照（测试可读当前内存基线）。 */
    snapshot: () => ({ lastGatedTools: lastGatedTools.slice(), lastFlowEnabled, lastFlowSecurity, gateState: Object.assign({}, gateState) }),
  };
}
