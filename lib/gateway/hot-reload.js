/**
 * 配置热更新接线：cordis-plugin-loader 在 volatile 字段变化时就地更新引用并发
 * 'loader/volatile-update'；这里刷新 CONFIG、复核闸门、重排主动发言/废弃字段清理，
 * 只有「连接方式」变化才重启适配器。从 gateway/plugin.js 抽出（只搬不改）。
 */
import { describeError } from '../shared/errors.js';

/**
 * @param {{ runtime: any, host: any, state: any, stopAdapter: () => Promise<any>, spawnAdapter: () => void, scheduleProactive: () => void, scheduleStaleCleanup: (ms: number) => void, enforceGateEdit: () => Promise<any>, transportKey: (cfg: any) => string }} deps
 * @returns {{ onVolatileUpdate: () => void, lastTransport: () => string }}
 */
export function attachHotReload(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const { runtime, host, state, stopAdapter, spawnAdapter, scheduleProactive, scheduleStaleCleanup, enforceGateEdit, transportKey } = d;
  const log = runtime.log;
  const logError = runtime.error;
  let lastTransport = transportKey(runtime.config());
  const onVolatileUpdate = () => {
    try {
      runtime.refresh();
      void enforceGateEdit();
      scheduleProactive();
      scheduleStaleCleanup(300);
      const next = transportKey(runtime.config());
      if (next === lastTransport) return;
      lastTransport = next;
      log('连接配置已更新，重启适配器');
      // 等旧适配器真的退出再起新的：只隔 250ms 会让旧进程还在 graceMs 里（重复回合 / EADDRINUSE）。
      void stopAdapter().then(() => {
        state.restarts = 0;
        try { host.timeout(() => { spawnAdapter(); }, 250); } catch { /* 已卸载 */ }
      });
    } catch (error) {
      logError('应用设置变更失败：' + describeError(error));
    }
  };
  try {
    host.on('loader/volatile-update', onVolatileUpdate);
  } catch (error) {
    log('未能监听配置热更新（不影响运行）：' + describeError(error));
  }
  return { onVolatileUpdate, lastTransport: () => lastTransport };
}
