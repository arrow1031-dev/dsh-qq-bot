#!/usr/bin/env node
/**
 * HTTP 路由统一挂载自测：`node test-gateway-routes.mjs`
 *
 * 守的是 gateway/index.js 的两件事：
 *   1. ROUTE_MOUNTS + mountHttpRoutes：缺依赖就跳过、注册失败回滚并记 skipped、
 *      卸载按注册逆序、日志说清挂了哪些/哪些没挂；
 *   2. mountRoutesWhenReady：等 webServer（webCtx.webServer 或 get('webServer')）、
 *      effect 返回 disposer 时逆序注销、入口不可用只降级不抛。
 * 同时真调几条已挂路由的 handler，确认鉴权闸门在 handler 第一行生效。
 */
import { mountHttpRoutes, mountRoutesWhenReady } from '../lib/gateway/index.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

function makeWebServer(options = {}) {
  const routes = new Map();
  const removed = [];
  const registered = [];
  return {
    routes,
    removed,
    registered,
    register(entry) {
      if (typeof options.reject === 'function' && options.reject(entry) === true) throw new Error('register rejected');
      routes.set(entry.path, entry);
      registered.push(entry.path);
      return () => { routes.delete(entry.path); removed.push(entry.path); };
    },
  };
}

function makeRes() {
  const out = { status: 0, headers: null, body: '', ended: false };
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers; },
    end(body) { out.body = body === undefined ? '' : String(body); out.ended = true; },
  };
}

function makeReq(method, body) {
  const req = { method, headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }, body: body === undefined ? '' : body };
  req[Symbol.asyncIterator] = async function* () { if (req.body !== '') yield Buffer.from(req.body); };
  return req;
}

const denyUnlessPeer = (req, res, peer) => {
  if (peer === undefined || peer === null) { res.writeHead(401, { 'content-type': 'text/plain' }); res.end('denied'); return false; }
  return true;
};

function fullDeps(overrides = {}) {
  const webServer = overrides.webServer === undefined ? makeWebServer() : overrides.webServer;
  const bind = {
    state: () => ({ phase: 'idle' }),
    refresh: async () => ({ phase: 'waiting', url: 'https://q.example/scan' }),
  };
  const sticker = {
    status: async () => ({ total: 3, series: ['猫'] }),
    startRebuild: (opts) => ({ started: true, tag: opts.tag === true }),
  };
  return Object.assign({
    webServer,
    bind,
    sticker,
    guard: denyUnlessPeer,
    boundAppId: () => 'APP123',
    update: { check: async () => ({ hasUpdate: false, current: '0.15.0' }) },
    listSearchBackends: () => [{ id: 'dsh-qq-bot-free' }, { id: 'provA' }],
    qqMsgRootSync: () => '/fake/QQ_msg',
    log: () => {},
  }, overrides.deps || {});
}

console.log('1. 缺依赖的组被跳过，其余照常挂载与逆序卸载');
{
  const logs = [];
  const onlyWeb = makeWebServer();
  // P0-3 起路由 guard 强制注入（缺 guard 拒绝挂载）：本用例只验证缺 bind/sticker 依赖时的跳过行为，故显式传入 guard。
  const result = mountHttpRoutes({ webServer: onlyWeb, guard: denyUnlessPeer, log: (line) => logs.push(line) });
  check('只有 webServer 时 bind 与 sticker 因缺依赖跳过', result.mounted.slice().sort().join(',') === 'defaults,settings' && result.skipped.map((s) => s.id).sort().join(',') === 'bind,sticker', JSON.stringify(result));
  check('缺依赖的 error 写清缺哪个键', result.skipped.find((s) => s.id === 'bind').error.includes('缺少依赖：bind') && result.skipped.find((s) => s.id === 'sticker').error.includes('缺少依赖：sticker'), JSON.stringify(result.skipped));
  check('ok=false 表示有路由没挂上', result.ok === false);
  check('实际注册了 defaults 与 settings 两条', onlyWeb.routes.has('/dsh-qq-bot/defaults') && onlyWeb.routes.has('/dsh-qq-bot/settings') && onlyWeb.routes.size === 2, JSON.stringify([...onlyWeb.routes.keys()]));
  check('日志写明未挂载与已挂载', logs.some((l) => l.includes('路由 bind 未挂载')) && logs.some((l) => l.includes('已挂载路由：defaults, settings')), JSON.stringify(logs));
  result.unregister();
  check('unregister 按注册逆序注销', onlyWeb.routes.size === 0 && JSON.stringify(onlyWeb.removed) === JSON.stringify(['/dsh-qq-bot/settings', '/dsh-qq-bot/defaults']), JSON.stringify(onlyWeb.removed));
}

