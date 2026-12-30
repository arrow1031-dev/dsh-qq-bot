#!/usr/bin/env node
/**
 * P1-1 出站收口接线自测：\`node test/test-outbound-wiring.mjs\`
 *
 * 守的是各业务模块真的把出站交给统一 outbox/OutboundService（而不是只新增了模块）：
 *   - auth-flow sendPrivateText → outbound.sendPrivateText（失败回退由 outbox 管）
 *   - flow-delivery 产物上传 → outbound.upload + 摘要经 outbound.sendReply
 *   - qq-approval 授权卡/回执 → outbound.deliverSync（同步写帧 + 回执登记）
 *   - tools qqbot send / qq_sticker / qq_send_file → 信封 → outbound
 *   - adapter-supervision 退出回调把在途回执交给 outbox.adapterDown
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createOutbox } from '../lib/message/outbound/outbox.js';
import { createOutboundService } from '../lib/gateway/outbound.js';
import { createAuthFlow } from '../lib/gateway/auth-flow.js';
import { createFlowDelivery } from '../lib/gateway/flow-delivery.js';
import { createQqApproval } from '../lib/gateway/qq-approval.js';
import { createAdapterSupervision } from '../lib/gateway/adapter-supervision.js';
import { createTools } from '../lib/tools/index.js';
import { imageCacheDir, qqMsgRootSync } from '../lib/session/workspace.js';
import { ensureDshToolsLink } from './dsh-tools-link.mjs';

const dshToolsReady = ensureDshToolsLink(fileURLToPath(new URL('..', import.meta.url)));

let pass = 0;
let fail = 0;
let skips = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const json = (v) => JSON.stringify(v);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

console.log('1. auth-flow sendPrivateText 走 outbound');
{
  const calls = [];
  let legacyCalls = 0;
  const outbound = {
    sendPrivateText: async (qq, text) => {
      calls.push({ qq, text });
      return calls.length === 1
        ? { ok: true, status: 'delivered', results: [{ kind: 'text', ok: true, status: 'delivered', messageId: 123 }], degradations: [] }
        : { ok: false, status: 'failed', results: [], degradations: [], error: '发送失败' };
    },
  };
  const flow = createAuthFlow(new Proxy({
    TAG: '[test]',
    getConfig: () => ({ admin: { prefix: '/' }, auth: { owners: ['1'], superAdmins: [] }, flow: { enabled: true } }),
    getState: () => ({ flow: { resume: null, active: '' }, stats: { errors: 0 } }),
    describeError: (e) => String(e),
    outbound,
    callAdapterAction: async () => { legacyCalls += 1; return { ok: true }; },
    writeToAdapter: () => { legacyCalls += 1; return true; },
  }, { get: (target, key) => (key in target ? target[key] : () => undefined) }));
  const okRes = await flow.sendPrivateText('10001', '验证码 hello');
  check('sendPrivateText 调 outbound.sendPrivateText 并返回 messageId', calls.length === 1 && calls[0].qq === '10001' && calls[0].text === '验证码 hello' && okRes.ok === true && okRes.messageId === '123', json({ calls, okRes }));
  check('不再走旧 action / writeToAdapter 路径', legacyCalls === 0);
  const failRes = await flow.sendPrivateText('10001', 'second');
  check('outbound 失败时 ok=false、messageId 空串', failRes.ok === false && failRes.messageId === '', json(failRes));
}

console.log('\n2. flow-delivery 走 outbound.upload + outbound.sendReply');
{
  const uploads = [];
  const replies = [];
  const legacy = { actions: 0, replies: 0 };
  const files = [{ path: '/tmp/fake/a.txt', size: 10 }];
  const cfg = { flow: { deliver: 'group:555', maxFiles: 40, maxBytes: 20971520, skipHidden: true } };
  let uploadResult = { ok: true, status: 'delivered', results: [{ kind: 'action', ok: true, status: 'delivered' }], degradations: [] };
  const outbound = {
    upload: async (target, filePath, name, opts) => { uploads.push({ target, filePath, name, opts }); return uploadResult; },
    sendReply: async (frame, text) => { replies.push({ frame, text }); return { ok: true }; },
  };
  const deps = {
    TAG: '[test]',
    getConfig: () => cfg,
    describeError: (e) => String(e),
    callAdapterAction: async () => { legacy.actions += 1; return { ok: true }; },
    sendReply: () => { legacy.replies += 1; },
    ownerQq: () => '10001',
    artifactDirs: () => ['/tmp/fake'],
    listFreshFiles: async () => files,
    packFlowFiles: async () => '/tmp/fake/qqbot-artifacts-x.zip',
    outbound,
  };
  const entry = { flowArmedAt: 123 };
  await createFlowDelivery(deps).deliverFlowArtifacts(entry, { message_type: 'group', group_id: '1', user_id: '9' });
  check('产物上传走 outbound.upload（目标/文件/名字/120s/来源）', uploads.length === 1 && uploads[0].target.kind === 'group' && uploads[0].target.id === '555' && uploads[0].filePath === '/tmp/fake/qqbot-artifacts-x.zip' && uploads[0].name === 'qqbot-artifacts-x.zip' && uploads[0].opts.timeoutMs === 120000 && uploads[0].opts.source.kind === 'flow', json(uploads));
  check('成功摘要走 outbound.sendReply', replies.length === 1 && replies[0].text.includes('产物已打包：qqbot-artifacts-x.zip') && legacy.actions === 0 && legacy.replies === 0);

  uploads.length = 0; replies.length = 0;
  uploadResult = { ok: false, status: 'failed', results: [{ kind: 'action', ok: false, status: 'failed', error: '协议拒绝' }], degradations: [], error: '协议拒绝' };
  await createFlowDelivery(deps).deliverFlowArtifacts({ flowArmedAt: 456 }, { message_type: 'private', user_id: '9' });
  check('上传失败摘要也走 outbound.sendReply 且带原因', uploads.length === 1 && replies.length === 1 && replies[0].text.includes('上传失败') && replies[0].text.includes('协议拒绝') && legacy.actions === 0 && legacy.replies === 0, json(replies));
}

console.log('\n3. qq-approval 授权卡/回执走 outbox.deliverSync');
{
  const frames = [];
  let writeOk = true;
  let legacyCalls = 0;
  const cfg = { protocol: 'qq-official', reply: { officialMarkdown: true }, approval: { enabled: true, seconds: 120 }, flowAuth: { enabled: true, qqApproval: true, approvalSeconds: 90 } };
  const outbox = createOutbox({
    getConfig: () => cfg,
    writeToAdapter: (frame) => { frames.push(frame); return writeOk; },
    writeToAdapterAsync: async (frame) => { frames.push(frame); return writeOk; },
    callAdapterAction: async () => ({ ok: true }),
    now: () => 1,
    sleep: async () => {},
    receiptTimeoutMs: 1000,
  });
  const outbound = createOutboundService({ getConfig: () => cfg, outbox });
  const owner = 'owner-openid-1';
  const approval = createQqApproval({
    getConfig: () => cfg,
    flowGate: { grantByApproval: () => ({ ok: true, grantId: 'g1', ttlSeconds: 60 }) },
    writeToAdapter: () => { legacyCalls += 1; return true; },
    outbound,
    ownerQq: () => owner,
    isOwner: (qq) => String(qq) === owner,
    log: () => {},
    setTimeout: (fn, ms) => ({ fn, ms, cleared: false, unref() { return this; } }),
    clearTimeout: () => {},
  });
  const offered = approval.offer({ qq: owner, toolName: 'workflow' });
  const card = frames[0];
  check('授权卡同步走 outbox 写帧（send/private/markdown/keyboard/纯文本/echo）', offered.ok === true && frames.length === 1 && card.type === 'send' && card.message_type === 'private' && card.target_id === owner && typeof card.markdown === 'string' && card.markdown.includes('流程授权') && typeof card.text === 'string' && card.text.includes('流程授权') && Array.isArray(card.keyboard?.content?.rows?.[0]?.buttons) && typeof card.echo === 'string', json(card));
  check('写帧不经过旧 writeToAdapter 注入', legacyCalls === 0);
  check('同步写帧已登记 pending 回执', outbox.pendingReceipts().length === 1 && outbox.pendingReceipts()[0].echo === card.echo);
  const nonce = JSON.parse(Buffer.from(card.keyboard.content.rows[0].buttons[0].action.data, 'base64url').toString('utf8')).n;
  const clickData = Buffer.from(JSON.stringify({ t: 'approval', d: 'allow', n: nonce }), 'utf8').toString('base64url');
  approval.handleInteraction({ sub_type: 'interaction', button_data: clickData, clicker_id: owner });
  const feedback = frames[frames.length - 1];
  check('点击允许后的回执也走 outbox（带工具名）', frames.length === 2 && feedback.type === 'send' && feedback.message_type === 'private' && String(feedback.text).includes('已授权一次') && String(feedback.text).includes('workflow') && legacyCalls === 0, json(feedback));
  writeOk = false;
  const rejected = approval.offer({ qq: owner, toolName: 'workflow' });
  check('outbox 写失败 → offer 返回 send-rejected', rejected.ok === false && rejected.reason === 'send-rejected');
}

console.log('\n4. adapter-supervision 退出回调触发 onAdapterExit');
{
  const sink = new EventEmitter();
  sink.write = () => true;
  let resolveDone = () => {};
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const proc = { stdin: sink, stdout: new PassThrough(), stderr: new PassThrough(), done, terminate: async () => {}, pid: 1 };
  const state = { stopping: false, connected: true, statusReason: '', stats: { errors: 0 }, pending: new Map(), actionSeq: 0 };
  const exits = [];
  const sup = createAdapterSupervision({
    TAG: '[test]',
    getConfig: () => ({ protocol: 'onebot11', mode: 'forward', onebot: { wsUrl: 'ws://x', httpUrl: '', accessToken: '' }, restart: { baseMs: 5, maxMs: 5 } }),
    getState: () => state,
    ctx: { timeout: (fn, ms) => { const t = setTimeout(fn, typeof ms === 'number' ? ms : 100); return () => clearTimeout(t); } },
    describeError: (e) => String(e),
    nodePath: process.execPath,
    getAdapterPath: () => '/tmp/fake-adapter.mjs',
    spawn: () => proc,
    qqMsgRoot: () => '/tmp',
    onFrame: () => {},
    onAdapterExit: (label) => exits.push(label),
  });
  sup.spawnAdapter();
  state.stopping = true; // 防止退出后安排重启定时器
  resolveDone({ exitCode: 7 });
  await sleep(20);
  check('适配器退出调用 onAdapterExit 并带退出标签', exits.length === 1 && String(exits[0]).includes('7'), json(exits));
  check('退出后 connected 置 false', state.connected === false);
}

console.log('\n5. tools：qqbot send / qq_sticker / qq_send_file 走 outbound 信封');
{
  const TOOL_CHECKS = 10;
  if (dshToolsReady !== true) {
    skips += TOOL_CHECKS;
    console.log('  [SKIP] 环境缺 @deepseek-ai/dsh-tools：工具出站断言跳过（' + TOOL_CHECKS + ' 项）');
  } else {
    const tmpRoot = join(qqMsgRootSync(), 'tmp-outbound-wiring-' + process.pid);
    const imgDir = join(qqMsgRootSync(), 'qq-images');
    const imgPath = join(imgDir, 'outbound-wiring-' + process.pid + '.png');
    const stickerPath = join(tmpRoot, 'sticker.png');
    const workDir = join(tmpRoot, 'work');
    let cleaned = false;
    try {
      mkdirSync(imgDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      writeFileSync(stickerPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      const pngWork = join(workDir, 'shot.png');
      const txtWork = join(workDir, 'note.txt');
      writeFileSync(pngWork, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      writeFileSync(txtWork, 'hello world');

      const deliveries = [];
      const uploads = [];
      const outbound = {
        deliver: async (env) => { deliveries.push(env); return { ok: true, status: 'delivered', results: [], degradations: [] }; },
        upload: async (target, filePath, name, opts) => {
          uploads.push({ target, filePath, name, opts });
          return { ok: true, status: 'delivered', results: [{ kind: 'action', ok: true, status: 'delivered', data: { file_uuid: 'U1' } }], degradations: [] };
        },
      };
      const entry = {
        sessionId: 's1', key: 'group-777', groupId: '777',
        turnSpeaker: { userId: '1', groupId: '777', tier: 'owner', owner: true, sources: [] },
        speaker: { userId: '1', groupId: '777', tier: 'owner', owner: true, sources: [] },
      };
      const makeTools = async (protocol) => {
        const registered = [];
        const toolsService = { register(tool) { registered.push(tool); return () => {}; } };
        const toolsCtx = { get: (name) => (name === 'tools' ? toolsService : undefined), effect: (fn) => fn() };
        const cfg = {
          protocol,
          auth: { owners: ['1'], guestToolAllow: [] },
          admin: { allowConsole: false, prefix: '/' },
          sendFile: { enabled: true, extraRoots: [], scanSecrets: false },
          sticker: { enabled: protocol === 'onebot11' },
          group: {}, session: {}, reply: {}, protocols: {}, vision: {}, flowAuth: {}, valve: {},
        };
        const cfgProxy = new Proxy(cfg, { get: (target, key) => (key in target ? target[key] : {}) });
        const tools = createTools({
          getConfig: () => cfgProxy,
          state: { connected: true, stats: {} },
          ctx: toolsCtx,
          outbound,
          callAdapterAction: async () => ({ ok: false, error: 'legacy-action' }),
          describeError: (e) => String(e),
          entryForAgent: () => entry,
          net: { proxyStatus: { hasProxy: () => false }, traffic: {} },
          resolveAuthority: async () => ({ tier: 'owner', owner: true, userId: '1', groupId: '777', perms: new Set(['query']), sources: [] }),
          hasPerm: () => true,
          describeAuthority: () => '',
          groupInScope: () => true,
          permissionList: ['query', 'mute', 'kick'],
          runWebSearch: async () => ({ ok: true, count: 0, sources: [], text: '' }),
          meFindMoli: () => undefined,
          meMoliFetchText: async () => '',
          runImageSearch: async () => [],
          uploadToHost: async () => ({ host: 'h', url: 'https://x' }),
          imgSearchSoutubotFile: async () => [],
          imgSearchTraceMoeFile: async () => [],
          meIsAllowedImageFile: () => false,
          downloadImage: async () => ({ ok: true }),
          askVision: async () => '',
          qqMsgRootSync,
          currentAdapterPath: () => '/tmp/adapter.mjs',
          writeToAdapter: () => { throw new Error('legacy writeToAdapter called'); },
          writeToAdapterAsync: async () => { throw new Error('legacy writeToAdapterAsync called'); },
          ownerSettings: { SPECS: {}, checkCaller: () => ({ ok: false }) },
          flowAuthApi: { enabled: () => false },
          sticker: protocol === 'onebot11' ? {
            ensureFresh: async () => ({ ok: true }),
            pick: () => ({ path: stickerPath, item: { file: 'sticker.png', tags: [], desc: '' } }),
            status: async () => ({ untagged: 0, dir: tmpRoot }),
          } : null,
          stickerGate: { decide: () => ({ allowed: true, reason: '' }), record: () => {} },
          runProactiveTickFor: async () => ({ ok: false }),
        });
        await tools.registerTools();
        return registered;
      };

      const tools11 = await makeTools('onebot11');
      const qqbotTool = tools11.find((t) => t.name === 'qqbot');
      const sendText = await qqbotTool.execute({ action: 'send', message_type: 'group', target_id: '888', text: '你好' }, { agent: { cwd: workDir } });
      check('qqbot send 文本 → outbound.deliver 信封（目标/正文/来源）', sendText.ok === true && deliveries.length === 1 && deliveries[0].schema === 'qq.outbound/1' && deliveries[0].to.conversation === 'group-888' && deliveries[0].text === '你好' && deliveries[0].meta.source.kind === 'tool' && deliveries[0].meta.source.toolName === 'qqbot', json(deliveries[0]));
      const sendImg = await qqbotTool.execute({ action: 'send', message_type: 'group', target_id: '888', text: '配图', image: imgPath }, { agent: { cwd: workDir } });
      const imgEnv = deliveries[1];
      check('qqbot send 带图 → content 段数组 [text,image] 保序', sendImg.ok === true && imgEnv.content !== null && imgEnv.content.length === 2 && imgEnv.content[0].type === 'text' && imgEnv.content[0].text === '配图' && imgEnv.content[1].type === 'image' && String(imgEnv.content[1].data.file).startsWith('base64://'), json(imgEnv));

      const stickerTool = tools11.find((t) => t.name === 'qq_sticker');
      const origRandom = Math.random;
      Math.random = () => 0.1; // pickStickerSendStyle → together
      let stickerTogether;
      try {
        stickerTogether = await stickerTool.execute({ action: 'send', id: 'sticker.png', text: '晚安' }, { agent: { cwd: workDir } });
      } finally { Math.random = origRandom; }
      const stickerEnv = deliveries[2];
      check('qq_sticker together → together 单信封 content [text,image] + meta.atomic=false', stickerTogether.ok === true && stickerTogether.style === 'together' && stickerEnv.content.length === 2 && stickerEnv.content[0].type === 'text' && stickerEnv.content[0].text === '晚安' && stickerEnv.content[1].type === 'image' && stickerEnv.meta.atomic === false && stickerEnv.meta.source.toolName === 'qq_sticker', json(stickerEnv));
      Math.random = () => 0.9; // separate
      let stickerSeparate;
      const beforeSeparate = deliveries.length;
      try {
        stickerSeparate = await stickerTool.execute({ action: 'send', id: 'sticker.png', text: '晚安' }, { agent: { cwd: workDir } });
      } finally { Math.random = origRandom; }
      check('qq_sticker separate → 两张独立信封（先图后字）', stickerSeparate.ok === true && stickerSeparate.style === 'separate' && deliveries.length === beforeSeparate + 2 && deliveries[beforeSeparate].content[0].type === 'image' && deliveries[beforeSeparate + 1].text === '晚安', json(deliveries.slice(beforeSeparate)));
      check('qq_sticker 目标来自回合快照（group 777）', deliveries[beforeSeparate].to.conversation === 'group-777' && deliveries[beforeSeparate + 1].to.conversation === 'group-777');

      const toolsQq = await makeTools('qq-official');
      const sendFileTool = toolsQq.find((t) => t.name === 'qq_send_file');
      check('qq_send_file 仅在 qq-official 注册', sendFileTool !== undefined);
      const beforeImg = deliveries.length;
      const sendPng = await sendFileTool.execute({ file_path: pngWork }, { agent: { cwd: workDir, sessionId: 's1' } });
      check('qq_send_file 图片 → outbound.deliver image 信封', sendPng.ok === true && sendPng.mode === 'image' && deliveries.length === beforeImg + 1 && deliveries[beforeImg].content[0].type === 'image' && deliveries[beforeImg].content[0].data.path === pngWork, json({ sendPng, env: deliveries[beforeImg] }));
      const sendTxt = await sendFileTool.execute({ file_path: txtWork }, { agent: { cwd: workDir, sessionId: 's1' } });
      check('qq_send_file 普通文件 → outbound.upload（私发拥有者 + 120s）', sendTxt.ok === true && sendTxt.mode === 'file' && uploads.length === 1 && uploads[0].target.kind === 'private' && uploads[0].target.id === '1' && uploads[0].filePath === txtWork && uploads[0].name === 'note.txt' && uploads[0].opts.timeoutMs === 120000, json(uploads));
      check('qq_send_file 文件结果 detail 透传自 action data', sendTxt.detail !== null && sendTxt.detail.file_uuid === 'U1', json(sendTxt));
    } finally {
      try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      try { rmSync(imgPath, { force: true }); } catch { /* ignore */ }
      cleaned = true;
    }
    check('临时文件已清理', cleaned === true);
  }
}

