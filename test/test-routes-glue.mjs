#!/usr/bin/env node
/**
 * 路由接线层自测：`node test-routes-glue.mjs`
 *
 * 守的是 createRouteGlue 把 qqBind / updateChecker / routeGuard / 路由依赖接起来的行为：
 *   - 挂载时把 webServer 就绪的 deps 交给 ROUTE_MOUNTS（boundAppId 去空白、搜索后端目录、
 *     表情包状态、qqMsgRootSync）；
 *   - 搜索后端目录 = 内置免 Key 多引擎 + web seam 注册表（去重、去空 id、缺服务时只给内置）；
 *   - 路由鉴权走 createRouteGuard：带 Peer 且同源才放行。
 */
import { createRouteGlue } from '../lib/gateway/routes-glue.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

function makeRes() {
  const out = { status: 0, headers: null, body: '' };
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers; },
    end(body) { out.body = body === undefined ? '' : String(body); },
  };
}

function makeReq(method, path) {
  return {
    method,
    url: path,
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
    [Symbol.asyncIterator]: async function* () { /* 空 body */ },
  };
}

function makeHarness(overrides = {}) {
  const routes = new Map();
  const webServer = {
    register(entry) {
      routes.set(entry.path, entry);
      return () => { routes.delete(entry.path); };
    },
  };
  const webCtx = {
    webServer,
    effect(fn) {
      overrides.disposerRef.value = fn();
      return () => {};
    },
  };
  const injectCalls = [];
  const cfg = overrides.cfg === undefined
    ? { protocols: { qqOfficial: { appId: '  APP  ', appSecret: 'secret' } }, updateCheck: { enabled: false } }
    : overrides.cfg;
  let currentCfg = cfg;
  const callerCtx = {
    get(name) {
      if (name === 'web') {
        if (overrides.web !== undefined) return overrides.web;
        return { searchProviders: new Map([['provA', {}], ['dsh-qq-bot-free', {}], ['', {}], ['provB', {}]]) };
      }
      if (name === 'connection') return overrides.connection;
      return undefined;
    },
    inject(names, callback) {
      injectCalls.push(names);
      callback(webCtx);
    },
  };
  const glue = createRouteGlue({
    ctx: callerCtx,
    TAG: '[test] ',
    getConfig: () => currentCfg,
    getState: () => ({ dsh: { version: '0.4.0-rc.1' } }),
    setConfig: (next) => { currentCfg = next; },
    writeSettingsPatch: async (patch) => ({ ok: true, patch }),
    packageUrl: new URL('../lib/gateway/plugin.js', import.meta.url).href,
    resolveConfig: () => ({ protocols: { qqOfficial: { appId: 'NEXT' } } }),
    sticker: { status: async () => ({ total: 0 }), startRebuild: () => ({ started: true }) },
    qqMsgRootSync: () => '/fake/QQ_msg',
  });
  return { glue, routes, injectCalls, webServer };
}

console.log('1. 工厂产物与挂载接线');
{
  const ref = { value: null };
  const { glue, routes, injectCalls } = makeHarness({ disposerRef: ref });
  check('导出 qqBind / updateChecker / routeGuard', glue.qqBind && typeof glue.qqBind.state === 'function' && glue.updateChecker && typeof glue.updateChecker.check === 'function' && typeof glue.routeGuard === 'function');
  check('等 webServer 服务就绪（inject ["webServer"]）', JSON.stringify(injectCalls) === JSON.stringify([['webServer']]), JSON.stringify(injectCalls));
  check('挂载了全部六条路由', routes.size === 6 && routes.has('/dsh-qq-bot/bind') && routes.has('/dsh-qq-bot/settings') && routes.has('/dsh-qq-bot/sticker'), JSON.stringify([...routes.keys()].sort()));
  check('effect 返回 disposer', typeof ref.value === 'function');
  ref.value();
  check('disposer 注销全部路由', routes.size === 0);
}