console.log('2. 全部依赖齐：四组六条路由全部挂上');
{
  const deps = fullDeps();
  const result = mountHttpRoutes(deps);
  check('四组均 mounted 且 ok=true', result.ok === true && result.skipped.length === 0 && result.mounted.join(',') === 'bind,defaults,settings,sticker', JSON.stringify(result.mounted));
  const paths = [...deps.webServer.routes.keys()].sort();
  const expected = ['/dsh-qq-bot/bind', '/dsh-qq-bot/bind/refresh', '/dsh-qq-bot/defaults', '/dsh-qq-bot/settings', '/dsh-qq-bot/sticker', '/dsh-qq-bot/sticker/rebuild'];
  check('共注册六条路由且路径正确', JSON.stringify(paths) === JSON.stringify(expected), JSON.stringify(paths));
  check('路由条目都是 exact 具名路由', [...deps.webServer.routes.values()].every((r) => r.kind === 'exact' && typeof r.handler === 'function'));

  console.log('2.1 鉴权闸门在 handler 第一行生效');
  {
    const settingsHandler = deps.webServer.routes.get('/dsh-qq-bot/settings').handler;
    const res401 = makeRes();
    await settingsHandler(makeReq('GET'), res401, undefined);
    check('无 Peer 请求被闸门拦下（401，不返回模板）', res401.out.status === 401 && res401.out.body === 'denied', JSON.stringify(res401.out));
    const resOk = makeRes();
    await settingsHandler(makeReq('GET'), resOk, { id: 'peer-1' });
    const json = JSON.parse(resOk.out.body);
    check('有 Peer 请求放行并返回模板', resOk.out.status === 200 && json.ok === true && Array.isArray(json.fields) && json.fields.length > 0 && Array.isArray(json.tabs));
    check('模板携带 update 与 searchOrder.backends', json.update && json.update.hasUpdate === false && json.searchOrder && Array.isArray(json.searchOrder.backends) && json.searchOrder.backends.length === 2, JSON.stringify(json.searchOrder && json.searchOrder.backends));
    check('模板携带保护面字段名清单', Array.isArray(json.gateSecurityFields) && json.gateSecurityFields.length > 0);
    const res405 = makeRes();
    await settingsHandler(makeReq('POST'), res405, { id: 'peer-1' });
    check('非 GET 请求回 405', res405.out.status === 405 && JSON.parse(res405.out.body).error === 'method not allowed', res405.out.body);
  }

  console.log('2.2 绑定 / 默认值 / 表情包路由行为');
  {
    const bindHandler = deps.webServer.routes.get('/dsh-qq-bot/bind').handler;
    const resBind = makeRes();
    await bindHandler(makeReq('GET'), resBind, { id: 'peer-1' });
    const bindJson = JSON.parse(resBind.out.body);
    check('绑定状态路由返回 phase 与脱敏 appId', resBind.out.status === 200 && bindJson.phase === 'idle' && bindJson.appId === 'APP123', resBind.out.body);
    const refreshHandler = deps.webServer.routes.get('/dsh-qq-bot/bind/refresh').handler;
    const resRefresh = makeRes();
    await refreshHandler(makeReq('POST'), resRefresh, { id: 'peer-1' });
    check('刷新绑定路由返回 waiting 状态', resRefresh.out.status === 200 && JSON.parse(resRefresh.out.body).phase === 'waiting', resRefresh.out.body);

    const defaultsHandler = deps.webServer.routes.get('/dsh-qq-bot/defaults').handler;
    const resDefaults = makeRes();
    await defaultsHandler(makeReq('GET'), resDefaults, { id: 'peer-1' });
    const defaultsJson = JSON.parse(resDefaults.out.body);
    check('默认值路由只回 ok + defaults', resDefaults.out.status === 200 && defaultsJson.ok === true && typeof defaultsJson.defaults === 'object' && defaultsJson.defaults !== null);

    const stickerHandler = deps.webServer.routes.get('/dsh-qq-bot/sticker').handler;
    const resSticker = makeRes();
    await stickerHandler(makeReq('GET'), resSticker, { id: 'peer-1' });
    const stickerJson = JSON.parse(resSticker.out.body);
    check('表情包状态路由拼上 root 与 status', resSticker.out.status === 200 && stickerJson.ok === true && stickerJson.root === '/fake/QQ_msg' && stickerJson.total === 3, resSticker.out.body);
    const rebuildHandler = deps.webServer.routes.get('/dsh-qq-bot/sticker/rebuild').handler;
    const resRebuild = makeRes();
    await rebuildHandler(makeReq('POST', '{"mode":"index"}'), resRebuild, { id: 'peer-1' });
    const rebuildJson = JSON.parse(resRebuild.out.body);
    check('重建路由按 mode=index 启动（tag=false）', resRebuild.out.status === 200 && rebuildJson.ok === true && rebuildJson.started === true && rebuildJson.tag === false, resRebuild.out.body);
    const resBadMode = makeRes();
    await rebuildHandler(makeReq('POST', '{"mode":"bogus"}'), resBadMode, { id: 'peer-1' });
    check('非法 mode 回 400', resBadMode.out.status === 400 && JSON.parse(resBadMode.out.body).ok === false, resBadMode.out.body);
  }
}

