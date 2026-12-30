#!/usr/bin/env node
/**
 * HttpRouteRegistry 单测（P2-2）：node test/test-route-registry.mjs
 *
 * 守的是 lib/gateway/route-kit.js 的声明式路由注册与 4 个 routes-*.js 的路由表：
 *   - 声明式路由表（BIND/DEFAULTS/SETTINGS/STICKER_ROUTE_DEFS）覆盖 6 条路径与 HTTP 方法；
 *   - guard 强制注入 / fail-closed（缺 guard 拒绝挂载、handler 首行 requireGuard 由注册表统一包）；
 *   - 方法校验 405 响应体沿用各路由原文案；
 *   - 注册失败回滚已注册路由并记日志；disposer 逆序注销且幂等；
 *   - readJsonBody 的解析/上限/错误文案。
 */
import {
  createHttpRouteRegistry, mountRouteGroup, guardedRouteHandler, readJsonBody,
  json, resolveGuard, requireGuard, MISSING_GUARD_ERROR, METHOD_NOT_ALLOWED_BODY,
} from '../lib/gateway/route-kit.js';
import {
  BIND_STATE_PATH, BIND_REFRESH_PATH, BIND_ROUTE_DEFS, registerBindRoutes,
} from '../lib/gateway/routes-bind.js';
import { DEFAULTS_PATH, DEFAULTS_ROUTE_DEFS, registerDefaultsRoutes } from '../lib/gateway/routes-defaults.js';
import { SETTINGS_PATH, SETTINGS_ROUTE_DEFS, registerSettingsRoutes } from '../lib/gateway/routes-settings.js';
import { STICKER_STATE_PATH, STICKER_REBUILD_PATH, STICKER_ROUTE_DEFS, registerStickerRoutes } from '../lib/gateway/routes-sticker.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const jsonOf = (v) => JSON.stringify(v);
const makeRes = () => {
  const out = { status: 0, headers: null, body: '', ended: false };
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers; },
    end(body) { out.body = body === undefined ? '' : String(body); out.ended = true; },
  };
};
const makeReq = (method, body) => {
  const req = { method, headers: {} };
  req[Symbol.asyncIterator] = async function* () { if (body !== undefined && body !== '') yield Buffer.from(body); };
  return req;
};
const makeWebServer = (rejectPath = '') => {
  const routes = new Map();
  const order = [];
  const removed = [];
  return {
    routes,
    order,
    removed,
    register(entry) {
      if (rejectPath !== '' && entry.path === rejectPath) throw new Error('register rejected');
      routes.set(entry.path, entry);
      order.push(entry.path);
      return () => { routes.delete(entry.path); removed.push(entry.path); };
    },
  };
};

console.log('1. 声明式路由表：4 组 6 条路径与方法');
{
  const all = [...BIND_ROUTE_DEFS, ...DEFAULTS_ROUTE_DEFS, ...SETTINGS_ROUTE_DEFS, ...STICKER_ROUTE_DEFS];
  check('共 6 条声明且都有 id/path/method', all.length === 6 && all.every((def) => typeof def.id === 'string' && def.id !== '' && typeof def.path === 'string' && typeof def.method === 'string'));
  const pairs = all.map((def) => def.method + ' ' + def.path).sort();
  const expected = [
    'GET ' + BIND_STATE_PATH, 'POST ' + BIND_REFRESH_PATH,
    'GET ' + DEFAULTS_PATH, 'GET ' + SETTINGS_PATH,
    'GET ' + STICKER_STATE_PATH, 'POST ' + STICKER_REBUILD_PATH,
  ].sort();
  check('路径与方法与既有 6 条路由一致', jsonOf(pairs) === jsonOf(expected), jsonOf(pairs));
  check('bind 两条声明自定义 methodBody（与其它路由的 405 文案不同）',
    BIND_ROUTE_DEFS.every((def) => def.methodBody !== undefined && def.methodBody.error === 'method not allowed' && def.methodBody.ok === undefined)
      && DEFAULTS_ROUTE_DEFS[0].methodBody === undefined);
}

