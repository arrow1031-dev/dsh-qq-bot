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
import { readFileSync } from 'node:fs';
import { createProactiveSurface } from '../lib/gateway/proactive-surface.js';
import { createHostPersonaReader, pickPersonaText, HOST_PERSONA_SECTION } from '../lib/gateway/host-persona.js';
import { boundNoticeSummary } from '../lib/gateway/turn-runtime.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

const surfaceSrc = readFileSync(new URL('../lib/gateway/proactive-surface.js', import.meta.url), 'utf8');
const pluginSrc = readFileSync(new URL('../lib/gateway/plugin.js', import.meta.url), 'utf8');
const toolsSrc = readFileSync(new URL('../lib/tools/index.js', import.meta.url), 'utf8');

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
      runProactiveTurn: async () => ({ ok: true, text: '回合产出', reason: '' }),
    });
    if (typeof surface.stopProactive === 'function') surface.stopProactive();
  } finally {
    console.error = originalError;
  }
  check('依赖齐时没有缺依赖告警', errors.length === 0, JSON.stringify(errors));
}

console.log('\n5. 宿主人格段：只认 soul:persona');
{
  const assembly = {
    sections: [
      { name: 'deployment:system', text: '你是助手' },
      { name: 'deployment:persona', text: '宿主人设（不取）' },
      { name: 'deployment:persona-prefix', text: '前缀人设（不取）' },
      { name: 'soul:memory', text: '大量记忆内容（不取）' },
      { name: 'soul:persona', text: '鲸鱼娘女仆' },
      { name: 'tools:list', text: '工具清单（不取）' },
    ],
  };
  const text = pickPersonaText(assembly);
  check('取到 soul:persona', text === '鲸鱼娘女仆', text);
  check('不掺别的段（人设 / 记忆 / 工具）', !text.includes('宿主人设') && !text.includes('前缀人设') && !text.includes('大量记忆内容') && !text.includes('工具清单'), text);
  check('段顺序无关（排在后面也能取到）', pickPersonaText({ sections: [{ name: 'soul:persona', text: '甲' }, { name: 'x', text: '乙' }] }) === '甲');
  check('没有该段时返回空串', pickPersonaText({ sections: [{ name: 'deployment:persona', text: '宿主人设' }] }) === '');
  check('异常入参不炸', pickPersonaText(null) === '' && pickPersonaText({}) === '');
  check('段名常量是 soul:persona', HOST_PERSONA_SECTION === 'soul:persona');
}

console.log('\n6. 读取器：缺服务 / 求值抛错 都降级成空串');
{
  const noService = createHostPersonaReader({ getSystemPrompt: () => undefined });
  check('没有 systemPrompt 服务时返回空串', (await noService(null)) === '');

  const throwing = createHostPersonaReader({
    getSystemPrompt: () => ({ assemble: async () => { throw new Error('boom'); } }),
    log: () => {},
  });
  check('assemble 抛错时返回空串（不把主动发言搞挂）', (await throwing(null)) === '');

  let seenAgent = 'unset';
  const ok = createHostPersonaReader({
    getSystemPrompt: () => ({ assemble: async (context) => { seenAgent = context && context.agent; return { sections: [{ name: 'soul:persona', text: '鲸鱼娘' }] }; } }),
  });
  const agent = { id: 'agent-1' };
  const text = await ok(agent);
  check('把 agent 交给宿主求值', seenAgent === agent && text === '鲸鱼娘', String(text));
}

console.log('\n7. 主动发言不再拼表情包：正文与配图都归 agent 回合');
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
  check('描述里说明发不发由闸门决定', /发不发由闸门/.test(toolsSrc), '');
  check('描述里限制一次一张', /一次最多一张，别刷屏/.test(toolsSrc), '');
}

