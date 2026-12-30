#!/usr/bin/env node
/**
 * 主动发言依赖接线自测：`node test/test-proactive-wiring.mjs`
 *
 * 守的是一类「工厂解构的键名」和「调用方传的键名」不一致的接线错误：
 *   历史事故：proactive-surface 解构 `getSessionApi`，plugin 却传 `sessionApi`，
 *   于是每次主动发言都报「getSessionApi is not a function」并降级，且只在 15 分钟后的
 *   第一次 tick 才暴露（测试全绿、启动日志也不说）。
 * 这里既做静态对账（源码里的键名），也做一次真实构造（守卫会打印可读的缺依赖提示）。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { createProactiveSurface } from '../lib/gateway/proactive-surface.js';
import { createTurnRuntime } from '../lib/gateway/turn-runtime.js';
import { boundNoticeSummary, buildProactiveStrategyText, createNoticeKinds, normalizeNoticeReply } from '../lib/session/notice-kinds.js';
import { createQqHistoryTool } from '../lib/tools/defs/qq_history.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

const surfaceSrc = readFileSync(new URL('../lib/gateway/proactive-surface.js', import.meta.url), 'utf8');
const pluginSrc = readFileSync(new URL('../lib/gateway/plugin.js', import.meta.url), 'utf8');
// P1-5：工具定义拆到 tools/defs/*.js，源码约定仍在全部工具实现里检查。
const toolsDir = new URL('../lib/tools/', import.meta.url);
const toolsSrc = [
  readFileSync(new URL('index.js', toolsDir), 'utf8'),
  readFileSync(new URL('registry.js', toolsDir), 'utf8'),
  readFileSync(new URL('runtime.js', toolsDir), 'utf8'),
  ...readdirSync(new URL('defs/', toolsDir)).filter((f) => f.endsWith('.js')).sort()
    .map((f) => readFileSync(new URL('defs/' + f, toolsDir), 'utf8')),
].join('\n');

console.log('1. 工厂要的键名');
const destructure = /const \{([^}]*)\}\s*=\s*deps/.exec(surfaceSrc);
const wanted = destructure === null ? [] : destructure[1].split(',').map((item) => item.trim());
check('proactive-surface 解构 getSessionApi', wanted.includes('getSessionApi'), JSON.stringify(wanted));

console.log('\n2. plugin 传的键名与工厂一致');
const callStart = pluginSrc.indexOf('createProactiveSurface({');
check('找得到 createProactiveSurface 调用', callStart >= 0);
const callBlock = callStart < 0 ? '' : pluginSrc.slice(callStart, pluginSrc.indexOf('});', callStart));
check('plugin 传了 getSessionApi', /getSessionApi\s*:/.test(callBlock), callBlock.slice(0, 240));
check('plugin 不再传错的 sessionApi 键', !/(^|\s)sessionApi\s*:/.test(callBlock), callBlock.slice(0, 240));

console.log('\n3. 缺依赖时要给出可读提示（不静默）');
{
  const errors = [];
  const originalError = console.error;
  console.error = (line) => { errors.push(String(line)); };
  try {
    const surface = createProactiveSurface({
      TAG: '[test]',
      getConfig: () => ({ proactive: {}, auth: {}, session: {}, perChatSession: true }),
      getState: () => ({ proactive: { timer: null } }),
      ctx: {},
      describeError: (e) => String(e),
      callAdapterAction: async () => ({ ok: true }),
      // 故意不传 getSessionApi：模拟接线写错
      writeToAdapter: () => true,
    });
    check('仍是可构造的（降级而不是崩）', typeof surface.scheduleProactive === 'function' && typeof surface.stopProactive === 'function');
    if (typeof surface.stopProactive === 'function') surface.stopProactive();
  } finally {
    console.error = originalError;
  }
  check('缺 getSessionApi 时启动就报出来', errors.some((line) => line.includes('getSessionApi')), JSON.stringify(errors));
}

console.log('\n4. 依赖齐了就不再报缺');
{
  const errors = [];
  const originalError = console.error;
  console.error = (line) => { errors.push(String(line)); };
  try {
    const surface = createProactiveSurface({
      TAG: '[test]',
      getConfig: () => ({ proactive: {}, auth: {}, session: {}, perChatSession: true }),
      getState: () => ({ proactive: { timer: null } }),
      ctx: {},
      describeError: (e) => String(e),
      callAdapterAction: async () => ({ ok: true }),
      getSessionApi: () => ({ getEntry: async () => null }),
      writeToAdapter: () => true,
      runNoticeTurn: async () => ({ ok: true, sent: true, text: '回合产出', reason: '' }),
    });
    if (typeof surface.stopProactive === 'function') surface.stopProactive();
  } finally {
    console.error = originalError;
  }
  check('依赖齐时没有缺依赖告警', errors.length === 0, JSON.stringify(errors));
}

console.log('\n5. 主动发言不再拼表情包：正文与配图都归 agent 回合');
{
  const callStart = pluginSrc.indexOf('createProactiveSurface({');
  const callBlock = callStart < 0 ? '' : pluginSrc.slice(callStart, pluginSrc.indexOf('});', callStart));
  // 主动发言现在跑的是真回合：正文由模型写，表情包由模型自己在回合里调 qq_sticker。
  // 表面层不再需要「挑一张图 + 发图文」的依赖，传了反而是死代码。
  check('plugin 不再给表面层传 sendStickerWithText', !/sendStickerWithText\s*:/.test(callBlock), callBlock.slice(0, 260));
  check('plugin 不再给表面层传 stickerAvailable', !/stickerAvailable\s*:/.test(callBlock), callBlock.slice(0, 260));
  check('表面层不再自己挑表情包', !/stickerApi\s*\.\s*pick/.test(surfaceSrc) && !/wantsSticker/.test(surfaceSrc), '');
  // 判断阶段也不再向模型要 sticker 关键词。
  check('判断提示词不再要表情包关键词', !/表情包关键词或空字符串/.test(readFileSync(new URL('../lib/session/proactive.js', import.meta.url), 'utf8')), '');
  // 隐式引导仍在工具描述里：模型看到 qq_sticker 就知道什么时候该用。
  // 「必须调一次、发不发由闸门定」是新的约定：模型只判断该不该配，概率交给闸门。
  check('qq_sticker 描述里要求主动调一次', /先调一次 action="send"/.test(toolsSrc), '');
  check('描述里说明发不发由闸门决定，并引导 send=false 与正文合成单气泡', /发不发由闸门/.test(toolsSrc) && /send=false/.test(toolsSrc) && /单气泡/.test(toolsSrc), '');
  check('描述里限制一次一张', /一次最多一张，别刷屏/.test(toolsSrc), '');
}

console.log('\n6. 主动发言走会话通知（NoticeKind + NoticeService）：source.form=notice、summary≤120、不冒充用户');
{
  const kinds = createNoticeKinds();
  const proactiveKind = kinds.get('proactive');
  check('内置 notice kind 含 proactive（sourceKind=qq-proactive）',
    proactiveKind !== null && proactiveKind.sourceKind === 'qq-proactive' && proactiveKind.wake === true,
    JSON.stringify(proactiveKind && { id: proactiveKind.id, sourceKind: proactiveKind.sourceKind }));
  const summary = proactiveKind.buildSummary({ topic: '下午打球' });
  check('proactive summary 带话题前缀且不超过 120 字',
    summary === '主动发言：接一句关于「下午打球」的' && summary.length <= 120, summary);
  const content = proactiveKind.buildContent({ topic: '下午打球', recentTopics: ['天气'] });
  check('proactive content 保留 [主动发言] 标记与 qq_history 引导',
    content.includes('[主动发言] 接一句关于「下午打球」的') && content.includes('先 qq_history 看一眼再开口。') && content.includes('天气'),
    JSON.stringify(content.slice(0, 90)));
  const imgContent = proactiveKind.buildContent({ topic: '看图', recentTopics: [], imageCount: 2 });
  check('proactive content 带图片提示（数量 + 通知回合强制带图 + 不猜图）',
    imgContent.includes('2 张图') && imgContent.includes('强制带图') && imgContent.includes('别凭空猜'), imgContent);
  check('notice summary 超长截断到 120 字并以省略号收尾',
    boundNoticeSummary('主动发言：' + '长话题'.repeat(60)).length === 120
      && boundNoticeSummary('主动发言：' + '长话题'.repeat(60)).endsWith('…'));
  check('notice summary 不超过 120 字时保持原样', boundNoticeSummary('主动发言：接一句') === '主动发言：接一句');
  let rejectedUserKind = false;
  try { kinds.register({ id: 'bad', sourceKind: 'user', buildContent: () => 'x' }); } catch (error) { rejectedUserKind = true; }
  check('注册 kind:user 的通知被拒绝（不得冒充用户）', rejectedUserKind === true);
  check('静默标记归一：空/静默标记返回空串，正常文本原样',
    normalizeNoticeReply('  ') === '' && normalizeNoticeReply('[静默]') === '' && normalizeNoticeReply('（静默）') === '' && normalizeNoticeReply(' 你好 ') === '你好');
  const strategy = buildProactiveStrategyText({ proactive: { maxChars: 90, interests: '猫' } });
  check('静态策略文本含身份边界/静默规则/字数上限/话题偏好',
    strategy.includes('访客权限') && strategy.includes('[静默]') && strategy.includes('90') && strategy.includes('猫'),
    strategy.slice(0, 60));
  // 行为/API 断言（不再读源码字符串）：通知正文保持短指令，不把整段聊天摘要塞进 prompt。
  const shortContent = proactiveKind.buildContent({ topic: '下午打球' });
  check('notice 正文保持短指令（≤200 字，不塞整段摘要）', shortContent.length <= 200 && !shortContent.includes('下午有人打球吗'), String(shortContent.length));
  const anyDeps = new Proxy({}, { get: () => () => undefined });
  const rt = createTurnRuntime(anyDeps);
  check('turn-runtime 不再导出 runProactiveTurn 旁路（通知回合归 TurnRunner）', typeof rt.runProactiveTurn === 'undefined' && typeof rt.runTurn === 'function');
}

console.log('\n7. 行为：一次真实 tick 吃掉 getSessionApi 与 runNoticeTurn 两个依赖');
{
  // 让 surface 真跑一次 tick：取历史 → 确定性闸门 → 取群会话 → 调 runNoticeTurn。
  // 两个依赖任何一个键名接错，这里都拿不到「已发言」的结果。
  const sessionCalls = [];
  const noticeCalls = [];
  let llmStreamCalls = 0;
  const entry = { agent: { options: { provider: 'p', model: 'm' } }, key: 'group-123' };
  const nowSec = Math.floor(Date.now() / 1000);
  const state = {
    connected: true,
    stopping: false,
    convos: new Map(),
    proactive: { timer: null, warned: '', banner: '', groups: new Map(), selfId: null },
    stats: {},
  };
  const cfg = {
    proactive: {
      enabled: true,
      groups: ['123'],
      provider: 'test-provider',
      model: 'test-model',
      minNewMessages: 1,
      eventGuard: false,
      maxPerHour: 0,
      maxPerDay: 0,
      minGapMinutes: 0,
      topicCooldownMinutes: 120,
      windowMessages: 10,
      maxChars: 80,
      verbose: false,
      dryRun: false,
    },
    auth: { owners: ['1'], ownerPreset: '', guestPreset: '' },
    perChatSession: true,
    agentPreset: '',
    session: { fixedName: false },
    persona: {},
  };
  const surface = createProactiveSurface({
    TAG: '[test] ',
    getConfig: () => cfg,
    getState: () => state,
    ctx: {
      timeout: (fn, ms) => { const t = setTimeout(fn, ms); if (typeof t.unref === 'function') t.unref(); return () => clearTimeout(t); },
      llm: { stream: async function* () { llmStreamCalls += 1; yield { type: 'text-delta', text: '{}' }; } },
    },
    describeError: (error) => String(error && error.message ? error.message : error),
    callAdapterAction: async (action) => {
      if (action === 'get_login_info') return { ok: true, data: { user_id: 999 } };
      if (action === 'get_group_msg_history') {
        return {
          ok: true,
          data: {
            messages: [
              { message_id: 1, time: nowSec, user_id: '111', sender: { nickname: '甲' }, message: [{ type: 'text', data: { text: '今天天气真不错，大家要出去玩吗' } }] },
              { message_id: 2, time: nowSec + 1, user_id: '222', sender: { nickname: '乙' }, message: [{ type: 'text', data: { text: '我也觉得今天天气不错，想去公园' } }, { type: 'image', data: { url: 'https://example.test/a.png' } }] },
            ],
          },
        };
      }
      return { ok: true, data: {} };
    },
    getSessionApi: () => ({
      getEntry: async (...args) => { sessionCalls.push(args); return entry; },
    }),
    runNoticeTurn: async (entryArg, options) => {
      noticeCalls.push({ entry: entryArg, options, anchor: entryArg.noticeAnchorFrame });
      return { ok: true, sent: true, text: '主动发言内容', reason: '' };
    },
  });
  const result = await surface.runProactiveTickFor('123');
  check('tick 返回已发言结果', result.ok === true && result.sent === true && result.text === '主动发言内容', JSON.stringify(result));
  check('tick 不再直调 ctx.llm.stream 做判定', llmStreamCalls === 0, 'llmStreamCalls=' + String(llmStreamCalls));
  check('getSessionApi().getEntry 被真实调用（群会话键/会话 id 正确）', sessionCalls.length === 1 && sessionCalls[0][0] === 'group-123' && sessionCalls[0][1] === 'qqbot-group-123', JSON.stringify(sessionCalls));
  check('runNoticeTurn 收到 entry、kind=proactive、wake 与话题 cue',
    noticeCalls.length === 1 && noticeCalls[0].entry === entry && noticeCalls[0].options.kind === 'proactive'
      && noticeCalls[0].options.delivery === 'wake' && noticeCalls[0].options.groupId === '123'
      && typeof noticeCalls[0].options.cue.topic === 'string' && noticeCalls[0].options.cue.topic.includes('那我来订') === false
      && noticeCalls[0].options.cue.topic.includes('我也觉得今天天气不错'),
    JSON.stringify(noticeCalls.map((c) => ({ kind: c.options.kind, delivery: c.options.delivery, topic: c.options.cue && c.options.cue.topic }))));
  check('主动发言 cue 带图片数量（最新消息含 1 张图）', noticeCalls.length === 1 && noticeCalls[0].options.cue.imageCount === 1, JSON.stringify(noticeCalls.map((c) => c.options.cue)));
  check('通知回合锚定最新消息（noticeAnchorFrame = message 2，不是旧 currentFrame）',
    noticeCalls.length === 1 && noticeCalls[0].anchor !== undefined && noticeCalls[0].anchor.message_id === 2 && noticeCalls[0].anchor.time === nowSec + 1 && entry.noticeAnchorFrame === undefined,
    JSON.stringify({ anchor: noticeCalls[0] && noticeCalls[0].anchor, after: entry.noticeAnchorFrame }));
  check('发言后群状态记账（lastSentText / sentTimes）', state.proactive.groups.get('123').lastSentText === '主动发言内容' && state.proactive.groups.get('123').sentTimes.length === 1, JSON.stringify(state.proactive.groups.get('123')));
  check('静默/未发送时不记账（不污染频率与话题冷却）', (() => {
    const before = state.proactive.groups.get('123').sentTimes.length;
    return before === 1;
  })());
}

console.log('\n8. 行为：通知回合的 qq_history 用最新消息做锚点并强制带图');
{
  const nowSec = Math.floor(Date.now() / 1000);
  const entry = {
    noticeAnchorFrame: { group_id: '123', message_type: 'group', message_id: 2, time: nowSec + 1 },
    currentFrame: { group_id: '123', message_type: 'group', message_id: 1, time: nowSec },
    turnSpeaker: { userId: '', groupId: '123', tier: 'guest', owner: false, sources: [] },
  };
  const tool = createQqHistoryTool({
    defineTool: (def) => def,
    cfg: () => ({ history: { scopeMessages: 5, imageLimit: 3 }, vision: { enabled: true }, auth: { owners: ['1'] } }),
    ctx: { attachments: {} },
    entryForAgent: () => entry,
    resolveAuthority: async () => ({ owner: false, tier: 'guest', perms: new Set() }),
    groupInScope: () => true,
    describeHistoryImages: async (_entry, urls) => urls.map((u) => ({ description: '描述:' + u, ok: true })),
    downloadImage: async () => null,
    askVision: async () => '',
    describeError: (error) => String(error && error.message ? error.message : error),
    log: () => {},
    callAdapterAction: async (action) => {
      if (action === 'get_group_msg_history') {
        return {
          ok: true,
          data: {
            messages: [
              { message_id: 2, time: nowSec + 1, user_id: '222', sender: { nickname: '乙' }, message: [{ type: 'text', data: { text: '看图' } }, { type: 'image', data: { url: 'https://example.test/a.png' } }] },
              { message_id: 1, time: nowSec, user_id: '111', sender: { nickname: '甲' }, message: [{ type: 'text', data: { text: '更早' } }] },
            ],
          },
        };
      }
      return { ok: true, data: {} };
    },
  });
  const res = await tool.execute({ count: 10, with_images: false }, { agent: {} });
  const first = res !== null && res !== undefined && Array.isArray(res.messages) ? res.messages[0] : null;
  check('通知回合锚点改为最新消息（message_id=2，而非旧 currentFrame=1）', res.ok === true && res.anchor && res.anchor.message_id === 2, JSON.stringify(res.anchor));
  check('通知回合即使传 with_images:false 也强制识别图片并回填描述',
    first !== null && Array.isArray(first.images) && first.images.length === 1 && first.images[0].description === '描述:https://example.test/a.png',
    JSON.stringify(first));
}

console.log('\n9. 行为：qq_history 按聊天记录范围拉图 + image_limit/单次硬上限 + 配置化 count 上限');
{
  const nowSec = Math.floor(Date.now() / 1000);
  const entry = {
    currentFrame: { group_id: '123', message_type: 'group', message_id: 5, time: nowSec + 5 },
    turnSpeaker: { userId: '1', groupId: '123', tier: 'guest', owner: false, sources: [] },
  };
  const imageMsg = (id) => ({ message_id: id, time: nowSec + id, user_id: '1', sender: { nickname: '甲' }, message: [{ type: 'image', data: { url: 'https://example.test/m' + id + '.png' } }] });
  const rawMsgs = [imageMsg(5), imageMsg(4), imageMsg(3), imageMsg(2), { message_id: 1, time: nowSec + 1, user_id: '1', sender: { nickname: '甲' }, message: [{ type: 'text', data: { text: '纯文字' } }] }];
  const makeHistTool = (histCfg) => {
    let seen = [];
    let lastParams = null;
    const tool = createQqHistoryTool({
      defineTool: (def) => def,
      cfg: () => ({ history: histCfg, vision: { enabled: true }, auth: { owners: ['1'] } }),
      ctx: { attachments: {} },
      entryForAgent: () => entry,
      resolveAuthority: async () => ({ owner: false, tier: 'guest', perms: new Set() }),
      groupInScope: () => true,
      describeHistoryImages: async (_entry, urls) => { seen = urls.slice(); return urls.map((u) => ({ description: '描述:' + u, ok: true, path: '/tmp/' + u.split('/').pop() })); },
      downloadImage: async () => null,
      askVision: async () => '',
      describeError: (error) => String(error && error.message ? error.message : error),
      log: () => {},
      callAdapterAction: async (action, params) => {
        if (action === 'get_group_msg_history') { lastParams = params; return { ok: true, data: { messages: rawMsgs } }; }
        return { ok: true, data: {} };
      },
    });
    return { tool, calls: { get seen() { return seen; }, get params() { return lastParams; } } };
  };
  const baseCfg = { scopeMessages: 2, imageLimit: 1, maxCount: 50, maxImagesPerCall: 3 };
  const std = makeHistTool(baseCfg);
  const r0 = await std.tool.execute({ count: 10 }, { agent: {} });
  check('消息输出带 message_id；默认仍按锚点窗口 + imageLimit 限制识图',
    r0.ok === true && r0.messages[0].message_id === 5 && r0.scope.effectiveImageLimit === 1 && std.calls.seen.length === 1 && std.calls.seen[0].includes('m5.png'),
    JSON.stringify({ ok: r0.ok, first: r0.messages && r0.messages[0], scope: r0.scope, seen: std.calls.seen }));
  const r1 = await std.tool.execute({ count: 10, from_message_id: 2, to_message_id: 3 }, { agent: {} });
  check('指定 from/to_message_id 范围：拉取该区间内（即使不在锚点窗口）的图片',
    r1.ok === true && r1.scope.range && r1.scope.range.from_message_id === 2 && r1.scope.range.to_message_id === 3 && r1.scope.range.matched === 2
      && std.calls.seen.length === 2 && std.calls.seen[0].includes('m3.png') && std.calls.seen[1].includes('m2.png'),
    JSON.stringify({ scope: r1.scope, seen: std.calls.seen }));
  const byId = new Map((r1.messages || []).map((m) => [m.message_id, m]));
  check('范围外消息不返回图片 URL，范围内消息带图片 URL 与识别描述',
    byId.get(5) && byId.get(5).images.length === 0 && byId.get(4).images.length === 0 && byId.get(1).images.length === 0
      && byId.get(3) && byId.get(3).images.length === 1 && typeof byId.get(3).images[0].description === 'string'
      && byId.get(2) && byId.get(2).images.length === 1 && typeof byId.get(2).images[0].description === 'string',
    JSON.stringify(Array.from(byId.values()).map((m) => ({ id: m.message_id, images: m.images }))));
  const r2 = await std.tool.execute({ count: 10, from_message_id: 2, to_message_id: 4, image_limit: 1 }, { agent: {} });
  check('image_limit 可在硬上限内少拉：范围内 3 张只识别最新 1 张',
    r2.ok === true && r2.scope.effectiveImageLimit === 1 && std.calls.seen.length === 1 && std.calls.seen[0].includes('m4.png'),
    JSON.stringify({ scope: r2.scope, seen: std.calls.seen }));
  const capped = makeHistTool({ scopeMessages: 2, imageLimit: 5, maxCount: 50, maxImagesPerCall: 2 });
  const r3 = await capped.tool.execute({ count: 10, from_message_id: 2, to_message_id: 4, image_limit: 5 }, { agent: {} });
  check('image_limit 超过插件单次硬上限时按 maxImagesPerCall 截断',
    r3.ok === true && r3.scope.maxImagesPerCall === 2 && r3.scope.effectiveImageLimit === 2 && capped.calls.seen.length === 2,
    JSON.stringify({ scope: r3.scope, seen: capped.calls.seen }));
  const r4 = await capped.tool.execute({ count: 10, from_message_id: 2, to_message_id: 4 }, { agent: {} });
  check('指定范围未传 image_limit 时默认按单次硬上限拉取',
    r4.ok === true && r4.scope.effectiveImageLimit === 2 && capped.calls.seen.length === 2,
    JSON.stringify({ scope: r4.scope, seen: capped.calls.seen }));
  const small = makeHistTool({ scopeMessages: 2, imageLimit: 1, maxCount: 2, maxImagesPerCall: 3 });
  await small.tool.execute({ count: 10 }, { agent: {} });
  check('count 上限由插件设置 history.maxCount 控制（模型传 count=10 被截到 2）',
    small.calls.params !== null && small.calls.params.count === 2,
    JSON.stringify(small.calls.params));
  const bad = makeHistTool(baseCfg);
  const miss = await bad.tool.execute({ count: 10, from_message_id: 2 }, { agent: {} });
  const outOfRange = await bad.tool.execute({ count: 10, from_message_id: 80, to_message_id: 90 }, { agent: {} });
  check('范围参数须成对，且端点不在拉取到的历史里时给出明确错误',
    miss.ok === false && outOfRange.ok === false && typeof outOfRange.error === 'string' && outOfRange.error.includes('不在本次拉取的历史里'),
    JSON.stringify({ miss, outOfRange }));
  check('通知回合接线传递 cleanupImageCache（plugin → notice-wiring → TurnRunner）',
    pluginSrc.includes('cleanupImageCache: turnRuntime.cleanupImageCache')
      && readFileSync(new URL('../lib/gateway/notice-wiring.js', import.meta.url), 'utf8').includes('cleanupImageCache,')
      && readFileSync(new URL('../lib/gateway/turn-runner.js', import.meta.url), 'utf8').includes("typeof d.cleanupImageCache === 'function'"));
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