console.log('\n2. createHttpRouteRegistry：guard 缺失拒绝挂载（fail-closed）');
{
  const server = makeWebServer();
  const registry = createHttpRouteRegistry({
    webServer: server,
    guard: 'not-a-function',
    routes: [{ id: 'demo', path: '/demo', method: 'GET', handler: () => {} }],
  });
  const result = registry.mount();
  check('guard 非函数：hasGuard=false 且拒绝挂载并返回 MISSING_GUARD_ERROR',
    registry.hasGuard() === false && result.ok === false && result.error === MISSING_GUARD_ERROR);
  check('拒绝挂载时一个路由都没注册', server.order.length === 0 && server.routes.size === 0);
  check('list() 声明 guardRequired=true 与方法元数据',
    registry.list().length === 1 && registry.list()[0].guardRequired === true && registry.list()[0].method === 'GET'
      && registry.list()[0].path === '/demo');
  check('现有 route-kit 导出保持（json/requireGuard/resolveGuard/METHOD_NOT_ALLOWED_BODY）',
    typeof json === 'function' && resolveGuard({ guard: () => true }) !== null && requireGuard(() => true, {}, makeRes()) === true
      && METHOD_NOT_ALLOWED_BODY.ok === false && METHOD_NOT_ALLOWED_BODY.error === 'method not allowed');
  const chainServer = makeWebServer();
  const chain = createHttpRouteRegistry({ webServer: chainServer, guard: () => true });
  const chainReturned = chain.registerRoute({ id: 'chain', path: '/chain', method: 'GET', handler: (_req, res) => json(res, 200, { ok: true }) });
  check('registerRoute 链式声明并挂载（guard 仍强制通过注册表）',
    chainReturned === chain && chain.mount().ok === true && chainServer.routes.has('/chain') && chain.list().length === 1);
}

console.log('\n3. 挂载、guard 包装、方法校验、disposer');
{
  const server = makeWebServer();
  const businessCalls = [];
  const guardCalls = [];
  const peer = { id: 'peer-1' };
  const guard = (req, res, gotPeer) => {
    guardCalls.push({ method: req.method, peer: gotPeer });
    if (gotPeer === undefined) { res.writeHead(401, { 'content-type': 'text/plain' }); res.end('denied'); return false; }
    return true;
  };
  const registry = createHttpRouteRegistry({
    webServer: server,
    guard,
    log: () => {},
    routes: [
      { id: 'one', path: '/one', method: 'GET', handler: async (req, res, p) => { businessCalls.push({ path: '/one', peer: p }); json(res, 200, { ok: true }); } },
      { id: 'two', path: '/two', method: 'POST', methodBody: { error: 'custom 405' }, handler: async (_req, res) => { businessCalls.push({ path: '/two' }); json(res, 200, { ok: true }); } },
    ],
  });
  const mounted = registry.mount();
  check('mount 成功并注册两条路由（exact 具名路由）',
    mounted.ok === true && server.routes.size === 2
      && [...server.routes.values()].every((route) => route.kind === 'exact' && typeof route.handler === 'function'));
  check('mounted()/list() 记录实际挂载项', registry.mounted().length === 2 && registry.list().length === 2);
  const oneHandler = server.routes.get('/one').handler;
  const r401 = makeRes();
  await oneHandler(makeReq('GET'), r401, undefined);
  check('无 Peer：guard 拒绝（401）且业务不执行', r401.out.status === 401 && r401.out.body === 'denied' && businessCalls.length === 0);
  const rOk = makeRes();
  await oneHandler(makeReq('GET'), rOk, peer);
  check('有 Peer + 方法匹配：放行业务并原样传入 peer 与 req/res',
    rOk.out.status === 200 && JSON.parse(rOk.out.body).ok === true
      && businessCalls.length === 1 && businessCalls[0].peer === peer && guardCalls[guardCalls.length - 1].peer === peer);
  check('guard 每次请求只调用一次（由包装统一调用）', guardCalls.length === 2, String(guardCalls.length));
  const r405 = makeRes();
  await oneHandler(makeReq('POST'), r405, peer);
  check('方法不匹配：回 405 + 默认响应体，业务不执行',
    r405.out.status === 405 && jsonOf(JSON.parse(r405.out.body)) === jsonOf(METHOD_NOT_ALLOWED_BODY) && businessCalls.length === 1,
    r405.out.body);
  const twoHandler = server.routes.get('/two').handler;
  const r405Custom = makeRes();
  await twoHandler(makeReq('GET'), r405Custom, peer);
  check('声明式自定义 methodBody 生效（bind 类路由文案）',
    r405Custom.out.status === 405 && jsonOf(JSON.parse(r405Custom.out.body)) === jsonOf({ error: 'custom 405' }), r405Custom.out.body);
  const rPost = makeRes();
  await twoHandler(makeReq('POST'), rPost, peer);
  check('POST 匹配 /two 方法并执行', rPost.out.status === 200 && businessCalls.length === 2);

  mounted.unregister();
  check('disposer 逆序注销全部路由', server.routes.size === 0 && jsonOf(server.removed) === jsonOf(['/two', '/one']), jsonOf(server.removed));
  check('disposer 幂等', (() => { mounted.unregister(); return server.removed.length === 2; })());
  check('注销后 mounted() 清空', registry.mounted().length === 0);
}

