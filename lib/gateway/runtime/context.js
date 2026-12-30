/**
 * RuntimeContext：插件配置（CONFIG）单一 owner + 热更新订阅 + 统一 logger/describeError。
 *
 * 以前 gateway/plugin.js 里用闭包 `let CONFIG` + 14 份 `getConfig: () => CONFIG` +
 * 14 份 `(line) => console.log(TAG + ' ' + line)` 把配置与日志缝进每个模块；P1-5 起
 * 由本服务统一持有：config() 现取当前配置、refresh() 重新解析 rawConfig、subscribe 监听变更。
 */
import { mergeConfig, plainConfig } from '../../config.js';
import { describeError } from '../../shared/errors.js';
import { createLogger } from '../../shared/logger.js';

/**
 * @param {{ rawConfig: any, defaults: any, tag?: string, sink?: (line: string) => void }} deps
 */
export function createRuntimeContext(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const rawConfig = d.rawConfig;
  const defaults = d.defaults;
  const logger = createLogger({ tag: d.tag, sink: d.sink });
  const resolve = () => {
    // DEFAULTS 打底，用户配置（rawConfig）覆盖。
    // rawConfig 已是 DSH 按 Config schema 求值后的结果（含 schema 默认值）；两边默认值同源（JSON），
    // 这里无需再处理顺序。
    const merged = mergeConfig(defaults, plainConfig(rawConfig ?? {}));
    // 设置页的 preset 下拉只列内置四个；自定义档位（如 qq）用 agentPresetCustom 填，非空时优先。
    const customPreset = (merged.agentPresetCustom === undefined || merged.agentPresetCustom === null)
      ? '' : String(merged.agentPresetCustom).trim();
    if (customPreset !== '') merged.agentPreset = customPreset;
    return merged;
  };
  let current = resolve();
  const listeners = new Set();
  const notify = () => {
    for (const fn of Array.from(listeners)) {
      try { fn(current); } catch (error) { logger.error('配置订阅回调失败：' + describeError(error)); }
    }
  };
  return {
    /** 当前生效配置（引用会随 refresh/set 整体替换，请每次现取）。 */
    config: () => current,
    /** 可直接作为各工厂的 `getConfig` 依赖传入。 */
    getConfig: () => current,
    /** 重新按 rawConfig 解析（设置保存 / 闸门回滚后调用）。 */
    resolve,
    refresh() { current = resolve(); notify(); return current; },
    /** 显式替换当前配置（routeGlue.setConfig 等入口）。 */
    set(next) { current = next; notify(); return current; },
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    logger,
    log: (line) => logger.log(line),
    error: (line) => logger.error(line),
    append: (line) => logger.append(line),
    describeError,
  };
}
