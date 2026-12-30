/**
 * HTTP 路由公共工具：统一 JSON 响应、鉴权闸门判定与声明式路由注册（HttpRouteRegistry）。
 *
 * 4 个 routes-*.js 以前各自复制一份 json() / guard 兜底（缺 guard 曾默认放行）/ 注册-失败回滚逻辑。
 * 现在统一走这里：
 *   - guard 必须由调用方注入，缺失时 resolveGuard 返回 null、路由拒绝挂载（fail-closed）；
 *   - handler 由 guardedRouteHandler 统一包一层：第一行 requireGuard，再按声明校验 HTTP 方法，
 *     最后才进入业务（405 响应体与各路由原有文案一致）；
 *   - createHttpRouteRegistry 按声明表（id/path/method/handler）逐条注册，失败回滚已注册的，
 *     返回 disposer（逆序注销）；list() 给出可诊断的路由表。
 */

/** 统一的 JSON 响应：不缓存（设置/绑定状态要能立刻看到）。 */
export function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

/** 缺 guard 时的统一拒绝文案（测试与挂载日志都认这句）。 */
export const MISSING_GUARD_ERROR = '缺少鉴权闸门 guard，拒绝挂载路由（fail-closed）';

/** 405 默认响应体（bind 路由另有自定义 methodBody）。 */
export const METHOD_NOT_ALLOWED_BODY = Object.freeze({ ok: false, error: 'method not allowed' });

/** 从 deps 取鉴权闸门：必须是函数，否则返回 null（调用方必须拒绝挂载）。 */
export function resolveGuard(deps) {
  return (deps !== undefined && deps !== null && typeof deps.guard === 'function') ? deps.guard : null;
}

/** handler 第一行：guard 缺失或返回非 true 都不进入业务（401/拒绝响应由 guard 负责写）。 */
export function requireGuard(guard, req, res, peer) {
  if (typeof guard !== 'function') {
    json(res, 500, { ok: false, error: '缺少鉴权闸门 guard（fail-closed）' });
    return false;
  }
  return guard(req, res, peer) === true;
}

/**
 * 把一条路由的业务 handler 包上 guard + 声明式方法校验。
 * 路由表里的 method 是声明（GET/POST）；不匹配时回 405（响应体沿用该路由原本文案）。
 */
export function guardedRouteHandler(guard, route) {
  const method = (typeof route.method === 'string' && route.method !== '') ? route.method : '';
  const methodBody = (route.methodBody !== undefined && route.methodBody !== null) ? route.methodBody : METHOD_NOT_ALLOWED_BODY;
  const handler = route.handler;
  return async function routeHandler(req, res, peer) {
    if (requireGuard(guard, req, res, peer) !== true) return;
    if (method !== '' && req.method !== method) {
      json(res, 405, methodBody);
      return;
    }
    return handler(req, res, peer);
  };
}

/** 读取 POST JSON body（上限默认 8KB，别让人往这里灌大包）。 */
export async function readJsonBody(req, maxBytes = 8 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw === '') return {};
  const parsed = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求体必须是 JSON 对象');
  return parsed;
}

/**
 * HttpRouteRegistry：声明式 HTTP 路由注册 + disposer。
 *
 * @param {{
 *   webServer?: any,
 *   guard?: any,
 *   routes?: Array<{ id?: string, path: string, method?: string, methodBody?: any, handler: (req: any, res: any, peer?: any) => any }>,
 *   log?: (line: string) => void,
 *   missingServerError?: string,
 *   failureLogPrefix?: string,
 *   errorPrefix?: string,
 * }} options
 */
export function createHttpRouteRegistry(options) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const webServer = opts.webServer;
  const guard = resolveGuard({ guard: opts.guard });
  const log = (typeof opts.log === 'function') ? opts.log : () => {};
  const missingServerError = (typeof opts.missingServerError === 'string' && opts.missingServerError !== '')
    ? opts.missingServerError : 'webServer 服务不可用';
  const failureLogPrefix = (typeof opts.failureLogPrefix === 'string' && opts.failureLogPrefix !== '')
    ? opts.failureLogPrefix : '注册路由失败：';
  const errorPrefix = (typeof opts.errorPrefix === 'string' && opts.errorPrefix !== '')
    ? opts.errorPrefix : '注册路由失败：';
  /** @type {Array<any>} */
  const entries = [];
  if (Array.isArray(opts.routes)) entries.push(...opts.routes);
  /** @type {Array<{ id: string, path: string, method: string }>} */
  const mounted = [];
  let disposed = false;
  let unregisters = [];

  /** 声明一条/多条路由（必须在 mount 之前）。 */
  function define(routes) {
    if (Array.isArray(routes)) entries.push(...routes);
    else if (routes !== null && typeof routes === 'object') entries.push(routes);
    return api;
  }
  /** 声明一条路由（链式便捷入口；同 define([route])）。 */
  function registerRoute(route) {
    return define(route);
  }

  /** 路由表（诊断/文档/测试用）：id / path / method / guardRequired。 */
  function list() {
    return entries.map((route, index) => ({
      id: (typeof route.id === 'string' && route.id !== '') ? route.id : ('route-' + String(index)),
      path: route.path,
      method: (typeof route.method === 'string' && route.method !== '') ? route.method : 'GET',
      guardRequired: true,
    }));
  }

  /**
   * 挂载全部路由。guard 缺失或 webServer 不可用返回 { ok:false, error } 且不挂任何一条；
   * 某条 register 失败时回滚已注册的并返回错误（ok:false）。成功返回 { ok:true, unregister }。
   */
  function mount() {
    if (guard === null) {
      return { ok: false, error: MISSING_GUARD_ERROR, unregister: () => {} };
    }
    if (webServer === null || webServer === undefined || typeof webServer.register !== 'function') {
      return { ok: false, error: missingServerError, unregister: () => {} };
    }
    const registered = [];
    try {
      for (const route of entries) {
        const handler = guardedRouteHandler(guard, route);
        const unregister = webServer.register({ kind: 'exact', path: route.path, handler });
        registered.push(unregister);
        mounted.push({
          id: (typeof route.id === 'string' && route.id !== '') ? route.id : route.path,
          path: route.path,
          method: (typeof route.method === 'string' && route.method !== '') ? route.method : 'GET',
        });
      }
    } catch (error) {
      for (const dispose of registered) { try { dispose(); } catch { /* 已卸 */ } }
      const message = String(error && error.message ? error.message : error);
      log(failureLogPrefix + message);
      return { ok: false, error: errorPrefix + message, unregister: () => {} };
    }
    unregisters = registered;
    return {
      ok: true,
      unregister: () => {
        if (disposed === true) return;
        disposed = true;
        // 逆序注销：后挂的先拆
        for (let index = unregisters.length - 1; index >= 0; index -= 1) {
          try { unregisters[index](); } catch { /* 已卸 */ }
        }
        unregisters = [];
        mounted.length = 0;
      },
    };
  }

  const api = {
    define, registerRoute, list, mount,
    mounted: () => mounted.map((item) => Object.assign({}, item)),
    hasGuard: () => guard !== null,
  };
  return api;
}

/**
 * 挂载一组声明式路由的便捷入口（各 routes-*.js 用）。
 * 返回 { ok, error?, unregister }，与旧 registerXxxRoutes 返回形状一致。
 */
export function mountRouteGroup(options) {
  const registry = createHttpRouteRegistry(options);
  return registry.mount();
}