console.log('\n4. 注册失败回滚与 webServer 不可用');
{
  const server = makeWebServer('/b');
  const logs = [];
  const registry = createHttpRouteRegistry({
    webServer: server,
    guard: () => true,
    log: (line) => logs.push(line),
    failureLogPrefix: '注册测试路由失败：',
    routes: [
      { id: 'a', path: '/a', handler: () => {} },
      { id: 'b', path: '/b', handler: () => {} },
    ],
  });
  const failed = registry.mount();
  check('第二条注册失败：返回 ok=false 且 error 带「注册路由失败」前缀',
    failed.ok === false && String(failed.error).includes('注册路由失败') && failed.error.includes('register rejected'), String(failed.error));
  check('失败后已注册的第一条被回滚', server.routes.size === 0 && server.routes.has('/a') === false);
  check('失败日志写清前缀与原因', logs.some((line) => line.includes('注册测试路由失败：register rejected')), jsonOf(logs));
  const noServer = createHttpRouteRegistry({ webServer: {}, guard: () => true, routes: [{ path: '/x', handler: () => {} }] });
  const missing = noServer.mount();
  check('webServer 缺 register：返回默认「webServer 服务不可用」', missing.ok === false && missing.error === 'webServer 服务不可用');
  const customMissing = mountRouteGroup({
    webServer: undefined, guard: () => true,
    missingServerError: 'webServer 服务不可用（自定义降级说明）',
    routes: [{ path: '/y', handler: () => {} }],
  });
  check('missingServerError 可定制（各路由文件各自的降级文案）',
    customMissing.ok === false && customMissing.error === 'webServer 服务不可用（自定义降级说明）');
  const noop = createHttpRouteRegistry({}).mount();
  check('缺 webServer 且缺 guard 时先判 guard（fail-closed 优先）',
    noop.ok === false && noop.error === MISSING_GUARD_ERROR);
}