console.log('\n8. 主动发言 trigger 的 source 形态：会话通知（notice），不冒充用户');
{
  const turnRuntimeSrc = readFileSync(new URL('../lib/gateway/turn-runtime.js', import.meta.url), 'utf8');
  const bodyStart = turnRuntimeSrc.indexOf('async function runProactiveTurnBody(');
  const bodyEnd = turnRuntimeSrc.indexOf('return { acceptMessage, scheduleImageSweep', bodyStart);
  const body = bodyStart < 0 || bodyEnd < 0 ? '' : turnRuntimeSrc.slice(bodyStart, bodyEnd);
  const triggerMatch = /const trigger\s*=\s*\{([\s\S]*?)\n\s*\};/.exec(body);
  const triggerBlock = triggerMatch === null ? '' : triggerMatch[1];
  check('找得到主动发言 trigger 构造', triggerBlock !== '', '');
  check('主动发言 trigger 的 source.kind 是 qq-proactive', /kind:\s*'qq-proactive'/.test(triggerBlock), triggerBlock.slice(0, 240));
  check('主动发言 trigger 的 source.form 是 notice 且带 summary',
    /form:\s*'notice'/.test(triggerBlock) && /\bsummary\s*:/.test(triggerBlock), triggerBlock.slice(0, 240));
  check('主动发言 trigger 不再用 kind:user 冒充用户', !/kind:\s*'user'/.test(triggerBlock), triggerBlock.slice(0, 240));
  // summary 上限与宿主 CONTRACT 同口径：≤120 字，超长截到 119 + 省略号；不超长原样保留。
  const longSummary = '主动发言：' + '长话题'.repeat(60);
  const bounded = boundNoticeSummary(longSummary);
  check('notice summary 超长截断到 120 字并以省略号收尾',
    bounded.length === 120 && bounded.endsWith('…') && bounded.startsWith('主动发言：长话题'),
    String(bounded.length) + ' / ' + JSON.stringify(bounded.slice(-6)));
  check('notice summary 不超过 120 字时保持原样', boundNoticeSummary('主动发言：接一句') === '主动发言：接一句');
}

console.log('\n9. 行为：一次真实 tick 吃掉 getSessionApi 与 runProactiveTurn 两个依赖');
{
  // 第 1/2 节读源码核对键名；这里让 surface 真跑一次判定 → 触发回合：
  // 取历史 → 调模型出决策 → 通过 getSessionApi().getEntry 取到群会话 → 调 runProactiveTurn。
  // 两个依赖任何一个键名接错，这里都拿不到「已发言」的结果。
  const sessionCalls = [];
  const turnCalls = [];
  let streamCalls = 0;
  const entry = { agent: { options: { provider: 'p', model: 'm' } } };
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
      llm: {
        stream: async function* () {
          streamCalls += 1;
          yield { type: 'text-delta', text: '{"speak": true, "topic": "天气"}' };
        },
      },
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
              { message_id: 2, time: nowSec + 1, user_id: '222', sender: { nickname: '乙' }, message: [{ type: 'text', data: { text: '我也觉得今天天气不错，想去公园' } }] },
            ],
          },
        };
      }
      return { ok: true, data: {} };
    },
    getSessionApi: () => ({
      getEntry: async (...args) => { sessionCalls.push(args); return entry; },
    }),
    runProactiveTurn: async (options) => { turnCalls.push(options); return { ok: true, text: '主动发言内容', reason: '' }; },
  });
  const result = await surface.runProactiveTickFor('123');
  check('tick 返回已发言结果', result.ok === true && result.sent === true && result.text === '主动发言内容', JSON.stringify(result));
  check('判模型只调一次且拿到了会话模型来源', streamCalls === 1, 'streamCalls=' + String(streamCalls));
  check('getSessionApi().getEntry 被真实调用（群会话键/会话 id 正确）', sessionCalls.length === 1 && sessionCalls[0][0] === 'group-123' && sessionCalls[0][1] === 'qqbot-group-123', JSON.stringify(sessionCalls));
  check('runProactiveTurn 收到 entry 与群号/话题', turnCalls.length === 1 && turnCalls[0].entry === entry && turnCalls[0].groupId === '123' && turnCalls[0].topic === '天气', JSON.stringify(turnCalls.map((c) => ({ groupId: c.groupId, topic: c.topic }))));
  check('发言后群状态记账（lastSentText / sentTimes）', state.proactive.groups.get('123').lastSentText === '主动发言内容' && state.proactive.groups.get('123').sentTimes.length === 1, JSON.stringify(state.proactive.groups.get('123')));
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
