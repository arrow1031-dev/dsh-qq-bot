/**
 * 工作区服务：QQ_msg 全局工作区 + 每会话独立工作区（flowAuth 产物归属）的注册与缓存。
 * 从 gateway/plugin.js 抽出（只搬不改）：workspaceRegistry 的读取统一经 HostServices。
 */
import { promises as fsPromises } from 'node:fs';
import { describeError } from '../shared/errors.js';

/**
 * @param {{ host: any, sessionWorkdir: (id: string) => string, qqMsgRootSync?: () => string, storage?: any, logger?: any }} deps
 */
export function createWorkspaceService(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const host = d.host;
  const sessionWorkdir = d.sessionWorkdir;
  const storage = (d.storage !== null && d.storage !== undefined && typeof d.storage.ensureDir === 'function') ? d.storage : null;
  const qqMsgRootSync = (d.storage !== null && d.storage !== undefined && typeof d.storage.rootSync === 'function')
    ? () => d.storage.rootSync()
    : d.qqMsgRootSync;
  const logger = d.logger;
  // 已解析/注册的 QQ_msg 工作区（DSH workspace 分组）；id 为 null 表示该 DSH 无 workspace 服务，回退 cwd。
  let qqWorkspaceValue = null;

  /** 流程授权开启时给每个会话一个独立工作区（QQ_msg/<sessionId>）：产物要按会话归属，共用根分不出是谁写的。 */
  async function ensureSessionWorkspace(sessionId) {
    const dir = sessionWorkdir(sessionId);
    try {
      if (storage !== null) await storage.ensureDir(dir);
      else await fsPromises.mkdir(dir, { recursive: true });
    }
    catch (error) { logger.error('会话目录建不出来（产物投递会拿不到文件）：' + describeError(error)); }
    let id = null;
    try {
      const reg = host.workspaceRegistry();
      if (reg && typeof reg.resolveByPath === 'function' && typeof reg.create === 'function') {
        let ws = await reg.resolveByPath(dir);
        if (ws === undefined || ws === null) ws = await reg.create(dir, 'QQ 会话 ' + sessionId);
        id = (ws && typeof ws.id === 'string' && ws.id !== '') ? ws.id : null;
      }
    } catch (error) { logger.error('会话工作区分组不可用（回退 cwd 方式）：' + describeError(error)); }
    return { id, path: dir };
  }

  // 确保 QQ_msg 已注册为 DSH workspace（Web UI 侧栏的「分组」）。
  // 服务缺失时返回 { id: null } —— 自动回退 cwd 方式（不分组，不影响收发）。
  async function ensureQqMsgWorkspace() {
    if (qqWorkspaceValue !== null) return qqWorkspaceValue;
    const root = qqMsgRootSync();
    let id = null;
    try {
      const reg = host.workspaceRegistry();
      if (reg && typeof reg.resolveByPath === 'function' && typeof reg.create === 'function') {
        let ws = await reg.resolveByPath(root);
        if (ws === undefined || ws === null) ws = await reg.create(root, 'QQ 消息');
        id = (ws && typeof ws.id === 'string' && ws.id !== '') ? ws.id : null;
      }
    } catch (error) {
      logger.error('工作区分组不可用（回退 cwd 方式）：' + describeError(error));
    }
    qqWorkspaceValue = { id, path: root };
    return qqWorkspaceValue;
  }

  return {
    ensureQqMsgWorkspace,
    ensureSessionWorkspace,
    reset() { qqWorkspaceValue = null; },
  };
}
