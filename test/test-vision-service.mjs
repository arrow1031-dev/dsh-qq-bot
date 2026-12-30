#!/usr/bin/env node
/**
 * VisionService 单测（P1-4）：模型路由（显式 → 会话当前模型）与 qq_history 识图同源。
 *   node test/test-vision-service.mjs
 */
import { createVision } from '../lib/gateway/vision.js';
import { createStorage } from '../lib/shared/storage.js';
import { __setNetworkHooks } from '../lib/valve/network/policy.js';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const json = (v) => JSON.stringify(v);

const visionTmpRoot = mkdtempSync(join(tmpdir(), 'qq-vision-test-'));
const visionStorage = createStorage({ rootSync: () => visionTmpRoot });
const makeVision = (cfg, ctx) => createVision({ TAG: '[test] ', getConfig: () => cfg, ctx, describeError: (e) => String(e), storage: visionStorage });
const imgEntry = (provider = 'conv-p', model = 'conv-m') => ({ sessionId: 'qqbot-group-1', agent: { model: { current: () => ({ provider, model }) }, options: { provider, model } } });
const pngBody = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

console.log('1. resolveVisionRoute：显式配置优先，缺项补会话当前模型（model.current → options）');
{
  const v = makeVision({ vision: {} }, {});
  const entry = imgEntry('proj-p', 'proj-m');
  check('显式 provider/model 原样', json(v.resolveVisionRoute(entry, 'exp-p', 'exp-m')) === json({ provider: 'exp-p', model: 'exp-m' }));
  check('只填 provider：model 跟会话', json(v.resolveVisionRoute(entry, 'exp-p', '')) === json({ provider: 'exp-p', model: 'proj-m' }));
  check('只填 model：provider 跟会话', json(v.resolveVisionRoute(entry, '', 'exp-m')) === json({ provider: 'proj-p', model: 'exp-m' }));
  check('都留空：用 model.current() 投影（不是创建时 options）', json(v.resolveVisionRoute(entry, '', '')) === json({ provider: 'proj-p', model: 'proj-m' }));
  const legacy = { agent: { options: { provider: 'opt-p', model: 'opt-m' } } };
  check('没有 model.current() 退回 agent.options', json(v.resolveVisionRoute(legacy, '', '')) === json({ provider: 'opt-p', model: 'opt-m' }));
  check('都没有返回空串（不猜）', json(v.resolveVisionRoute({ agent: {} }, '', '')) === json({ provider: '', model: '' }));
}