console.log('2. 设置页模板路由：搜索后端目录 + 更新状态 + 闸门保护面');
{
  const ref = { value: null };
  const { routes } = makeHarness({ disposerRef: ref });
  const handler = routes.get('/dsh-qq-bot/settings').handler;
  const res = makeRes();
  await handler(makeReq('GET', '/dsh-qq-bot/settings'), res, { peer: 'owner' });
  const json = JSON.parse(res.out.body);
  const ids = json.searchOrder.backends.map((b) => b.id);
  check('设置路由带 Peer 放行并返回模板', res.out.status === 200 && json.ok === true, res.out.body.slice(0, 120));
  check('搜索后端目录 = 内置 + web 注册表（去重去空）', JSON.stringify(ids) === JSON.stringify(['dsh-qq-bot-free', 'provA', 'provB']), JSON.stringify(ids));
  check('更新状态来自注入的 updateChecker（enabled=false 不联网）', json.update && json.update.enabled === false, JSON.stringify(json.update));
  check('附带保护面字段名列表', Array.isArray(json.gateSecurityFields) && json.gateSecurityFields.length > 0);
}

console.log('3. 绑定路由：boundAppId 去空白 + 闸门');
{
  const ref = { value: null };
  const { routes } = makeHarness({ disposerRef: ref });
  const handler = routes.get('/dsh-qq-bot/bind').handler;
  const res = makeReq('GET', '/dsh-qq-bot/bind');
  const r1 = makeRes();
  await handler(makeReq('GET', '/dsh-qq-bot/bind'), r1, { peer: 'owner' });
  const json = JSON.parse(r1.out.body);
  check('boundAppId 去掉首尾空白', json.appId === 'APP' && json.phase === 'idle', r1.out.body);
  const withBadConn = makeHarness({ disposerRef: ref, connection: {} });
  const r2 = makeRes();
  await withBadConn.routes.get('/dsh-qq-bot/bind').handler(res, r2, undefined);
  check('缺 Peer 而 connection 服务在但取不到鉴权方法 → fail-closed 401', r2.out.status === 401, 'status=' + String(r2.out.status) + ' body=' + r2.out.body.slice(0, 40));
  const crossSite = { method: 'GET', headers: { host: '127.0.0.1:3080', origin: 'https://evil.example' } };
  const r3 = makeRes();
  await handler(crossSite, r3, { peer: 'owner' });
  check('跨站 Origin 被同源校验拦下（401）', r3.out.status === 401, String(r3.out.status));
}

console.log('4. 搜索后端目录的降级与 boundAppId 空值');
{
  const ref = { value: null };
  const r1 = makeHarness({ disposerRef: ref, web: null });
  const res1 = makeRes();
  await r1.routes.get('/dsh-qq-bot/settings').handler(makeReq('GET', '/dsh-qq-bot/settings'), res1, { peer: 'owner' });
  const ids1 = JSON.parse(res1.out.body).searchOrder.backends.map((b) => b.id);
  check('web 服务缺失时只列内置后端', JSON.stringify(ids1) === JSON.stringify(['dsh-qq-bot-free']), JSON.stringify(ids1));

  const r2 = makeHarness({ disposerRef: ref, web: { searchProviders: { forEach() { throw new Error('boom'); } } } });
  const res2 = makeRes();
  await r2.routes.get('/dsh-qq-bot/settings').handler(makeReq('GET', '/dsh-qq-bot/settings'), res2, { peer: 'owner' });
  const ids2 = JSON.parse(res2.out.body).searchOrder.backends.map((b) => b.id);
  check('注册表遍历抛错时降级为只列内置后端', JSON.stringify(ids2) === JSON.stringify(['dsh-qq-bot-free']), JSON.stringify(ids2));

  const r3 = makeHarness({ disposerRef: ref, cfg: { protocols: { qqOfficial: { appId: '   ' } }, updateCheck: { enabled: false } } });
  const res3 = makeRes();
  await r3.routes.get('/dsh-qq-bot/bind').handler(makeReq('GET', '/dsh-qq-bot/bind'), res3, { peer: 'owner' });
  check('纯空白 appId 视作未绑定（空串）', JSON.parse(res3.out.body).appId === '', res3.out.body);
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
