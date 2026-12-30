/**
 * 阀门装配接线：从 gateway/plugin.js 抽出（只搬不改）。
 * 阀门按优先级成型：network(10) → security(20) → tool(30)；出网策略先就位，
 * 安全阀拿到配置与审计通道，工具阀再消费安全阀发出的授权。
 */
import { basename, dirname } from 'node:path';
import { assembleValves, describeAssembly } from '../assemble.js';
import { createStorage } from '../shared/storage.js';

/**
 * @param {{ runtime: any, state: any, flowAuditFile: string, flowRoot: string, storage?: any, log?: (line: string) => void, appendLog?: (line: string) => void, getRequestFlowAuth?: () => any }} deps
 */
export function createValveWiring(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const runtime = d.runtime;
  const state = d.state;
  const flowAuditFile = d.flowAuditFile;
  const flowRoot = d.flowRoot;
  const storage = (d.storage !== null && d.storage !== undefined && typeof d.storage.appendJsonl === 'function') ? d.storage : null;
  // 审计落盘统一走 StorageService：没有注入 storage 的老调用方（单测）按 flowAuditFile 所在目录包一个。
  const auditStore = storage !== null
    ? storage
    : (typeof flowAuditFile === 'string' && flowAuditFile !== ''
      ? createStorage({ rootSync: () => dirname(flowAuditFile) })
      : null);
  const auditTarget = storage !== null ? flowAuditFile : (auditStore === null ? '' : basename(flowAuditFile));
  const log = typeof d.log === 'function' ? d.log : () => {};
  const appendLog = typeof d.appendLog === 'function' ? d.appendLog : log;
  const flowEnabled = () => {
    const cfg = runtime.config();
    return cfg.flowAuth !== undefined && cfg.flowAuth !== null && cfg.flowAuth.enabled === true;
  };
  const valves = assembleValves({
    config: () => runtime.config(),
    audit: (line) => {
      log('流程授权审计 ' + JSON.stringify(line));
      try {
        if (auditStore !== null && auditTarget !== '') void auditStore.appendJsonl(auditTarget, line);
      } catch (error) { /* 审计写不进去不阻塞授权 */ }
    },
    flowRoot,
    flowEnabled,
    gatedTools: () => {
      const cfg = runtime.config();
      return (cfg.flowAuth === undefined || cfg.flowAuth === null || !Array.isArray(cfg.flowAuth.gatedTools)) ? [] : cfg.flowAuth.gatedTools;
    },
    proxy: () => {
      const cfg = runtime.config();
      return (cfg.webSearch === undefined || cfg.webSearch === null) ? '' : String(cfg.webSearch.proxy || '');
    },
    log: (line) => appendLog(String(line)),
  });
  appendLog(' ' + describeAssembly());
  const flowAuth = valves.security.flowAuth;
  const flowGate = /** @type {Record<string, any>} */ (valves.tool).gate;
  const flowStore = valves.security.flowStore;
  const flowAuthApi = {
    enabled: () => flowEnabled(),
    request: (purpose, entry, frame) => {
      const fn = typeof d.getRequestFlowAuth === 'function' ? d.getRequestFlowAuth() : null;
      return typeof fn === 'function' ? fn(purpose, entry, frame) : { ok: false, reason: 'unavailable' };
    },
    status: () => flowAuth.status(),
    active: () => state.flow.active,
  };
  return { valves, flowAuth, flowGate, flowStore, flowAuthApi, flowEnabled };
}
