// 主动发言的表面层：配置读取、排程、确定性闸门与一次 tick 的编排（P1-2 起不再直调 LLM）。
// 「要不要说」改由常规会话回合里的模型决定（经 SessionNoticeService 投递 notice → TurnRunner），
// 本模块只负责「什么时候问一次、问哪个群、闸门是否放行、真实出站后记账」。
import {
  nowMinutes as proactiveNowMinutes, isQuiet as proactiveIsQuiet, normalizeMessages as proactiveNormalizeMessages,
  newerThan as proactiveNewerThan, allowSend as proactiveAllowSend,
  analyzeEvent as proactiveAnalyzeEvent, topicKey as proactiveTopicKey, topicRepeated as proactiveTopicRepeated,
  resolveStageModels as proactiveResolveStageModels,
} from '../session/proactive.js';
import { resolveAdapterClient } from './adapter-client.js';

/** 把最新一条消息压成一句短话题提示（只进行内摘要，不进系统上下文）。 */
function topicHintOf(text) {
  const clean = String(text === undefined || text === null ? '' : text)
    .replace(/\[(?:图片(?:<[^>]*>)?|表情)\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.slice(0, 40);
}

export function createProactiveSurface(deps) {
  const { TAG, getConfig, getState, ctx, describeError, getSessionApi, runNoticeTurn } = deps;
  const adapter = resolveAdapterClient(deps);
  const log = (typeof deps !== 'undefined' && deps !== null && typeof deps.log === 'function') ? deps.log : (line) => console.log(TAG + ' ' + line);
  const logError = (typeof deps !== 'undefined' && deps !== null && typeof deps.logError === 'function') ? deps.logError : (line) => console.error(TAG + ' ' + line);
  // runNoticeTurn：把「主动发言」包装成一个常规会话通知回合（notice → TurnRunner → OutboundService），
  // 由 gateway/turn-runner.js 提供。缺了就当主动发言不可用（记录一次告警，不影响其它功能）。
  if (typeof runNoticeTurn !== 'function') {
    logError('主动发言缺 runNoticeTurn 依赖：无法触发通知回合，主动发言将不可用');
  }
  // 依赖名对不上时（历史上就写错过一次：调用方传了 sessionApi），别等到 15 分钟后第一次主动发言
  // 才在日志里冒一句「is not a function」——启动时就说清楚，功能会降级但不影响收发消息。
  if (typeof getSessionApi !== 'function') {
    logError('主动发言缺 getSessionApi 依赖：取不到会话条目，主动发言将不可用');
  }
  // 只在「开关打开 + 显式列群 + 不在免打扰 + 新消息够多 + 频率没超」时才发一次通知；
  // 要不要接、接什么话题由常规回合里的模型判断（静默就只输出 [静默]）。
  function proactiveConfig() {
    const p = getConfig().proactive;
    return (p === null || p === undefined) ? {} : p;
  }

  function proactiveGroupList() {
    const p = proactiveConfig();
    const list = Array.isArray(p.groups) ? p.groups : [];
    const out = [];
    for (const item of list) {
      const id = String(item === undefined || item === null ? '' : item).trim();
      if (id !== '' && out.indexOf(id) < 0) out.push(id);
    }
    return out;
  }

  function stopProactive() {
    if (getState().proactive.timer !== null) {
      try { getState().proactive.timer(); } catch (error) { /* 已经触发过 */ }
      getState().proactive.timer = null;
    }
  }

  function scheduleProactive() {
    stopProactive();
    // 配置可能刚被改过（热更新会重跑这里），缺项告警重新判断，不要因为旧的 warned 而哑掉。
    getState().proactive.warned = '';
    const p = proactiveConfig();
    if (p.enabled !== true) { getState().proactive.banner = ''; return; }
    const groups = proactiveGroupList();
    if (groups.length === 0) {
      log('主动发言已开启但没配置群号（proactive.groups），跳过');
      return;
    }
    const minutes = Math.max(5, Number(p.intervalMinutes) > 0 ? Number(p.intervalMinutes) : 60);
    const base = minutes * 60000;
    const loop = async () => {
      try { await runProactiveTick(); }
      catch (error) { log('主动发言检查失败（忽略）：' + describeError(error)); }
      // 这一轮 tick 可能在 await 期间跨过了插件卸载/重挂：那时 ctx.timeout 会抛
      // "cannot get required service in inactive context"，而 timer 回调丢弃返回值，
      // 抛出来就是 unhandled rejection —— Node 24 默认直接 exit 1，整个宿主陪葬。
      if (getState().stopping === true) return;
      const jitter = Math.floor(base * 0.2 * Math.random());
      try { getState().proactive.timer = ctx.timeout(loop, base + jitter); }
      catch (error) { log('主动发言不再排下一轮（插件已卸载）：' + describeError(error)); }
    };
    getState().proactive.timer = ctx.timeout(loop, Math.floor(base * 0.5));
    const stage = proactiveResolveStageModels(p, null);
    const label = (s) => (s.provider !== '' && s.model !== '') ? (s.provider + '/' + s.model) : '群会话模型';
    const stageLabel = stage.twoStage === true
      ? ('，两段式（判断并入常规回合 / 发言 ' + label(stage.speak) + '）')
      : '，单段式（判断与发言都在常规回合内）';
    // 任何 volatile 字段改动都会重跑这里，横幅只在内容真的变了时才打，避免刷屏。
    const banner = '每 ' + minutes + ' 分钟看一次，群=' + groups.join(',')
      + '，首次检查约 ' + Math.round(minutes / 2) + ' 分钟后' + stageLabel;
    if (banner !== getState().proactive.banner) {
      getState().proactive.banner = banner;
      log('主动发言已开启：' + banner);
    }
  }

  function proactiveGroupState(groupId) {
    let s = getState().proactive.groups.get(groupId);
    if (s === undefined) {
      // busy：正在跑「主动触发回合」时不再重复触发（一个群同时只能有一个主动回合）。
      s = { lastSeenTime: 0, lastSentAt: 0, lastSentText: '', sentTimes: [], lastDecision: '', topics: [], sentTexts: [], busy: false };
      getState().proactive.groups.set(groupId, s);
    }
    return s;
  }

  async function runProactiveTick() {
    const p = proactiveConfig();
    if (p.enabled !== true) return;
    if (getState().connected !== true) return;
    if (proactiveIsQuiet(proactiveNowMinutes(new Date()), p.quietHours)) return;
    for (const groupId of proactiveGroupList()) {
      try { await proactiveConsiderGroup(groupId, p); }
      catch (error) { log('主动发言（群 ' + groupId + '）失败（忽略）：' + describeError(error)); }
    }
  }

  async function proactiveSelfId() {
    if (getState().proactive.selfId !== null) return getState().proactive.selfId;
    try {
      const info = await adapter.getLoginInfo({}, 8000);
      if (info.ok === true && info.data !== null && info.data !== undefined && info.data.user_id !== undefined) {
        getState().proactive.selfId = String(info.data.user_id);
      }
    } catch (error) { /* 取不到就按未知处理 */ }
    return getState().proactive.selfId;
  }

  // 配置不全时只告警一次，避免每轮刷屏；改完配置重启会重新判断。
  function warnProactiveIncomplete(missing) {
    const signature = missing.join('|');
    if (getState().proactive.warned === signature) return;
    getState().proactive.warned = signature;
    log('主动发言不会真的发言：缺少 ' + missing.join('、')
      + '。可在插件设置「能力 → 对话与人格 → 主动发言」里用下拉选一个 provider/模型，留空则跟随群会话模型。');
  }

  /** 一个会话条目对应的模型选项（没装模型路由时返回 null）。 */
  const optionsOfEntry = (entry) => (entry !== null && entry !== undefined && entry.agent !== null && entry.agent !== undefined
    && entry.agent.options !== null && entry.agent.options !== undefined) ? entry.agent.options : null;

  /**
   * 取该群对应的**会话条目**。
   *
   * 会话查找/建会话统一走 SessionService（convos 唯一 owner，P1-3）：routeOf 复用
   * gateway/target.js 的纯函数（safeSessionId 净化 + perChatSession 归并），不再手写
   * 'qqbot-' + scopeKey 绕过 safeSessionId。
   */
  async function proactiveEntry(groupId) {
    const api = (typeof getSessionApi === 'function') ? getSessionApi() : null;
    if (api === null || api === undefined) return null;
    const scopeKey = 'group-' + String(groupId);
    // 1) 非分流配置下的主会话；2) 分流配置下 owner / guest 两条
    // （只经 SessionService 的只读接口找条目；单测桩没有新方法时跳过候选查找，冷启动走 getEntry）。
    const keys = (typeof api.groupEntryKeys === 'function')
      ? api.groupEntryKeys(groupId)
      : [scopeKey, scopeKey + '@owner', scopeKey + '@guest'];
    const candidates = (typeof api.entryForKey === 'function')
      ? keys.map((key) => api.entryForKey(key))
      : [];
    for (const entry of candidates) {
      if (optionsOfEntry(entry) !== null) return entry;
    }
    // 3) 冷启动：按和收消息时一样的入口建（不分流时就是这样）
    // 分流模式下会话键是 group-x@owner / group-x@guest，这里判断不了该算哪一档，
    // 硬建只会留下一条收消息时永远用不到的孤儿会话——直接放弃，交给告警提示去指定模型。
    const split = String(getConfig().auth.ownerPreset || '').trim() !== '' || String(getConfig().auth.guestPreset || '').trim() !== '';
    if (split) {
      log('主动发言：会话按 owner/guest 分流，无法确定该用哪条群会话，跳过冷启动建会话');
      return null;
    }
    try {
      const route = (typeof api.routeOf === 'function')
        ? api.routeOf({ message_type: 'group', group_id: String(groupId), user_id: '' })
        : {
          entryKey: getConfig().perChatSession ? scopeKey : 'shared',
          sessionId: getConfig().perChatSession ? 'qqbot-' + scopeKey : 'qqbot-shared',
          preset: getConfig().agentPreset,
        };
      const fixedTitle = (getConfig().session !== null && getConfig().session !== undefined && getConfig().session.fixedName === true)
        ? '群聊_' + String(groupId) : null;
      return await api.getEntry(route.entryKey, route.sessionId, route.preset, fixedTitle);
    } catch (error) {
      log('主动发言：取会话条目失败（' + describeError(error) + '）');
      return null;
    }
  }

  async function proactiveConsiderGroup(groupId, p) {
    const st = proactiveGroupState(groupId);
    const verbose = p.verbose === true;
    const now = Date.now();
    const gate = proactiveAllowSend({ now, sentTimes: st.sentTimes, lastSentAt: st.lastSentAt, maxPerHour: p.maxPerHour, maxPerDay: p.maxPerDay, minGapMinutes: p.minGapMinutes });
    if (gate.ok !== true) { if (verbose) log('主动发言跳过（' + groupId + '）：' + gate.reason); return; }
    const windowSize = Math.max(5, Math.min(100, Math.floor(Number(p.windowMessages) || 30)));
    const result = await adapter.getGroupMessageHistory({ group_id: Number(groupId), count: windowSize }, 8000);
    if (result.ok !== true) { if (verbose) log('主动发言取历史失败（' + groupId + '）'); return; }
    const raw = result.data !== null && result.data !== undefined && Array.isArray(result.data.messages) ? result.data.messages : [];
    const selfId = await proactiveSelfId();
    const messages = proactiveNormalizeMessages(raw, selfId === null ? '' : selfId);
    const fresh = proactiveNewerThan(messages, st.lastSeenTime).filter((m) => m.isSelf !== true);
    for (const m of messages) { if (m.time > st.lastSeenTime) st.lastSeenTime = m.time; }
    const minNew = Math.max(1, Math.floor(Number(p.minNewMessages) || 6));
    if (fresh.length < minNew) { if (verbose) log('主动发言跳过（' + groupId + '）：新消息 ' + fresh.length + ' < ' + minNew); return; }
    // 事件闸（可关）：过气的、只是应答一句的、自己刚说过的，都不接——避免对同一件事重复回复。
    const eventGuard = p.eventGuard !== false;
    let event = { ok: true, reason: '', ageMinutes: 0, eventTime: 0 };
    if (eventGuard === true) {
      event = proactiveAnalyzeEvent(messages, { nowSec: Math.floor(Date.now() / 1000), staleMinutes: p.staleMinutes });
      if (event.ok !== true) { if (verbose) log('主动发言跳过（' + groupId + '）：' + event.reason); return; }
    }
    // 话题闸：冷却时间内说过同一件事（哪怕换了说法）就不再重复。
    // 话题不再由独立判断模型给出：取最新一条新消息的文本做确定性话题键（配合事件闸控制重复率）。
    const lastFresh = fresh.length > 0 ? fresh[fresh.length - 1] : null;
    // 主动发言锚点 = 最新一条新消息（不是上一次真正 @ 机器人的 entry.currentFrame）。
    // qq_history 在通知回合会用它做锚点，窗口才会覆盖最新消息（以及其中的图片）；
    // 同时统计最近 fresh 消息里的图片数，写进 notice 提示模型保持 with_images=true。
    const rawById = new Map();
    for (const m of raw) {
      if (m !== null && typeof m === 'object' && m.message_id !== undefined && m.message_id !== null) rawById.set(Number(m.message_id), m);
    }
    let freshImageCount = 0;
    for (const m of fresh.slice(-5)) {
      const rm = rawById.get(Number(m.id));
      if (rm === undefined || rm === null) continue;
      if (Array.isArray(rm.message)) {
        for (const seg of rm.message) {
          if (seg !== null && typeof seg === 'object' && String(seg.type ?? '').toLowerCase() === 'image') freshImageCount += 1;
        }
      } else if (Array.isArray(rm.image_urls)) {
        freshImageCount += rm.image_urls.length;
      }
    }
    const topicKey = proactiveTopicKey(lastFresh === null ? '' : lastFresh.text);
    if (eventGuard === true && proactiveTopicRepeated(topicKey, st.topics, { now: Date.now(), cooldownMinutes: p.topicCooldownMinutes }) === true) {
      log('主动发言跳过（' + groupId + '）：话题「' + topicKey + '」在冷却时间内已经说过');
      return;
    }
    const entry = await proactiveEntry(groupId);
    if (entry === null || entry === undefined) { if (verbose) log('主动发言跳过（' + groupId + '）：取不到群会话'); return; }
    // 发言阶段模型（可选的两段式配置）：判断已并入常规回合，speakModel 仍由 TurnRunner 在通知回合内临时切换。
    const stageModels = proactiveResolveStageModels(p, optionsOfEntry(entry));
    if (stageModels.twoStage === true && stageModels.speak.missing.length > 0) { warnProactiveIncomplete(stageModels.speak.missing); return; }
    const speakModel = stageModels.twoStage === true && stageModels.speak.missing.length === 0
      ? { provider: stageModels.speak.provider, model: stageModels.speak.model }
      : null;
    const topicText = lastFresh === null ? '' : topicHintOf(lastFresh.text);
    const recentTopics = st.topics.map((item) => item.key).filter((key) => String(key).length > 0).slice(-3);
    if (p.dryRun === true) {
      log('主动发言（演练，不触发通知回合）→ 群 ' + groupId + '：话题「' + (topicText || '最近群聊') + '」');
      return;
    }
    if (typeof runNoticeTurn !== 'function') {
      log('主动发言（' + groupId + '）：缺少 runNoticeTurn 依赖，跳过');
      return;
    }
    if (st.busy === true) { if (verbose) log('主动发言跳过（' + groupId + '）：上一次主动回合还没跑完'); return; }
    st.busy = true;
    const previousNoticeAnchor = entry.noticeAnchorFrame;
    if (lastFresh !== null) {
      entry.noticeAnchorFrame = {
        group_id: String(groupId),
        message_type: 'group',
        message_id: lastFresh.id,
        time: lastFresh.time,
      };
    }
    let outcome = null;
    try {
      outcome = await runNoticeTurn(entry, {
        kind: 'proactive',
        cue: { topic: topicText, recentTopics, imageCount: freshImageCount },
        groupId: String(groupId),
        delivery: 'wake',
        dedupeKey: 'proactive:' + String(groupId) + ':' + String(topicKey || event.eventTime || Date.now()),
        model: speakModel,
        strategy: true,
      });
    } catch (error) {
      log('主动发言（' + groupId + '）：触发回合失败（' + describeError(error) + '）');
    } finally {
      if (previousNoticeAnchor === undefined) delete entry.noticeAnchorFrame;
      else entry.noticeAnchorFrame = previousNoticeAnchor;
      st.busy = false;
    }
    if (outcome === null || outcome === undefined || outcome.sent !== true) {
      // 空回复 / 静默标记 / 超时 / 去重拒绝：都不发消息、不计入频率与话题冷却。
      if (verbose) {
        const why = (outcome !== null && outcome !== undefined && outcome.reason) ? outcome.reason : 'no-outcome';
        log('主动发言（' + groupId + '）：本轮没有发言（' + why + '）');
      }
      return;
    }
    const sentAt = Date.now();
    const sentText = String(outcome.text === undefined || outcome.text === null ? '' : outcome.text);
    st.lastSentAt = sentAt;
    st.lastSentText = sentText;
    st.sentTexts = (Array.isArray(st.sentTexts) ? st.sentTexts : []).concat([sentText]).slice(-5);
    st.topics = (Array.isArray(st.topics) ? st.topics : []).concat([{ at: sentAt, key: topicKey }]).slice(-20);
    st.lastDecision = topicKey;
    st.sentTimes.push(sentAt);
    st.sentTimes = st.sentTimes.filter((t) => sentAt - t < 86400000);
    log('主动发言 → 群 ' + groupId + (topicText === '' ? '' : '（' + topicText + '）') + '：' + sentText);
  }

  /**
   * 调试钩子：立刻对指定群跑一次主动发言判定/通知回合。
   *
   * 与定时 tick 走同一个 proactiveConsiderGroup，所以行为一致——只是由人手动触发，
   * 不用等 15 分钟一轮，也不用凑够 minNewMessages。返回结构化结果方便一边测一边看。
   *
   * @param groupId - 要触发的群号（必须已在 proactive.groups 里）
   * @returns 结果对象（ok / groupId / sent / text / reason）
   */
  async function runProactiveTickFor(groupId) {
    const p = proactiveConfig();
    const id = String(groupId === undefined || groupId === null ? '' : groupId).trim();
    if (id === '') return { ok: false, reason: '没有指定群号' };
    if (p.enabled !== true) return { ok: false, groupId: id, reason: '主动发言总开关没开（proactive.enabled）' };
    const listed = proactiveGroupList();
    if (listed.indexOf(id) < 0) return { ok: false, groupId: id, reason: '这个群不在 proactive.groups 里：' + listed.join(',') };
    if (getState().connected !== true) return { ok: false, groupId: id, reason: 'OneBot 还没连上' };
    const st = proactiveGroupState(id);
    const before = String(st.lastSentText === undefined || st.lastSentText === null ? '' : st.lastSentText);
    const beforeAt = Number(st.lastSentAt || 0);
    try { await proactiveConsiderGroup(id, p); }
    catch (error) { return { ok: false, groupId: id, reason: describeError(error) }; }
    const after = String(st.lastSentText === undefined || st.lastSentText === null ? '' : st.lastSentText);
    const sent = after !== before || Number(st.lastSentAt || 0) !== beforeAt;
    // 内容可能和上次一模一样（例如复述同一句），所以用 lastSentAt 的变化判「这次真发了」。
    return { ok: true, groupId: id, sent, text: sent ? after : '', reason: sent ? '' : '本轮没有发言（跳过原因见 verbose 日志）' };
  }
  return { scheduleProactive, stopProactive, runProactiveTickFor };
}