console.log('3. 注册失败回滚 + webServer 不可用');
{
  const rejecting = makeWebServer({ reject: (entry) => entry.path === '/dsh-qq-bot/bind/refresh' });
  const deps = fullDeps({ webServer: rejecting });
  const result = mountHttpRoutes(deps);
  const bindSkip = result.skipped.find((s) => s.id === 'bind');
  check('bind 组注册失败进 skipped 且带错误', bindSkip !== undefined && bindSkip.error.includes('注册路由失败'), JSON.stringify(result.skipped));
  check('bind 组已注册的第一条被回滚掉', rejecting.routes.has('/dsh-qq-bot/bind') === false);
  check('其余三组仍然挂上', result.mounted.join(',') === 'defaults,settings,sticker' && result.ok === false, JSON.stringify(result.mounted));

  const broken = mountHttpRoutes(fullDeps({ webServer: {} }));
  check('webServer 缺 register 时四组全部跳过而不抛', broken.ok === false && broken.mounted.length === 0 && broken.skipped.length === 4 && broken.skipped.every((s) => s.error.includes('webServer 服务不可用')), JSON.stringify(broken.skipped));
  check('缺 webServer 的 skipped 原因写明缺依赖', mountHttpRoutes({}).skipped.every((s) => s.error.includes('缺少依赖：webServer')));
}

console.log('4. mountRoutesWhenReady：等 webServer、effect 注销、失败降级');
{
  const webServer = makeWebServer();
  let disposer = null;
  const injectCalls = [];
  const seenServices = [];
  const ctx = {
    inject(names, callback) {
      injectCalls.push(names);
      callback({
        webServer,
        effect(fn) { disposer = fn(); return () => {}; },
      });
    },
  };
  const out = mountRoutesWhenReady(ctx, (service) => { seenServices.push(service); return fullDeps({ webServer: service }); }, () => {});
  check('注入声明只有 webServer 且立即挂载成功', JSON.stringify(injectCalls) === JSON.stringify([['webServer']]) && out.ok === true && seenServices.length === 1 && seenServices[0] === webServer);
  check('mountRoutesWhenReady 把 webServer 服务交给 buildDeps', webServer.routes.size === 6 && webServer.routes.has('/dsh-qq-bot/settings'));
  check('effect 返回 disposer 并注销全部路由', typeof disposer === 'function');
  disposer();
  check('调用 disposer 后路由全部卸下', webServer.routes.size === 0);

  const fallbackServer = makeWebServer();
  let injectedCb = null;
  const ctxGet = { inject(names, cb) { injectedCb = cb; } };
  const ok2 = mountRoutesWhenReady(ctxGet, (service) => fullDeps({ webServer: service }), () => {});
  check('inject 回调延迟执行时先返回 ok=true', ok2.ok === true && injectedCb !== null);
  injectedCb({
    get: (name) => (name === 'webServer' ? fallbackServer : undefined),
    effect(fn) { fn(); return () => {}; },
  });
  check('webCtx 无 webServer 属性时回退 get(webServer)', fallbackServer.routes.size === 6, String(fallbackServer.routes.size));

  const logs = [];
  const throwing = mountRoutesWhenReady({ inject() { throw new Error('ctx 不活跃'); } }, () => ({}), (line) => logs.push(line));
  check('inject 抛错时降级返回 ok=false 并记日志', throwing.ok === false && throwing.error.includes('ctx 不活跃') && logs.some((l) => l.includes('路由挂载入口不可用')), JSON.stringify({ throwing, logs }));
  const noInject = mountRoutesWhenReady({}, () => ({}));
  check('ctx 没有 inject 时同样降级不抛', noInject.ok === false && String(noInject.error).length > 0, JSON.stringify(noInject));
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
