/**
 * 本插件 HTTP 路由的鉴权闸门（DSH 0.4-only）。
 *
 * 为什么需要它：插件用 `webServer.register` 挂的具名路由由宿主先做准入（默认 `auth: 'required'`），
 * 准入通过后 WebServer 把认证后的 Peer 作为 handler 的第三个参数传进来
 * （`dsh-host-webserver` 的 `responder.handler(req, res, admission.peer)`）。
 * 这本身是 DSH 的设计——具名路由交给插件自己负责——所以插件以前一条都没管，后果是：
 *   - `/dsh-qq-bot/bind` 在扫码等待期会把**可用的登录 URL** 原样交给任何能连到这个端口的人；
 *   - `POST /dsh-qq-bot/bind/refresh` 谁都能调，可以反复重启绑定流程做 DoS；
 *   - 设置页模板与默认值对未登录者可见（不含密钥，但没必要公开）。
 *
 * 怎么验：
 *   - 只面向 DSH 0.4.0+：具名路由默认 `auth: 'required'`，WebServer 先在鉴权层准入，
 *     放行后把认证后的 Peer 作为 handler 的第三个参数传进来；**拿到 Peer 就表示宿主已认证**。
 *     旧版本 `connection.browserAuth.isAuthenticated` 在 0.2.2-rc.2 已移除，不再做任何回退。
 *   - 额外做同源校验（Origin / Referer 与 Host 不一致就拒）：浏览器发起的跨站请求挡在
 *     最前面，与宿主的认证互补。两者都不带时（curl）交给宿主 Peer 判定。
 *
 * 降级策略（重要）：
 *   - **fail-closed**：拿不到 Peer（handler 没收到宿主准入的 Peer，或有人绕过宿主直接调 guard）
 *     → 一律 401 并告警一次，绝不静默放行。
 *   - 能拿到 Peer 就结合同源校验放行；跨站 Origin/Referer 一律 401。
 */

/** 与 DSH 自己回的那句保持一致，便于排障时一眼认出是「没登录」而不是「插件坏了」。 */
const UNAUTHORIZED_TEXT = 'dsh web authentication required; reopen the URL printed by dsh web.\n';

function deny(res) {
  try {
    res.writeHead(401, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' });
    res.end(UNAUTHORIZED_TEXT);
  } catch { /* 响应已经发出去 */ }
}

/** Origin / Referer（带了的那些）必须与 Host 同源；都没带视为「不是浏览器跨站请求」。 */
function sameOrigin(req) {
  const headers = (req !== null && req !== undefined && req.headers !== null && req.headers !== undefined) ? req.headers : {};
  const host = String(headers.host === undefined || headers.host === null ? '' : headers.host);
  if (host === '') return false;
  const check = (raw) => {
    if (raw === undefined || raw === null || raw === '') return true;
    const text = String(raw);
    if (text === 'null') return false;
    try { return new URL(text).host === host; } catch { return false; }
  };
  return check(headers.origin) === true && check(headers.referer) === true;
}

/**
 * 造一个 `(req, res, peer) => boolean` 的闸门：true = 放行，false = 已经回了 401。
 *
 * @param {Record<string, any>} ctx 插件上下文（保留参数位；0.4-only 下不再读取 browserAuth）
 * @param {(line: string) => void} [log]
 * @returns {(req: any, res: any, peer?: any) => boolean}
 */
export function createRouteGuard(ctx, log) {
  const say = (typeof log === 'function') ? log : () => {};
  let warned = false;

  return (req, res, peer) => {
    if (sameOrigin(req) !== true) { deny(res); return false; }
    // DSH 0.4：WebServer 的 auth: 'required' 已完成准入，并把 Peer 作为第三个参数传给 handler。
    // 拿到 Peer 即放行；拿不到就是没经过宿主准入 → fail-closed，绝不退回旧 browserAuth 或放行。
    if (peer !== undefined && peer !== null) return true;
    deny(res);
    if (warned !== true) {
      warned = true;
      say('具名路由 handler 没有收到宿主准入的 Peer，已拒绝请求（fail-closed；需 DSH 0.4+ 的 auth: required 准入）');
    }
    return false;
  };
}