console.log('\n5. 4 个 routes-*.js 走统一注册：行为与旧文案保持');
{
  // defaults：GET 200 / POST 405 / guard 传给 handler / 缺 guard & 缺 webServer 的文案
  {
    const server = makeWebServer();
    const seen = [];
    const mounted = registerDefaultsRoutes({ webServer: server, guard: (req, res, peer) => { seen.push(peer); return true; } });
    check('defaults 路由挂载成功', mounted.ok === true && server.routes.has(DEFAULTS_PATH));
    const peer = { id: 'p' };
    const rGet = makeRes();
    await server.routes.get(DEFAULTS_PATH).handler(makeReq('GET'), rGet, peer);
    const body = JSON.parse(rGet.out.body);
    check('defaults GET 返回 ok + defaults 且 peer 传给 guard',
      rGet.out.status === 200 && body.ok === true && body.defaults !== null && seen[0] === peer);
    const rPost = makeRes();
    await server.routes.get(DEFAULTS_PATH).handler(makeReq('POST'), rPost, peer);
    check('defaults POST → 405 {ok:false,error:method not allowed}',
      rPost.out.status === 405 && jsonOf(JSON.parse(rPost.out.body)) === jsonOf(METHOD_NOT_ALLOWED_BODY));
    mounted.unregister();
    check('defaults unregister 注销路由', server.routes.size === 0);
    const noGuard = registerDefaultsRoutes({ webServer: makeWebServer() });
    check('defaults 缺 guard 拒绝挂载', noGuard.ok === false && noGuard.error === MISSING_GUARD_ERROR);
    const noServer = registerDefaultsRoutes({ guard: () => true });
    check('defaults 缺 webServer 文案保持', noServer.ok === false && noServer.error === 'webServer 服务不可用（还原默认按钮会退化为手动改）');
  }
  // bind：两条路径、自定义 405 文案、缺 webServer 文案
  {
    const server = makeWebServer();
    const bind = { state: () => ({ phase: 'idle' }), refresh: async () => ({ phase: 'waiting' }) };
    const mounted = registerBindRoutes({ webServer: server, guard: () => true, bind, boundAppId: () => 'APP1' });
    check('bind 两条路由都挂载', mounted.ok === true && server.routes.has(BIND_STATE_PATH) && server.routes.has(BIND_REFRESH_PATH));
    const rState = makeRes();
    await server.routes.get(BIND_STATE_PATH).handler(makeReq('GET'), rState, { id: 'p' });
    check('bind state 返回 phase + appId', rState.out.status === 200 && JSON.parse(rState.out.body).appId === 'APP1');
    const r405 = makeRes();
    await server.routes.get(BIND_STATE_PATH).handler(makeReq('POST'), r405, { id: 'p' });
    check('bind 405 响应体沿用 {error}（无 ok 字段）',
      r405.out.status === 405 && jsonOf(JSON.parse(r405.out.body)) === jsonOf({ error: 'method not allowed' }));
    const rRefresh = makeRes();
    await server.routes.get(BIND_REFRESH_PATH).handler(makeReq('POST'), rRefresh, { id: 'p' });
    check('bind refresh POST 返回 waiting', rRefresh.out.status === 200 && JSON.parse(rRefresh.out.body).phase === 'waiting');
    const noGuard = registerBindRoutes({ webServer: server, bind });
    check('bind 缺 guard 拒绝挂载', noGuard.ok === false && noGuard.error === MISSING_GUARD_ERROR);
    const noServer = registerBindRoutes({ guard: () => true, bind });
    check('bind 缺 webServer 文案保持', noServer.ok === false && noServer.error === 'webServer 服务不可用（扫码绑定按钮会退化为手动填表）');
  }
  // settings：缺 guard / 缺 webServer 文案保持
  {
    const noGuard = registerSettingsRoutes({ webServer: makeWebServer() });
    const noServer = registerSettingsRoutes({ guard: () => true });
    check('settings 缺 guard / 缺 webServer 文案保持',
      noGuard.ok === false && noGuard.error === MISSING_GUARD_ERROR
        && noServer.ok === false && noServer.error === 'webServer 服务不可用（设置页会退化成读不到模板）');
  }
  // sticker：storage 优先提供 root、mode 校验、缺 webServer 文案
  {
    const server = makeWebServer();
    const sticker = {
      status: async () => ({ total: 2 }),
      startRebuild: ({ tag }) => ({ started: true, tag }),
    };
    const mounted = registerStickerRoutes({ webServer: server, guard: () => true, sticker, storage: { root: () => '/fake/QQ_msg' } });
    check('sticker 两条路由挂载', mounted.ok === true && server.routes.has(STICKER_STATE_PATH) && server.routes.has(STICKER_REBUILD_PATH));
    const rState = makeRes();
    await server.routes.get(STICKER_STATE_PATH).handler(makeReq('GET'), rState, { id: 'p' });
    check('sticker 状态用 storage.root() 作为 root', rState.out.status === 200 && JSON.parse(rState.out.body).root === '/fake/QQ_msg');
    const rBad = makeRes();
    await server.routes.get(STICKER_REBUILD_PATH).handler(makeReq('POST', '{"mode":"bogus"}'), rBad, { id: 'p' });
    check('sticker 非法 mode 回 400', rBad.out.status === 400 && JSON.parse(rBad.out.body).ok === false);
    const rRebuild = makeRes();
    await server.routes.get(STICKER_REBUILD_PATH).handler(makeReq('POST', '{"mode":"index"}'), rRebuild, { id: 'p' });
    check('sticker rebuild 按 mode=index 调用 startRebuild(tag=false)',
      rRebuild.out.status === 200 && JSON.parse(rRebuild.out.body).tag === false);
    const noGuard = registerStickerRoutes({ webServer: server, sticker });
    const noServer = registerStickerRoutes({ guard: () => true, sticker });
    check('sticker 缺 guard / 缺 webServer 文案保持',
      noGuard.ok === false && noGuard.error === MISSING_GUARD_ERROR
        && noServer.ok === false && noServer.error === 'webServer 服务不可用（表情包卡片会退化成只看配置）');
  }
}