console.log('\n6. turn-runtime：流式回复遇行末 [/br/] 关闭 stream 改走普通发送');
{
  const { createTurnRuntime } = await import('../lib/gateway/turn-runtime.js');
  const { buildPersonaHint } = await import('../lib/gateway/turn-text.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const tmpRoot = mkdtempSync(join(tmpdir(), 'qq-outbound-stream-'));
  try {
    const messages = [];
    let uidSeq = 0;
    const pushes = [];
    const ends = [];
    const cancels = [];
    const replies = [];
    const agent = {
      ctx: { get: () => undefined },
      session: { deriveMessages: () => messages.slice() },
      followup(message) {
        messages.push({ id: message.id, role: 'user', content: message.content, source: message.source });
        messages.push({ id: 'asst-1', role: 'assistant', content: [{ type: 'text', text: '第一段[/br/]\n第二段' }], source: { kind: 'model' } });
      },
      async whenIdle() {},
    };
    const cfg = {
      protocol: 'qq-official',
      protocols: { qqOfficial: { streaming: true } },
      reply: { contextHeader: false, ackAfterMs: 0, ackText: '', interim: false, interimMaxPerTurn: 0, interimMinGapMs: 500, stylePrompt: '', imageHint: '', firstTurnHint: '' },
      persona: { enabled: false, name: '', text: '' },
      session: { fixedName: false },
    };
    const state = { stats: { replies: 0 } };
    const runtime = createTurnRuntime({
      TAG: '[test]',
      getConfig: () => cfg,
      getState: () => state,
      ctx: { timeout: (cb, ms) => { const t = setTimeout(cb, ms); return () => clearTimeout(t); } },
      describeError: (e) => String(e),
      sendReply: (frame, text, quote) => { replies.push({ frame, text, quote }); return Promise.resolve({ ok: true }); },
      adminApi: { TIER_LABEL: {} },
      describeImages: async () => ({ error: '', ownNames: [], replyNames: [], paths: [], descriptions: [], imageBlocks: [] }),
      streamBridge: {
        push: (...args) => { pushes.push(args); },
        end: async (key) => { ends.push(key); return { ok: true, sent: 1 }; },
        cancel: (key) => { cancels.push(key); },
      },
      uid: (prefix) => prefix + '-' + String(++uidSeq),
      qqMsgRootSync,
      sanitizeDisplayName: (value) => String(value === undefined || value === null ? '' : value),
      buildPersonaHint,
    });
    const entry = { sessionId: 'sess-stream-split', generation: 1, turns: 0, dshAllowed: true, agent };
    const frame = { message_type: 'private', user_id: 'u1', message_id: 'm1', sender: { card: '', nickname: 'u' }, images: 0, text: 'hi' };
    await runtime.runTurn(entry, frame, 'hi', 1, true, false, { userId: 'u1', groupId: null, tier: 'owner', owner: true, sources: [] });
    const streamKey = 'o:u1:m1';
    check('流式开启时先登记 streamKey（初始 push）', pushes.length === 1 && pushes[0][0] === streamKey && pushes[0][1] && pushes[0][1].msgId === 'm1', json(pushes));
    check('回复含行末 [/br/]：取消 stream、不再 push/end', cancels.length === 1 && cancels[0] === streamKey && ends.length === 0 && pushes.length === 1, json({ cancels, ends, pushes: pushes.length }));
    check('改走普通发送：sendReply 拿到完整原文（由翻译器按 [/br/] 分条）', replies.length === 1 && replies[0].frame === frame && replies[0].text === '第一段[/br/]\n第二段' && replies[0].quote === false, json(replies));
    check('回合计数照常 +1', state.stats.replies === 1 && entry.turns === 1);
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败' + (skips > 0 ? '（另有 ' + skips + ' 项跳过：环境缺 @deepseek-ai/dsh-tools）' : ''));
if (fail > 0) process.exitCode = 1;