console.log('\n2. describeHistoryImages：与识图同一条路由 + askVision 能力检查');
{
  __setNetworkHooks({
    lookup: async (host) => (host === 'cdn.example.com' ? [{ address: '93.184.216.34', family: 4 }] : []),
    request: async () => ({ status: 200, location: '', setCookie: '', contentType: 'image/png', headers: {}, body: pngBody, truncated: false, finalUrl: 'https://cdn.example.com/a.png' }),
  });
  try {
    const saved = [];
    const llmCalls = [];
    const attachments = { async saveImage(input) { saved.push({ mediaType: input.mediaType, size: input.data.length }); return { id: 'ref-' + saved.length }; } };
    const ctx = {
      attachments,
      llm: {
        async resolveModelInfo(provider, model) { llmCalls.push({ kind: 'resolve', provider, model }); return { provider, model, inputModalities: ['text', 'image'] }; },
        async *stream(opts) { llmCalls.push({ kind: 'stream', provider: opts.provider, model: opts.model }); yield { type: 'text-delta', index: 0, text: '【视觉识别】一只蓝鲸' }; },
      },
    };
    const cfg = { vision: { enabled: true } };
    const v = makeVision(cfg, ctx);
    const entry = imgEntry('proj-p', 'proj-m');
    const out = await v.describeHistoryImages(entry, ['https://cdn.example.com/a.png']);
    check('成功路径返回识别文本', out.length === 1 && out[0].ok === true && out[0].description === '【视觉识别】一只蓝鲸', json(out));
    check('路由与会话模型同源（model.current 投影）', llmCalls.some((c) => c.kind === 'resolve' && c.provider === 'proj-p' && c.model === 'proj-m')
      && llmCalls.some((c) => c.kind === 'stream' && c.provider === 'proj-p' && c.model === 'proj-m'), json(llmCalls));
    check('图片经 attachments.saveImage 注册（与 describeImages 同路）', saved.length === 1 && saved[0].mediaType === 'image/png');
    const histCacheDir = visionStorage.imageCacheDir('qqbot-group-1');
    const histCacheFiles = existsSync(histCacheDir) ? readdirSync(histCacheDir) : [];
    check('下载的原图写入本会话 qq-images 缓存并返回 path',
      typeof out[0].path === 'string' && out[0].path.startsWith(histCacheDir) && histCacheFiles.length === 1 && existsSync(out[0].path),
      json({ out: out[0], histCacheFiles }));
    await visionStorage.removeTree(histCacheDir);
    check('回合结算删除会话缓存目录会连带清掉历史图片', existsSync(out[0].path) === false);

    // 显式 vision.provider/model 覆盖会话模型
    llmCalls.length = 0;
    const cfgExplicit = { vision: { enabled: true, provider: 'vis-p', model: 'vis-m' } };
    const vExplicit = makeVision(cfgExplicit, ctx);
    await vExplicit.describeHistoryImages(entry, ['https://cdn.example.com/a.png']);
    check('显式 vision.provider/model 优先于会话模型', llmCalls.some((c) => c.kind === 'stream' && c.provider === 'vis-p' && c.model === 'vis-m'), json(llmCalls));

    // 模型明确不支持图片：askVision 短路，不调 stream，描述给出可读原因
    const noCtx = {
      attachments,
      llm: {
        async resolveModelInfo() { return { inputModalities: ['text'] }; },
        async *stream() { llmCalls.push({ kind: 'stream-no' }); yield { type: 'text-delta', text: 'x' }; },
      },
    };
    const vNo = makeVision({ vision: { enabled: true, provider: 'txt-p', model: 'txt-m' } }, noCtx);
    const outNo = await vNo.describeHistoryImages(entry, ['https://cdn.example.com/a.png']);
    check('模型不支持图片：不发流式请求，description 给出可读原因',
      !llmCalls.some((c) => c.kind === 'stream-no') && outNo[0].ok === false
        && outNo[0].description.includes('图片识别无返回') && outNo[0].description.includes('txt-p/txt-m'), json(outNo));
  } finally {
    __setNetworkHooks(null);
  }

  // 未配置模型 / 附件服务不可用（不起网络）
  const vMissing = makeVision({ vision: { enabled: true } }, {});
  const outMissing = await vMissing.describeHistoryImages({ agent: {} }, ['https://cdn.example.com/a.png']);
  check('没有可用模型：每条给「未配置 provider/model」提示', outMissing.length === 1 && outMissing[0].description.includes('未配置 provider/model'), json(outMissing));
  const vNoAttach = makeVision({ vision: { enabled: true, provider: 'p', model: 'm' } }, { llm: {} });
  const outNoAttach = await vNoAttach.describeHistoryImages(imgEntry(), ['https://cdn.example.com/a.png']);
  check('附件服务不可用：每条给「附件服务不可用」提示', outNoAttach[0].description.includes('附件服务不可用'), json(outNoAttach));
  const vOff = makeVision({ vision: { enabled: false } }, {});
  const outOff = await vOff.describeHistoryImages(imgEntry(), ['https://cdn.example.com/a.png']);
  check('vision.enabled=false 不识别（description 空）', outOff.length === 1 && outOff[0].description === '' && outOff[0].ok === false);
  const outEmpty = await vOff.describeHistoryImages(imgEntry(), []);
  check('空 URL 列表返回空数组', Array.isArray(outEmpty) && outEmpty.length === 0);

  // 下载失败：描述为「图片下载失败」，不阻塞其它图
  __setNetworkHooks({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async ({ parsed }) => ({
      status: 200, location: '', setCookie: '', contentType: 'image/png', headers: {},
      body: parsed.pathname.includes('bad') ? Buffer.alloc(0) : pngBody, truncated: false,
    }),
  });
  try {
    const ctx = { attachments: { async saveImage() { return { id: 'r' }; } }, llm: { async resolveModelInfo() { return { inputModalities: ['image'] }; }, async *stream() { yield { type: 'text-delta', text: 'ok' }; } } };
    const v = makeVision({ vision: { enabled: true, provider: 'p', model: 'm' } }, ctx);
    const out = await v.describeHistoryImages(imgEntry(), ['https://cdn.example.com/bad.png', 'https://cdn.example.com/ok.png']);
    check('下载失败图给「图片下载失败」且后续图照常识别',
      out[0].description === '（图片下载失败）' && out[1].description === 'ok', json(out));
  } finally {
    __setNetworkHooks(null);
  }
}

rmSync(visionTmpRoot, { recursive: true, force: true });
console.log('\n' + pass + '/' + (pass + fail) + ' 项通过');
if (fail > 0) { console.log('VisionService 自测失败'); process.exit(1); }
console.log('VisionService 自测通过');
process.exit(0);