console.log('\n6. readJsonBody 与 guardedRouteHandler 独立可用');
{
  const body = await readJsonBody(makeReq('POST', '{"mode":"tag"}'));
  check('readJsonBody 解析 JSON 对象', body.mode === 'tag');
  check('readJsonBody 空 body 返回 {}', jsonOf(await readJsonBody(makeReq('POST', ''))) === '{}');
  let arrayErr = '';
  try { await readJsonBody(makeReq('POST', '[1,2]')); } catch (error) { arrayErr = String(error.message); }
  check('readJsonBody 数组拒绝（请求体必须是 JSON 对象）', arrayErr === '请求体必须是 JSON 对象', arrayErr);
  let nullErr = '';
  try { await readJsonBody(makeReq('POST', 'null')); } catch (error) { nullErr = String(error.message); }
  check('readJsonBody null 拒绝', nullErr === '请求体必须是 JSON 对象', nullErr);
  let bigErr = '';
  try { await readJsonBody(makeReq('POST', JSON.stringify({ x: 'a'.repeat(9000) }))); } catch (error) { bigErr = String(error.message); }
  check('readJsonBody 超过 8KB 拒绝（请求体过大）', bigErr === '请求体过大', bigErr);
  let badErr = '';
  try { await readJsonBody(makeReq('POST', '{bad')); } catch { badErr = 'json-error'; }
  check('readJsonBody 非法 JSON 抛错', badErr === 'json-error');
  let called = false;
  const wrapped = guardedRouteHandler(() => true, { method: 'POST', handler: () => { called = true; } });
  const res = makeRes();
  await wrapped(makeReq('GET'), res);
  check('guardedRouteHandler 方法不符直接 405 不调用 handler', res.out.status === 405 && called === false);
  const res2 = makeRes();
  const wrapped2 = guardedRouteHandler((req, resW, peer) => { resW.writeHead(200, {}); resW.end('guard'); return false; }, { method: 'GET', handler: () => { called = true; } });
  await wrapped2(makeReq('GET'), res2);
  check('guardedRouteHandler guard 返回 false 时不进入 handler', res2.out.body === 'guard' && called === false);
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
