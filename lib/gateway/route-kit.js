/**
 * HTTP 路由公共工具：统一 JSON 响应与鉴权闸门判定。
 *
 * 4 个 routes-*.js 以前各自复制一份 json() 与 guard 兜底（缺 guard 曾默认放行）。
 * 现在统一走这里：guard 必须由调用方注入，缺失时 resolveGuard 返回 null、路由拒绝挂载
 * （fail-closed）；handler 第一行统一 requireGuard。
 */

/** 统一的 JSON 响应：不缓存（设置/绑定状态要能立刻看到）。 */
export function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

/** 缺 guard 时的统一拒绝文案（测试与挂载日志都认这句）。 */
export const MISSING_GUARD_ERROR = '缺少鉴权闸门 guard，拒绝挂载路由（fail-closed）';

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
