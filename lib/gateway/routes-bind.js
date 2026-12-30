/**
 * 扫码绑定的 HTTP 路由（挂在 DSH webServer 上，和设置页同源）。
 *
 * 两条：
 *   GET  /dsh-qq-bot/bind          读取绑定状态（waiting 时带二维码 URL；不返回任何密钥）
 *   POST /dsh-qq-bot/bind/refresh  重新生成二维码
 *
 * 设计要点（参照官方文档实现，风格按本仓库习惯）：
 *   - appSecret 只在 onCredentials 回调里经过一次，写进设置服务；HTTP 响应永远只有 appId；
 *   - 路由可用性由 webServer 服务决定：桌面/Web 都有具名路由能力，拿不到就静默跳过（手动填表单照旧）；
 *   - 声明式路由表（BIND_ROUTE_DEFS）+ route-kit 统一挂载：guard 强制注入（缺 guard 拒绝挂载）、
 *     方法校验与注册失败回滚由 HttpRouteRegistry 统一处理。
 */

export const BIND_STATE_PATH = '/dsh-qq-bot/bind';
export const BIND_REFRESH_PATH = '/dsh-qq-bot/bind/refresh';

import { json, mountRouteGroup } from './route-kit.js';

/** 声明式路由表（id / path / method；handler 在 registerBindRoutes 里按 path 绑定）。 */
export const BIND_ROUTE_DEFS = Object.freeze([
  { id: 'bind.state', path: BIND_STATE_PATH, method: 'GET', methodBody: { error: 'method not allowed' } },
  { id: 'bind.refresh', path: BIND_REFRESH_PATH, method: 'POST', methodBody: { error: 'method not allowed' } },
]);

export function registerBindRoutes(deps) {
  const webServer = (deps === undefined || deps === null) ? undefined : deps.webServer;
  const bind = (deps === undefined || deps === null) ? undefined : deps.bind;
  const boundAppId = (deps !== undefined && deps !== null && typeof deps.boundAppId === 'function') ? deps.boundAppId : () => '';
  const log = (deps !== undefined && deps !== null && typeof deps.log === 'function') ? deps.log : () => {};
  const handlers = {
    [BIND_STATE_PATH]: async (_req, res) => {
      json(res, 200, Object.assign({}, bind.state(), { appId: boundAppId() }));
    },
    [BIND_REFRESH_PATH]: async (_req, res) => {
      try {
        const next = await bind.refresh();
        json(res, 200, Object.assign({}, next, { appId: boundAppId() }));
      } catch (error) {
        json(res, 500, { phase: 'failed', error: String(error && error.message ? error.message : error) });
      }
    },
  };
  // 鉴权闸门由调用方注入（它需要 ctx 才能拿到 DSH 的浏览器 cookie 校验器，见 route-auth.js）。
  // fail-closed：缺 guard 一律拒绝挂载，绝不退回「默认放行」。
  return mountRouteGroup({
    webServer,
    guard: deps === undefined || deps === null ? undefined : deps.guard,
    log,
    missingServerError: 'webServer 服务不可用（扫码绑定按钮会退化为手动填表）',
    failureLogPrefix: '注册扫码绑定路由失败：',
    routes: BIND_ROUTE_DEFS.map((def) => Object.assign({}, def, { handler: handlers[def.path] })),
  });
}
