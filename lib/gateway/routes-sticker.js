/**
 * 表情包图库的 HTTP 路由（挂在 DSH webServer 上，和设置页同源）。
 *
 * 两条：
 *   GET  /dsh-qq-bot/sticker          读状态：目录、张数、系列、已打标/待打标、后台任务进度
 *   POST /dsh-qq-bot/sticker/rebuild  重建索引：body {"mode":"tag"|"index"}
 *                                     tag = 扫描 + 自动打标（默认），index = 只扫哈希不打标
 *
 * 为什么重建要单开一条写路由：设置页只是「改配置」，而重建会**真的读目录、调视觉模型**
 * （花 token）。所以做成两次动作：卡片上的按钮 POST 一次，任务转后台，客户端轮询 GET 看进度。
 * 路由不接触任何密钥，响应里也没有配置值。
 */

export const STICKER_STATE_PATH = '/dsh-qq-bot/sticker';
export const STICKER_REBUILD_PATH = '/dsh-qq-bot/sticker/rebuild';

import { json, mountRouteGroup, readJsonBody } from './route-kit.js';

export const STICKER_ROUTE_DEFS = Object.freeze([
  { id: 'sticker.state', path: STICKER_STATE_PATH, method: 'GET' },
  { id: 'sticker.rebuild', path: STICKER_REBUILD_PATH, method: 'POST' },
]);

export function registerStickerRoutes(deps) {
  const webServer = deps === undefined || deps === null ? undefined : deps.webServer;
  const sticker = deps === undefined || deps === null ? undefined : deps.sticker;
  const log = (deps !== undefined && deps !== null && typeof deps.log === 'function') ? deps.log : () => {};
  // 工作区根由接线层注入（routes-glue 从 plugin 的 StorageService 带下来；兼容旧的 qqMsgRootSync）：
  // 网关路由不直接 import session/ —— 与 routes-bind/defaults/settings 一样只吃 deps。
  const storage = (deps !== undefined && deps !== null && deps.storage !== null && deps.storage !== undefined
    && typeof deps.storage.root === 'function') ? deps.storage : null;
  const qqMsgRoot = storage !== null
    ? () => storage.root()
    : ((deps !== undefined && deps !== null && typeof deps.qqMsgRootSync === 'function') ? deps.qqMsgRootSync : () => '');
  const handlers = {
    [STICKER_STATE_PATH]: async (_req, res) => {
      try {
        const status = await sticker.status();
        json(res, 200, Object.assign({ ok: true, root: qqMsgRoot() }, status));
      } catch (error) {
        json(res, 500, { ok: false, error: String(error && error.message ? error.message : error) });
      }
    },
    [STICKER_REBUILD_PATH]: async (req, res) => {
      try {
        const body = await readJsonBody(req);
        const mode = String(body.mode === undefined || body.mode === null ? 'tag' : body.mode).trim();
        if (mode !== 'tag' && mode !== 'index') {
          json(res, 400, { ok: false, error: 'mode 只能是 tag 或 index' });
          return;
        }
        // 后台任务：立刻返回，进度用下面的 GET 轮询（打标可能要几分钟）。
        const started = sticker.startRebuild({ tag: mode === 'tag' });
        log('表情包重建已启动（mode=' + mode + '，started=' + String(started.started) + '）');
        const status = await sticker.status();
        json(res, 200, Object.assign({ ok: true }, started, status));
      } catch (error) {
        json(res, 500, { ok: false, error: String(error && error.message ? error.message : error) });
      }
    },
  };
  // fail-closed：缺 guard 一律拒绝挂载，绝不退回「默认放行」。
  return mountRouteGroup({
    webServer,
    guard: deps === undefined || deps === null ? undefined : deps.guard,
    log,
    missingServerError: 'webServer 服务不可用（表情包卡片会退化成只看配置）',
    failureLogPrefix: '注册表情包路由失败：',
    routes: STICKER_ROUTE_DEFS.map((def) => Object.assign({}, def, { handler: handlers[def.path] })),
  });
}
