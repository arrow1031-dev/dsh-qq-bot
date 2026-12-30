/**
 * HostServices：插件内唯一直接接触宿主 ctx 的适配层（服务定位 / 设置面板 / 审批通道 / 定时器 / 事件）。
 *
 * 只面向 DSH 0.4+：`ctx.get(name)` 是官方免注入读服务入口；单测 mock ctx 把服务挂在
 * `ctx.reflect.get` 上时统一回退到它（与拆分前 cleanupStaleConfig 的取法一致）。
 */
import { describeError } from '../shared/errors.js';
import { createLogger } from '../shared/logger.js';

/** 读宿主服务：先 ctx.get(name)，再 ctx.reflect.get(name)；都拿不到返回 undefined（不抛）。 */
export function readHostService(ctx, name) {
  if (ctx === null || ctx === undefined) return undefined;
  try {
    if (typeof ctx.get === 'function') {
      const found = ctx.get(name);
      if (found !== undefined && found !== null) return found;
    }
  } catch { /* 服务未就绪 */ }
  try {
    if (ctx.reflect !== undefined && ctx.reflect !== null && typeof ctx.reflect.get === 'function') {
      return ctx.reflect.get(name);
    }
  } catch { /* ignore */ }
  return undefined;
}

/**
 * @param {any} ctx 插件上下文
 * @param {{ logger?: any }} [options]
 */
export function createHostServices(ctx, options) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const logger = opts.logger !== undefined && opts.logger !== null ? opts.logger : createLogger();
  // 设置页归属只声明一次（重复调用是空操作）；dispose 时复位。
  let settingsConfigured = false;
  return {
    ctx,
    logger,
    get(name) { return readHostService(ctx, name); },
    settings() {
      try { return (typeof ctx.get === 'function') ? ctx.get('settings') : undefined; } catch (error) { return undefined; }
    },
    approval() { return readHostService(ctx, 'approval'); },
    workspaceRegistry() { return readHostService(ctx, 'workspaceRegistry'); },
    subprocess() { return ctx.subprocess; },
    fiber() { return ctx.fiber; },
    timeout(fn, ms) { return ctx.timeout(fn, ms); },
    on(event, handler, mode) { return ctx.on(event, handler, mode); },
    inject(names, callback) { return ctx.inject(names, callback); },
    effect(fn) { return ctx.effect(fn); },
    declareSettingsPanel() {
      // 本插件自带设置面板（入口：首页侧边栏「插件 → 已安装 → QQ 机器人」）。
      try {
        ctx.inject(['settings'], (child) => {
          child.effect(() => {
            if (settingsConfigured) return () => {};
            settingsConfigured = true;
            const dispose = child.settings.configure({ auto: false }, ctx.fiber);
            return () => { settingsConfigured = false; if (typeof dispose === 'function') dispose(); };
          });
        });
      } catch (error) {
        logger.log('未能声明设置页归属（不影响运行）：' + describeError(error));
      }
    },
  };
}

/**
 * 审批通道：把 dsh 自己的审批弹窗改投到 QQ 私聊（prepend + global 抢在宿主默认回答者之前）。
 * 只接管「属于本插件 QQ 会话」的 agent，别的（网页会话/子代理）一律 next() 交回宿主。
 */
export function attachApprovalChannel(host, deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const { getApproval, entryForAgent, approvalEnabledText, log, logError } = d;
  try {
    host.on('approval/request', (request, next) => {
      const approval = typeof getApproval === 'function' ? getApproval() : null;
      if (approval === null) return next();
      let record;
      try {
        record = entryForAgent(request.agent);
      } catch (error) {
        return next();
      }
      if (record === undefined || record === null) return next(); // 不是 QQ 会话 → 网页弹窗照旧
      const parked = approval.parkDsh(request);
      if (parked === null) return next(); // 卡发不出去/开关关了 → 交回宿主
      return parked;
    }, { global: true, prepend: true });
    log('QQ 审批通道已挂载：危险操作改在私聊点按钮（approval.enabled=' + String(approvalEnabledText) + '）');
  } catch (error) {
    logError('QQ 审批通道挂载失败（网页审批不受影响）：' + describeError(error));
  }
}

/**
 * 废弃配置字段清理调度：启动 1200ms 后跑一次、之后每次保存设置 300ms 后再跑一次；
 * 只有真的存在废弃键时才写盘（一次性，不会自激）。从 gateway/plugin.js 抽出（只搬不改）。
 */
export function createStaleCleanupScheduler(deps) {
  const { host, cleanup, logError } = deps;
  let pending = null;
  return function scheduleStaleCleanup(delay) {
    if (pending !== null) return;
    try {
      pending = host.timeout(() => {
        pending = null;
        // void 只吞 lint，不吞 rejection；这里漏了就会变成 unhandled rejection（Node 默认退出）。
        void cleanup().catch((error) => {
          logError('清理废弃配置失败：' + describeError(error));
        });
      }, delay);
    } catch (error) {
      pending = null;
    }
  };
}
