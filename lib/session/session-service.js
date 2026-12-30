// 业务模块：会话服务（SessionService）—— convos/entry 唯一 owner。
// 负责：会话路由（routeOf，复用 gateway/target.js + safeSessionId）、entry 生命周期（getEntry/entryForAgent/LRU）、
// 回合队列记账（TurnQueue：queue/pendingTurns/generation/顺序锁）、回合作用域身份（withTurnScope /
// enterGuestTurnScope）、entry 字段写入（inbound 上下文、flow 记账、turns/中断/清理）与被引用消息收集
// （collectReplyContext）。从 lib/session/manager.js 拆出（P1-3）；manager.js 保留旧接口门面转发。

import { promises as fsPromises } from 'node:fs';
import { idValue } from '../gateway/turn-text.js';
import { routeOf as routeOfPure } from '../gateway/target.js';
import { createTurnQueue } from './turn-queue.js';
import { createHash } from 'node:crypto';
import { speakerOf } from '../api/authority.js';
import { resolveAdapterClient } from '../gateway/adapter-client.js';

/**
 * 工作区限定的会话 id：当同名会话已绑在**别的工作区**（典型场景：0.7 时代 workspace=/root
 * 建的会话，升级后工作区变成 QQ_msg）时使用。只改新会话的 id，旧会话原样留着，向前兼容。
 */
export function scopedSessionId(sessionId, scopeKey) {
  const digest = createHash('sha1').update(String(scopeKey)).digest('hex').slice(0, 6);
  return String(sessionId) + '-ws' + digest;
}

/**
 * 会话被**真正删除**之后的接管 id（确定性派生：同一条 QQ 会话永远算出同一个）。
 *
 * 为什么需要它：删除会话时（zh_pro 的回收站语义）DSH 会把仍驻留内存的 live 会话塞进
 * 归档集合隐藏，但它已经从工作区账本里被摘掉了。插件下次拿 sessionRoute 算出的原 id
 * 去 create 时，宿主的 reusable 判定会为 false，于是 createMinted 出一个随机新 id；
 * 而插件下一条消息又会拿原 id 来要 —— 不把新 id 固定下来，就会每条消息新建一条会话。
 * 这里用「原 id + 固定 scope」派生：既避开被删掉的原 id，又保证每次幂等。
 */
export function revivedSessionId(sessionId) {
  const digest = createHash('sha1').update('revived:' + String(sessionId)).digest('hex').slice(0, 6);
  return String(sessionId) + '-r' + digest;
}

/** 会话池上限：每个条目常驻一个 agent + 若干工具遮蔽 effect，公开部署要有天花板。 */
export const SESSION_POOL_MAX = 200;

// ───────────────────────── entry 字段写入的唯一实现（纯函数）─────────────────────────
// 其它业务模块（turn-runtime / proactive / flow-delivery / tools）不再直接写 entry.*：
// 生产路径走 SessionService 方法；单测直接构造 runtime/模块时可用这些同源纯函数兜底。
// 这样字段约束（turnSpeaker 回合结束清理、guest 快照 fail-closed、flowAllow 成对）只维护在一处。

/** 记录入站消息的「最近发言人 / 触发帧 / 群号」快照（非回合作用域）。 */
export function applyInboundContext(entry, input) {
  const data = (input !== null && typeof input === 'object') ? input : {};
  entry.groupId = data.groupId === undefined ? null : data.groupId;
  entry.currentFrame = data.frame === undefined ? null : data.frame;
  entry.speaker = data.speaker === undefined ? null : data.speaker;
}

/** 当前身份快照：回合作用域内的 turnSpeaker 优先，其次最近一条入站消息的 speaker。 */
export function currentSpeakerOf(entry) {
  return speakerOf(entry);
}

/**
 * 用户回合身份作用域：回合进行期间（含工具执行窗口）写 turnSpeaker，回合结束——正常返回、
 * 早退还是抛错——都在 finally 清掉，绝不残留到下一回合。只清自己写进去的那份。
 */
export async function withTurnSpeaker(entry, speaker, task) {
  const scoped = speaker !== undefined && speaker !== null;
  if (scoped === true) entry.turnSpeaker = speaker;
  try {
    return await task();
  } finally {
    if (scoped === true && entry.turnSpeaker === speaker) delete entry.turnSpeaker;
  }
}

/**
 * 主动/系统回合的 guest 身份作用域：回合期间固定 guest 快照 + dshAllowed=false。
 * 正常结束调用 restore() 恢复原 dshAllowed 并清 turnSpeaker；超时/残留回合调用 keep()
 * 保持 guest 快照与 dshAllowed=false（fail-closed，不把拥有者身份还给残留回合）。
 */
export function openGuestTurnScope(entry, ownSnapshot) {
  const previousDshAllowed = entry.dshAllowed;
  entry.turnSpeaker = ownSnapshot;
  entry.dshAllowed = false;
  let closed = false;
  return {
    restore() {
      if (closed === true) return;
      closed = true;
      if (entry.turnSpeaker === ownSnapshot) delete entry.turnSpeaker;
      entry.dshAllowed = previousDshAllowed;
    },
    keep() {
      closed = true;
    },
  };
}

/** 本回合是否允许使用 DSH 内部工具（访客工具闸每次执行现读）。 */
export function setTurnAllowed(entry, allow) {
  entry.dshAllowed = allow === true;
}

/** 回合计数 +1（首轮提示词只在第 1 轮追加）。 */
export function bumpEntryTurns(entry) {
  entry.turns = Number(entry.turns || 0) + 1;
  return entry.turns;
}

/** 新回合开始：清掉上一轮可能残留的「已付码」记账。 */
export function clearEntryFlowAllow(entry) {
  entry.flowAllow = undefined;
}

/** 流程授权闸放行时记一笔「这次调用已付过码」（同名遮蔽 wrapper 据此不再要第二个码）。 */
export function prepayEntryFlowAllow(entry, toolName) {
  if (entry.flowAllow === undefined || entry.flowAllow === null) entry.flowAllow = {};
  entry.flowAllow[toolName] = (Number(entry.flowAllow[toolName]) || 0) + 1;
}

/** 消费一笔「已付码」；没有余额返回 false。 */
export function consumeEntryFlowAllow(entry, toolName) {
  if (entry.flowAllow === undefined || entry.flowAllow === null) return false;
  if (!(Number(entry.flowAllow[toolName]) > 0)) return false;
  entry.flowAllow[toolName] = Number(entry.flowAllow[toolName]) - 1;
  return true;
}

/** 本轮有产物落地（授权工具执行后打标）。 */
export function markEntryFlowArmed(entry, at) {
  entry.flowArmedAt = (at === undefined || at === null) ? Date.now() : at;
}

/** 清掉产物标记（工具失败 / 产物已处理）。 */
export function clearEntryFlowArmed(entry) {
  entry.flowArmedAt = undefined;
}

/** 取走并清空产物标记（flow-delivery 消费；原子读取避免重复投递）。 */
export function takeEntryFlowArmed(entry) {
  const armedAt = entry.flowArmedAt;
  entry.flowArmedAt = undefined;
  return armedAt;
}

export function createSessionService(deps) {
  const { getConfig, ctx, ensureQqMsgWorkspace, ensureSessionWorkspace, sessionWorkdir, describeError, flowGate, qqApproval, archiveApi, storage } = deps;
  const adapter = resolveAdapterClient(deps);
  const TAG = '[dsh-qq-bot]';
  const log = (typeof deps !== 'undefined' && deps !== null && typeof deps.log === 'function') ? deps.log : (line) => console.log(TAG + ' ' + line);
  const logError = (typeof deps !== 'undefined' && deps !== null && typeof deps.logError === 'function') ? deps.logError : (line) => console.error(TAG + ' ' + line);
  const cfg = () => getConfig();
  const state = (deps.state !== null && typeof deps.state === 'object') ? deps.state : {};
  // convos map 由 SessionService 唯一持有/写；state.convos 保持同一引用只作诊断只读出口。
  if (!(state.convos instanceof Map)) state.convos = new Map();
  const convos = state.convos;
  const rawPoolMax = Number(deps.poolMax);
  const poolMax = (Number.isFinite(rawPoolMax) && rawPoolMax > 0) ? Math.floor(rawPoolMax) : SESSION_POOL_MAX;
  // 回合队列：可由 composition root 注入共享实例（auth-flow / turn-runtime 共用同一队列记账）；
  // 单测/旧调用未注入时自建一个，行为一致。
  const turnQueue = (deps.turnQueue !== null && deps.turnQueue !== undefined && typeof deps.turnQueue === 'object'
    && typeof deps.turnQueue.enqueue === 'function')
    ? deps.turnQueue
    : createTurnQueue({ log: logError });

  /**
   * 归档召回（幂等、fail-soft）：这个 QQ 会话若被宿主归档了，先把它拉回可见。
   *
   * 为什么必须做、为什么必须在 create / followup 之前，见 session/session-archive.js
   * 头注释（宿主的 ArchivedSessionGate 会 reject 归档会话的每一步；create 的
   * reusable 判定也把归档会话排除）。开关关掉或没注入召回器时静默跳过。
   */
  async function recallArchived(sessionId) {
    const sessionCfg = cfg().session;
    if (sessionCfg !== undefined && sessionCfg !== null && sessionCfg.recallArchived === false) return;
    if (archiveApi === undefined || archiveApi === null || typeof archiveApi.recall !== 'function') return;
    try {
      await archiveApi.recall(sessionId, '触发消息');
    } catch (error) {
      // 召回器内部已是 fail-soft；这里再包一层 —— 无论发生什么都不该挡住收发。
      log('归档召回异常（忽略）：' + describeError(error));
    }
  }

  function entryForAgent(agent) {
    if (agent === null || agent === undefined) return null;
    for (const item of convos.values()) if (item.agent === agent) return item;
    return null;
  }


  /**
   * 当前工作区对应的 scopeKey（派生 id = f(baseId, scopeKey)：key 一变，同一个 QQ 会话换新 id）。
   *
   * **不含 flowAuth 开关**：那个开关只决定「产物落到会话专属目录还是公共 QQ_msg 目录」，
   * 落点已经由 entry.flowWorkdir 单独承载，不属于会话身份。早先把它算进来的后果是：
   * 用户在设置页拨一下开关 → scopeKey 变化 → 删条目 + cancel 在跑的回合 + 换会话 id；
   * 而且回拨也重建（key 在两个值之间来回永不相等）。旧代码同场景不重建，是明确的回归。
   *
   * 判据固定用「会话公共工作区」：它是稳定的，开关与产物落点都不改变它。
   */
  async function expectedScopeKey() {
    const ws = (typeof ensureQqMsgWorkspace === 'function')
      ? await ensureQqMsgWorkspace()
      : { id: null, path: null };
    if (ws.id !== null && ws.id !== undefined) return 'workspace:' + String(ws.id);
    // 没有 workspace 服务时退化成 cwd：用公共目录，不是会话子目录（后者随开关变）。
    return 'cwd:' + String(ws.path === undefined || ws.path === null ? '' : ws.path);
  }

  /**
   * 入站帧 → 会话路由（入口/主动发言/单测共用的唯一实现）。
   * 复用 gateway/target.js 的纯函数：sessionRoute 的 entryKey/sessionId（safeSessionId 净化）/
   * preset 分流规则 + perChatSession 归并（关闭时统一 'shared' / 'qqbot-shared'）。
   */
  function routeOf(frame) {
    const route = routeOfPure(frame, cfg());
    return { entryKey: route.entryKey, sessionId: route.sessionId, preset: route.preset, tier: route.tier };
  }

  /** 旧名保留：语义与 routeOf 完全一致（门面兼容）。 */
  function sessionRoute(frame) {
    return routeOf(frame);
  }

  /** 主动发言等按群查找既有会话时的候选 entryKey（与历史行为一致：共享 / 主会话 / 分流两档）。 */
  function groupEntryKeys(groupId) {
    const scope = 'group-' + String(groupId);
    if (cfg().perChatSession === false) return ['shared'];
    return [scope, scope + '@owner', scope + '@guest'];
  }

  /** 只读查条目（不存在返回 undefined，不会建会话）。 */
  function entryForKey(key) {
    return convos.get(key);
  }

  /** 只读列出全部条目快照（诊断/工具 status 用；调用方不得通过它改 entry）。 */
  function entries() {
    return Array.from(convos.values());
  }


  /**
   * 收集「被引用（回复）那条消息」里的图片与**正文**。
   *
   * 图片这条早就有了；正文这条是补的：`segmentsToText()` 对 reply 段直接 break
   * （"引用不占正文，否则斜杠指令不在首位"），被引用消息的文本从来没进过会话。
   * 结果用户「引用某条消息 + @bot」时，模型只看到自己那句话（甚至只有一个「评价这段话」），
   * 只能去猜「这段话」指什么 —— 实测 2026-11-20 09:03 那轮它猜成了自己前一轮说的内容，
   * 答完全错位的对象。
   *
   * 只拉**这一条**被引用的消息（不是整段聊天），并且只在真正要触发回合时调一次；
   * 查不到/超时就静默放弃（不能因为引用查询失败就吞掉整条消息）。
   *
   * 安全边界（第三轮审查 B1 的另外两条子项）：
   *   1. 消息 id **不能**用 Number() 归一 —— OneBot 的 id 可能是 `ROBOT1.0_…` 这种字符串，
   *      Number() → NaN → JSON 里变 null，查询必然失败。用 idValue（与 isReplyToSelf 一致）。
   *   2. 拉回来的消息必须**属于本会话**：跨群 / 私聊的消息不能灌进本群上下文
   *      （与 history-auth.js 的跨群鉴权口径一致）。归属不明时只留图片、不留正文。
   */
  async function collectReplyContext(frame) {
    if (frame.reply_to === null || frame.reply_to === undefined) return;
    try {
      // H2：**必须把会话上下文一起带上**。不同协议查一条消息所需的信息不一样：
      //   - OneBot 11：只需 message_id（原样透传实现端）
      //   - Milky：get_message 需要 message_scene + peer_id；只给 message_id 时它会去查入站缓存，
      //     查不到就必失败（而「引用一条窗口外的旧消息」正是本功能的目标场景）
      //   - Satori：message.get 需要 channel_id，同样只认缓存
      //   - OneBot 12 / QQ 官方：没有 get_msg（会明确回 error，不会假装成功）
      // 所以把 group_id / user_id / channel_id 一起传下去，让适配器按自己的能力取用。
      // 复用 isReplyToSelf 已经查回来的那条消息（同一条 id 不该打两次适配器）。
      if (frame.__replyProbe !== undefined && frame.__replyProbe !== null) {
        applyFetchedReply(frame, frame.__replyProbe);
        return;
      }
      const probe = { message_id: idValue(frame.reply_to) };
      if (frame.message_type === 'group' && frame.group_id !== null && frame.group_id !== undefined) probe.group_id = frame.group_id;
      if (frame.message_type === 'private' && frame.user_id !== null && frame.user_id !== undefined) probe.user_id = frame.user_id;
      if (frame.channel_id !== null && frame.channel_id !== undefined) probe.channel_id = frame.channel_id;
      const r = await adapter.getMessage(probe, 8000);
      if (r.ok !== true || r.data === null || r.data === undefined) return;
      applyFetchedReply(frame, r.data);
    } catch { /* 尽力而为：引用查不到不影响本条消息 */ }
  }

  /** 把「已查回来的一条消息」并进 frame（图片 + 正文 + 发送者）。两条路径共用这一份解析。 */
  function applyFetchedReply(frame, data) {
    if (data === null || data === undefined || !Array.isArray(data.message)) return;
    {
      const images = [];
      const texts = [];
      for (const seg of data.message) {
        if (seg === null || typeof seg !== 'object') continue;
        const type = String(seg.type ?? '').toLowerCase();
        if (type === 'image') {
          const url = (seg.data && typeof seg.data.url === 'string') ? seg.data.url : '';
          if (url !== '' && /^https?:\/\//.test(url)) images.push(url);
        } else if (type === 'text') {
          const t = (seg.data && typeof seg.data.text === 'string') ? seg.data.text : '';
          if (t !== '') texts.push(t);
        }
      }
      // 图片先留下（一图一议，不会因为归属不同就把图也丢掉）。
      if (images.length > 0) {
        if (!Array.isArray(frame.replyImageUrls)) frame.replyImageUrls = [];
        frame.replyImageUrls.push(...images);
      }
      // 归属校验：只在能确认「同群 / 同私聊」时并入正文。
      if (sameConversationOf(frame, data) !== true) return;
      const quoted = texts.join('').trim();
      // 正文直接挂在 frame 上，由 turn-runtime 拼进提示词（那里才知道该怎么标注来源、
      // 以及怎么把第三方文本压成不可伪造结构的单行）。
      if (quoted !== '') {
        frame.replyText = quoted;
        const sender = data.sender;
        if (sender !== null && typeof sender === 'object') {
          const name = String(sender.card || sender.nickname || '').trim();
          if (name !== '') frame.reply_sender_name = name;
          // user_id 必须留下：只给昵称的话，名片改成「主人」就能得到
          // 「引用的「主人」的消息」，与真实拥有者的标注无法区分。
          const sid = sender.user_id;
          if (sid !== null && sid !== undefined && String(sid) !== '') frame.reply_sender_uid = String(sid);
        }
      }
    }
  }

  /** 被引用消息是否与本条消息同属一个会话（群号 / 私聊对方一致）。归属不明按「不同」处理。 */
  function sameConversationOf(frame, fetched) {
    if (fetched === null || typeof fetched !== 'object') return false;
    // 适配器给齐了才判：不同适配器字段名不一，任何一种「给不出」都按不可确认处理（fail-closed）。
    const quotedGroup = fetched.group_id;
    const quotedType = fetched.message_type;
    if (frame.message_type === 'group') {
      if (quotedGroup !== null && quotedGroup !== undefined) return String(quotedGroup) === String(frame.group_id);
      if (quotedType !== null && quotedType !== undefined) return String(quotedType) === 'group';
      return false;
    }
    if (frame.message_type === 'private') {
      if (quotedType !== null && quotedType !== undefined) return String(quotedType) === 'private';
      return false;
    }
    return false;
  }


  async function getEntry(entryKey, sessionId, preset, fixedTitle) {
    // —— 会话被真正删除后的接管 ——
    //
    // 删除会话的插件（dsh-session-manager 的 deleteSession）会 detachFromWorkspaces()
    // 摘掉账本槽位、unarchiveSession() 把 id 从归档集合摘掉、再 rm 掉整个会话目录，
    // 但**不会销毁内存里的 live agent**（上游 agents 服务没有卸载 API）。插件内存里的
    // entry 也还在。于是不识别出来的话，getEntry 会一直命中「已有条目」、永远不调 create，
    // 消息就被喂给一个日志目录已经被删掉的旧 agent。
    //
    // 判据只能是「条目在 + 任何工作区账本里都没有它」（单看账本还不够——从没建过的会话
    // 同样不在账本里，那种情况走正常新建，宿主的 observeSession 查不到会自动用原 id 建）。
    let existing = convos.get(entryKey);
    const revived = revivedSessionId(sessionId);
    // 跨工作区冲突后 entry.sessionId 会变成 scoped(baseId) 派生 id，而调用方下次传进来的
    // 仍是最初的 baseId。这类条目属于**同一个会话**，但必须先过一遍被删探测（见下）。
    const baseSessionIdOf = (item) => String(item !== undefined && item !== null && item.baseSessionId !== undefined && item.baseSessionId !== null
      ? item.baseSessionId
      : sessionId);
    const isScopedOfBase = (item) => {
      if (item === undefined || item === null) return false;
      const base = baseSessionIdOf(item);
      if (base === '' || String(item.sessionId) === base) return false;
      return String(item.sessionId).startsWith(base + '-ws');
    };
    if (existing !== undefined && existing.sessionId === revived) {
      // 之前已经因删除派生过 id：条目记着的就是判决，继续用它（派生是确定性的）。
      sessionId = revived;
    } else if (existing !== undefined
      && (existing.sessionId === sessionId || isScopedOfBase(existing))
      && archiveApi !== undefined && archiveApi !== null && typeof archiveApi.isDetached === 'function') {
      // 探测对象是**条目记着的那个 id**，不是本次入参：scoped 条目记的是派生 id，
      // 拿原始 id 去查账本会永远查不到，于是「被删了还在喂死 agent」。
      const candidate = String(existing.sessionId);
      let detached = false;
      try {
        detached = archiveApi.isDetached(candidate) === true;
      } catch (error) {
        // 探测失败按「正常会话」处理：误判重建比不重建更糟。
        log('账本探测失败（按正常会话继续）：' + describeError(error));
      }
      if (detached === true) {
        const scoped = isScopedOfBase(existing);
        log('会话 ' + candidate + ' 已不在工作区账本（被删除），改用 '
          + (scoped ? '原 id 重新派生' : revived) + ' 重建');
        // 丢掉旧条目；cancel 只是停当前回合，那个孤儿 agent 会留在宿主内存里直到重启
        // ——这是宿主侧的已知限制，插件这边只能做到不再引用它。
        convos.delete(entryKey);
        try { if (existing.agent !== null && existing.agent !== undefined && typeof existing.agent.cancel === 'function') existing.agent.cancel({ kind: 'disposed' }); }
        catch { /* 已经结束 */ }
        existing = undefined;
        // scoped 条目：保持入参（原始 id），让下面的正常新建再走一次「冲突→派生」。
        // 这里若改成 revived(原始 id)，会把会话钉在一个不是本工作区的派生 id 上。
        if (scoped !== true) sessionId = revived;
      }
    }

    // 通过被删探测之后，scoped 条目就是这个会话本身：复用，绝不 cancel 重建。
    // 但工作区可能已经换了（换目录 / 换工作区 id），此时旧 scoped id 钉在旧工作区 ——
    // 派生是 (baseId, scopeKey) 的函数。产物归属由 entry.flowWorkdir 单独承载，
    // 与这个 key 无关；这里的一致性检查只是防「同一个会话在两套工作区里分裂成两条历史」。
    if (existing !== undefined && isScopedOfBase(existing)) {
      const recorded = (typeof existing.scopeKey === 'string') ? existing.scopeKey : '';
      if (recorded !== '') {
        let nowKey = '';
        try {
          nowKey = await expectedScopeKey();
        } catch (error) {
          // 解析不出当前工作区就按「没变」处理：误判重建比钉在旧工作区更糟。
          log('工作区解析失败（沿用现有 scoped 会话）：' + describeError(error));
        }
        if (nowKey !== '' && nowKey !== recorded) {
          log('会话 ' + String(existing.sessionId) + ' 的工作区已变（' + recorded + ' → ' + nowKey + '），重新派生');
          convos.delete(entryKey);
          try { if (existing.agent !== null && existing.agent !== undefined && typeof existing.agent.cancel === 'function') existing.agent.cancel({ kind: 'disposed' }); }
          catch { /* 已经结束 */ }
          existing = undefined;
        }
      }
    }
    if (existing !== undefined && isScopedOfBase(existing)) {
      existing.lastUsedAt = Date.now();
      await recallArchived(String(existing.sessionId));
      return existing.ready;
    }

    if (existing !== undefined && existing.sessionId === sessionId) {
      // 刷新活跃时间：池满时按这个字段淘汰最久未用的（见下面的 LRU 段）。
      existing.lastUsedAt = Date.now();
      // 已有条目同样要召回：agent 可能还活着，但归档判定是宿主**每次 pre-step 现读集合**，
      // 不解除的话这一回合会被直接 reject（QQ 侧表现为消息石沉大海）。
      await recallArchived(sessionId);
      return existing.ready;
    }
    // 条目绑的是别的 id（被删掉的旧 id）：丢掉它，别让消息继续喂给日志目录已不在的 agent。
    if (existing !== undefined) {
      convos.delete(entryKey);
      try { if (existing.agent !== null && existing.agent !== undefined && typeof existing.agent.cancel === 'function') existing.agent.cancel({ kind: 'disposed' }); }
      catch { /* 已经结束 */ }
    }
    const entry = {
      key: entryKey, sessionId, agent: null, turns: 0, generation: 0, lastUsedAt: Date.now(),
      // 原始（未派生的）会话 id：冲突派生 / 删除接管后 entry.sessionId 会变，
      // 但要靠它判断「下次传进来的 id 是不是同一个会话的派生」，所以单独记一份。
      baseSessionId: sessionId,
      queue: Promise.resolve(), pendingTurns: 0, ready: null,
      // 本会话最近一条消息的说话人与身份（qqgroup 工具的鉴权依据）
      speaker: null, groupId: null,
      // 访客工具闸：注册一次，判据是这个可变标志位
      dshAllowed: false, guardUnavailable: false,
    };
    entry.ready = (async () => {
      // 归档召回放在 ready 链里（而不是 getEntry 开头）：上面 convos.get + 下面的 set
      // 必须在同一个 tick 内保持原子，否则两条并发消息会各自发现「没有条目」、
      // 各建一次会话。而召回又必须早于这里的 create —— 宿主的 reusable 判定
      // 把归档会话排除，晚一步就会另建一条会话、历史断在旧 id 上。
      await recallArchived(sessionId);
      // 官方组装路径：create 会幂等地创建/接管会话，resolveAgent 装上默认模型路由
      // 并挂载 Agent preset（人格 + 工具）。直接 agentLoop.create 不装模型路由，
      // 第一次模型请求必然失败。
      // 流程授权打开时，会话独占 QQ_msg/<sessionId>：产物投递要按会话归属文件，
      // 共用工作区根（QQ_msg）分不出哪个文件是这个会话写的——这正是上一轮的跨会话泄密来源。
      // 关着的时候仍走原来的共享分组，行为与 0.11 一致。
      const flowWorkspaceOn = (() => {
        const f = cfg().flowAuth;
        return f !== undefined && f !== null && f.enabled === true;
      })();
      const ws = (flowWorkspaceOn === true && typeof ensureSessionWorkspace === 'function')
        ? await ensureSessionWorkspace(sessionId)
        : await ensureQqMsgWorkspace();
      // 产物要按「真实工作目录」归属，不能按 sessionId 拼：工作区冲突时 entry.sessionId 会被改成
      // scoped，而工作区还挂在原来的路径上，两边一错位产物就永远扫不到。
      entry.flowWorkdir = (flowWorkspaceOn === true) ? ws.path : undefined;
      let request;
      if (ws.id !== null) {
        // 有 workspace 服务：传 workspaceId，DSH 会把会话挂到对应分组。
        request = { sessionId, workspaceId: ws.id };
      } else {
        // 回退：无 workspace 服务时用会话子目录当工作目录。
        const workdir = (ws.path !== undefined && ws.path !== null) ? ws.path : sessionWorkdir(sessionId);
        if (storage !== null && storage !== undefined && typeof storage.ensureDir === 'function') await storage.ensureDir(workdir);
        else await fsPromises.mkdir(workdir, { recursive: true });
        request = { sessionId, cwd: workdir };
      }
      const effectivePreset = preset === undefined ? cfg().agentPreset : preset;
      if (effectivePreset !== '' && effectivePreset !== undefined && effectivePreset !== null) request.agentPreset = effectivePreset;
      let effectiveSessionId = sessionId;
      try {
        await ctx.sessionController.create(request);
      } catch (error) {
        const reason = describeError(error);
        if (reason.indexOf('belongs to') < 0) throw error;
        // 旧版本建的会话绑在别的工作区，DSH 不允许跨工作区复用同一个 id。
        // 不删旧会话（向前兼容），换一个工作区限定的 id 重开；旧历史原样保留。
        // 派生 id 的 scopeKey 必须与 expectedScopeKey() 同源（只用公共工作区），
        // 否则「创建时记的 key」与「下次进来算的 key」永远不相等 → 每条消息都判工作区已变、
        // cancel 活着的 agent 再原地重建（比不修更糟）。
        // 注意这里**不能**用上面的 ws：它按 flowAuth 开关选过分支，而开关只影响产物落点
        // （已由 entry.flowWorkdir 单独承载），不属于会话身份。
        const scopeWs = (typeof ensureQqMsgWorkspace === 'function') ? await ensureQqMsgWorkspace() : ws;
        const scopeKey = scopeWs.id !== null && scopeWs.id !== undefined
          ? ('workspace:' + String(scopeWs.id))
          : ('cwd:' + String(scopeWs.path === undefined || scopeWs.path === null ? sessionWorkdir(sessionId) : scopeWs.path));
        const scoped = scopedSessionId(sessionId, scopeKey);
        log('会话 ' + sessionId + ' 绑在其他工作区（' + reason + '），改用 ' + scoped + '；旧会话保留');
        entry.sessionId = scoped;
        // 记下派生时用的 scopeKey：下次进来要比较它是否变了（变则重派生）。
        entry.scopeKey = scopeKey;
        effectiveSessionId = scoped;
        await ctx.sessionController.create(Object.assign({}, request, { sessionId: scoped }));
      }
      const resolved = await ctx.sessionController.resolveAgent(effectiveSessionId);
      if (resolved === null || resolved === undefined || resolved.error !== undefined) {
        const detail = (resolved !== null && resolved !== undefined && resolved.error)
          ? (resolved.error.message ? resolved.error.message : String(resolved.error.code))
          : 'resolveAgent 没有返回 agent';
        throw new Error(detail);
      }
      entry.agent = resolved.agent;

      // 访客工具闸：只在建 agent 时注册一次。guard 是一个每次执行才求值的函数，
      // 判据放进闭包里的可变标志位 entry.dshAllowed，所以拥有者/访客交替说话时
      // 既不用增删限制，也不会造成工具面抖动（那会多记 request/header、白费 token）。
      const guestAllow = new Set(Array.isArray(cfg().auth.guestToolAllow) ? cfg().auth.guestToolAllow : []);
      try {
        // DSH 0.4-only：agent 上下文里的 tools 一律用 get('tools') 取（直接读属性会被 Guard 拦下）。
        let agentTools;
        try {
          agentTools = (typeof entry.agent.ctx.get === 'function') ? entry.agent.ctx.get('tools') : undefined;
        } catch (error) { agentTools = undefined; }
        if (agentTools === undefined || agentTools === null || typeof agentTools.guard !== 'function') {
          throw new Error('agent 上下文未提供 tools 服务（需用 ctx.get("tools") 获取）');
        }
        // 返回值是「卸下闸门」的 dispose：宿主卸载时会随 effect 一起清，这里不需要自己拿。
        agentTools.guard((exec) => {
          const toolName = (exec !== null && exec !== undefined && typeof exec.name === 'string') ? exec.name : '';
          // 流程授权闸门先于「拥有者放行」：拥有者用高危工具同样要过动态码。
          // 只在拥有者身上生效——访客本来就被下面的访客闸挡掉，不必再叠一层。
          // 只读本回合开始时固化的发言人：entry.speaker 会被后到的消息覆盖，读它等于让晚到的消息改判已有回合。
          const speaker = speakerOf(entry);
          const isOwnerSpeaker = speaker !== undefined && speaker !== null && speaker.owner === true;
          if (isOwnerSpeaker && flowGate !== undefined && flowGate !== null && flowGate.isGated(toolName)) {
            // 先记下「它想跑哪个工具」：随后的 qqauth 申请只能绑这个名字，
            // 用途文本（purpose）由模型自由发挥，不能作为绑定依据。
            if (typeof flowGate.noteBlocked === 'function') flowGate.noteBlocked(String(speaker.userId), toolName);
            // 授权只在「拥有者私聊」里生效：否则群里的同一个 owner 一句话就能把私聊刚发的码花掉，
            // 私聊那边续跑反而 no-grant（而且群消息本来就不该驱动编排工具）。
            if (ownerPrivateNow() !== true) {
              state.stats.flowBlocked += 1;
              log('流程授权闸拦截：' + toolName + '（非拥有者私聊）');
              return '流程授权：这个工具只能在拥有者私聊里驱动（当前会话不允许）';
            }
            const qq = String(speaker.userId);
            const verdict = flowGate.check(qq, toolName);
            if (verdict.allow === true) {
              markEntryFlowArmed(entry);
              // 同名遮蔽的 wrapper 在 dispatch 之后才执行，如果它也去问一次闸门，一次调用就要两个码。
              // 这里记一笔「这次调用已经付过码」，wrapper 只认这笔账。
              prepayEntryFlowAllow(entry, toolName);
              log('流程授权通过：' + toolName + '（' + String(verdict.purpose || '') + '）');
              return undefined;
            }
            state.stats.flowBlocked += 1;
            log('流程授权闸拦截：' + toolName + '（' + verdict.reason + '）');
            // 顺手把「QQ 授权卡」推给主人私聊：点一下「允许一次」即签发一次性授权，
            // 模型重试这个工具就放行。闸门是同步的，不能在这里 await 用户点击，
            // 所以只发卡 + 改提示文案。
            if (qqApproval !== undefined && qqApproval !== null && typeof qqApproval.offer === 'function') {
              try {
                const offered = qqApproval.offer({ qq, toolName });
                if (offered !== null && offered.ok === true) {
                  return '流程授权：已把授权卡发到你的私聊，' + String(offered.seconds)
                    + ' 秒内点「允许一次」，然后重试这个工具就行（点「拒绝」或超时即作废）。';
                }
                log('授权卡未发出：' + String((offered && offered.reason) || 'unknown'));
              } catch (error) {
                log('授权卡发送异常：' + String((error && error.message) || error));
              }
            }
            return flowGate.blockedText(verdict.reason);
          }
          if (entry.dshAllowed === true) return undefined;
          if (guestAllow.has(toolName)) return undefined;

          state.stats.guestBlocked += 1;
          log('访客工具闸拦截：' + toolName);
          return '访客模式：不允许使用 DSH 内部工具 ' + toolName;
        });
      } catch (error) {
        entry.guardUnavailable = true;
        logError('无法安装访客工具闸，将拒绝驱动非拥有者：' + describeError(error));
      }

      // 高危编排工具：DSH 的全局注册在我们这些会话里由插件接管（同名遮蔽）。
      // 遮蔽在建会话时装一次，但闸门判据**每次执行时现读配置**：
      //   - 开关关着 → 直接交给原始工具（行为与 0.11 完全一致，群里/共享会话的拥有者照旧能用）；
      //   - 开关打开 + 拥有者私聊 → 要一次性动态码；
      //   - 开关打开 + 其它会话 → 拒绝（工具还在表里，但调用拿到的是可读的中文拒绝）。
      // 以前「开关只在建会话时算一次」，热切换会留半状态：开→关后群会话的工具仍被摘掉，
      // 关→开时老会话没有遮蔽、守卫又装不上就完全裸奔。现在两个方向都对称。
      const flowOnNow = () => {
        const f = cfg().flowAuth;
        return f !== undefined && f !== null && f.enabled === true;
      };
      const ownerPrivateNow = () => {
        // 判据必须用回合快照：perChatSession=false 时 entryKey 恒为 'shared'，解析 entryKey
        // 会让「拥有者私聊」永远为假（该配置下所有受闸工具都放不了行）。与 tools.js 的
        // ownerPrivateGate 同一口径：快照里 groupId 为空 = 私聊，owner 标记来自同一份配置。
        const speaker = speakerOf(entry);
        if (speaker === undefined || speaker === null) return false;
        if (speaker.owner !== true) return false;
        return speaker.groupId === null || speaker.groupId === undefined;
      };
      // 工具服务要在 try 外面声明：catch 里（遮蔽整体失败时）还要用它做兜底摘除。
      let toolsService; // eslint-disable-line prefer-const
      // 这四只是历史默认值，真正的名单以 flowAuth.gatedTools 为准（用户在设置页能改）；
      // 并集是为了「关掉开关时不重新接管、打开时立刻生效」——运行时再看 isGated。
      const FLOW_TOOL_FALLBACK = ['subagent', 'subagent_fork', 'spawn_teammate', 'workflow'];
      let hijackNames = FLOW_TOOL_FALLBACK.slice();
      try {
        const configuredGated = (flowGate !== undefined && flowGate !== null && typeof flowGate.names === 'function') ? flowGate.names() : [];
        hijackNames = Array.from(new Set(FLOW_TOOL_FALLBACK.concat(configuredGated)));
        // 上一个 try 里的 agentTools 是块级变量，这里必须重新取一次（否则整段会静默失败）。
        try {
          toolsService = (typeof entry.agent.ctx.get === 'function') ? entry.agent.ctx.get('tools') : undefined;
        } catch (error) { toolsService = undefined; }
        if (toolsService === undefined || toolsService === null) throw new Error('agent 上下文未提供 tools 服务');
        // 摘除只作为「遮蔽失败」的兜底：一次摘除不可逆，所以只在开关打开时才做。
        const denyOne = (name) => {
          if (typeof toolsService.restrict !== 'function') return false;
          try {
            ctx.effect(() => toolsService.restrict({ deny: [name] }));
            return true;
          } catch (error) {
            log('摘不掉 ' + name + '（宿主不认识这个工具名）：' + describeError(error));
            return false;
          }
        };
        const hijackOne = (name) => {
          let original;
          try { original = (typeof toolsService.get === 'function') ? toolsService.get(name) : undefined; }
          catch (error) { original = undefined; }
          if (original === undefined || original === null) {
            // 不在可见工具表里：多半是宿主 preset 没这个工具（正常）。开关开着才需要把它挡掉。
            if (flowOnNow() === true) denyOne(name);
            return;
          }
          const wrapped = Object.assign({}, original, {
            async execute(args, exec) {
              // 关着：原样交给原始工具，连身份都不看（0.11 行为）。
              if (flowOnNow() !== true) return original.execute(args, exec);
              // 接管与要码必须是同一份判据：以前这里不看 isGated，于是把 subagent 从
              // gatedTools 里删掉后 guard 放行、这一层仍照旧拦截（配置说了不算）。
              if (flowGate === undefined || flowGate === null || typeof flowGate.isGated !== 'function' || flowGate.isGated(name) !== true) {
                return original.execute(args, exec);
              }
              const speaker = speakerOf(entry);
              // guard 可能没装（tools 服务不可用时这一层兜底）：这里也把工具名记下来，
              // 保证之后的授权申请一定绑到「真正要跑的工具」。
              if (speaker !== undefined && speaker !== null && typeof flowGate.noteBlocked === 'function') {
                flowGate.noteBlocked(String(speaker.userId), name);
              }
              if (ownerPrivateNow() !== true) {
                throw new Error('流程授权：这个工具只能在拥有者私聊里驱动（当前会话不允许）');
              }
              if (speaker === undefined || speaker === null || speaker.owner !== true) {
                throw new Error('流程授权：这个工具只允许拥有者本人在私聊里驱动');
              }
              // 上一层 guard 付过码的，直接执行（否则一次调用要吃两个 grant，等于永远跑不起来）；
              // 只有在 guard 没装或没拦的时候才现问一次闸门。
              const prepaid = consumeEntryFlowAllow(entry, name);
              if (prepaid !== true) {
                const verdict = (flowGate === undefined || flowGate === null)
                  ? { allow: true }
                  : flowGate.check(String(speaker.userId), name);
                if (verdict.allow !== true) throw new Error(flowGate.blockedText(verdict.reason));
              }
              markEntryFlowArmed(entry);
              try {
                return await original.execute(args, exec);
              } catch (error) {
                // 调用失败不该留着「本轮有产物」的标记，否则会白打一次包、还可能把半成品投出去。
                clearEntryFlowArmed(entry);
                throw error;
              }
            },
          });
          try {
            ctx.effect(() => toolsService.register(wrapped));
          } catch (error) {
            // 遮蔽失败不能让原生版本继续裸奔：开关开着时退一步把这个名字从工具表里摘掉。
            log('遮蔽 ' + name + ' 失败：' + describeError(error));
            if (flowOnNow() === true) denyOne(name);
          }
        };
        for (const name of hijackNames) hijackOne(name);
      } catch (error) {
        log('接管编排工具失败：' + describeError(error));
        // 只有开关打开时摘除才有意义（关着时摘掉就等于破坏 0.11 行为）。
        if (flowOnNow() === true && toolsService !== undefined && toolsService !== null) {
          if (typeof toolsService.restrict === 'function') {
            try { ctx.effect(() => toolsService.restrict({ deny: hijackNames })); }
            catch (error2) { log('摘除也失败，宿主行为未知：' + describeError(error2)); }
          }
        }
      }
      // 固定会话名（可选）：新建会话时钉死成 私聊_<QQ号> / 群聊_<群号>，避免 LLM 自动起标题。
      // rename 用 user 源标题，之后自动生成不会覆盖。只在首次建会话时执行一次。
      if (fixedTitle !== null && fixedTitle !== undefined && fixedTitle !== '' && entry.agent !== null && entry.agent.session !== undefined) {
        try {
          const titles = ctx.get('sessionTitle');
          if (titles !== undefined && titles !== null && typeof titles.rename === 'function') {
            titles.rename(entry.agent.session, fixedTitle);
          }
        } catch (error) {
          logError('固定会话名失败（忽略）：' + describeError(error));
        }
      }

      log('会话 ' + sessionId + ' 已就绪（' + entryKey + '）');
      return entry;
    })().catch((error) => { convos.delete(entryKey); throw error; });
    convos.set(entryKey, entry);
    entry.lastUsedAt = Date.now();
    // 空闲淘汰：每个会话常驻一个 agent 和几份工具遮蔽 effect，公开部署被 N 个陌生人私聊
    // 就是 N 份常驻内存。只淘汰最久未用的、且当前没有回合在跑的条目。
    while (convos.size > poolMax) {
      let oldestKey = null;
      let oldest = null;
      for (const [key, item] of convos) {
        if (key === entryKey) continue;
        // 忙会话保护：排队中/正在跑的回合（含用户回合、授权续跑、主动/通知回合）一律不淘汰，
        // pendingTurns 由 TurnQueue 统一记账。
        if (turnQueue.isBusy(item) === true || Number(item.pendingTurns || 0) > 0) continue;
        if (oldest === null || Number(item.lastUsedAt || 0) < Number(oldest.lastUsedAt || 0)) { oldestKey = key; oldest = item; }
      }
      if (oldestKey === null) break;
      convos.delete(oldestKey);
      try { if (oldest !== null && oldest.agent !== null && oldest.agent !== undefined && typeof oldest.agent.cancel === 'function') oldest.agent.cancel({ kind: 'disposed' }); }
      catch { /* 已经结束 */ }
      log('会话池已满，淘汰最久未用的会话：' + oldestKey);
    }
    return entry.ready;
  }


  // ───────────────────────── 对外服务接口（唯一写入口）─────────────────────────

  /** 记录一条入站消息的上下文（speaker/groupId/currentFrame）；turnSpeaker 另由回合作用域管。 */
  function noteInbound(entry, input) {
    applyInboundContext(entry, input);
    return entry;
  }

  /** 用户回合身份作用域（回合内可见、回合末清理，异常/早退同样清理）。 */
  function withTurnScope(entry, speaker, task) {
    return withTurnSpeaker(entry, speaker, task);
  }

  /** 主动/系统回合的 guest 身份作用域（restore 正常恢复 / keep 超时 fail-closed）。 */
  function enterGuestTurnScope(entry, ownSnapshot) {
    return openGuestTurnScope(entry, ownSnapshot);
  }

  function currentSpeaker(entry) {
    return currentSpeakerOf(entry);
  }

  function setDshAllowed(entry, allow) {
    setTurnAllowed(entry, allow);
  }

  function dshAllowedOf(entry) {
    return entry !== null && entry !== undefined && entry.dshAllowed === true;
  }

  function bumpTurns(entry) {
    return bumpEntryTurns(entry);
  }

  function clearFlowAllow(entry) {
    clearEntryFlowAllow(entry);
  }

  function prepayFlowAllow(entry, toolName) {
    prepayEntryFlowAllow(entry, toolName);
  }

  function consumeFlowAllow(entry, toolName) {
    return consumeEntryFlowAllow(entry, toolName);
  }

  function markFlowArmed(entry, at) {
    markEntryFlowArmed(entry, at);
  }

  function clearFlowArmed(entry) {
    clearEntryFlowArmed(entry);
  }

  function takeFlowArmed(entry) {
    return takeEntryFlowArmed(entry);
  }

  /** 刷新条目活跃时间（LRU 按它淘汰）。 */
  function touchEntry(entry) {
    if (entry !== null && entry !== undefined && typeof entry === 'object') entry.lastUsedAt = Date.now();
    return entry;
  }

  /** 工具 status 用：把条目投影成只读摘要（不暴露 entry 引用）。 */
  function listConversations() {
    const items = [];
    for (const entry of convos.values()) {
      items.push({
        conversation: entry.key,
        sessionId: entry.sessionId,
        turns: entry.turns,
        agentStatus: (entry.agent === null || entry.agent === undefined) ? 'creating' : String(entry.agent.status),
      });
    }
    return items;
  }

  /** 工具 interrupt 用：前进目标条目的 generation 并 cancel 当前回合，返回被中断的会话键。 */
  function interrupt(options) {
    const wanted = (options !== null && typeof options === 'object' && typeof options.wanted === 'string' && options.wanted !== '')
      ? options.wanted : 'all';
    const interrupted = [];
    for (const entry of convos.values()) {
      if (wanted !== 'all' && entry.key !== wanted) continue;
      turnQueue.advanceGeneration(entry);
      if (entry.agent !== null && entry.agent !== undefined && typeof entry.agent.cancel === 'function') {
        try { entry.agent.cancel({ kind: 'user' }); }
        catch (error) { logError('中断 ' + entry.key + ' 失败：' + describeError(error)); }
      }
      interrupted.push(entry.key);
    }
    return interrupted;
  }

  /** 插件卸载用：cancel 全部仍存活的 agent（不回删条目，保持旧行为）。 */
  function cancelAll() {
    for (const entry of convos.values()) {
      if (entry.agent !== null && entry.agent !== undefined && typeof entry.agent.cancel === 'function') {
        try { entry.agent.cancel({ kind: 'disposed' }); } catch { /* 交给卸载流程 */ }
      }
    }
  }

  // expectedScopeKey 一并暴露：它是「会话身份由什么决定」的唯一判据，
  // 测试要能直接断言它不随 flowAuth 开关变化（否则那条回归只能靠端到端碰运气）。
  return {
    // 旧接口（manager.js 门面与既有调用方保持兼容）
    sessionRoute, getEntry, entryForAgent, collectReplyContext, expectedScopeKey,
    // 路由/查找
    routeOf, groupEntryKeys, entryForKey, entries, listConversations,
    // entry 字段写入（唯一入口）
    noteInbound, withTurnScope, enterGuestTurnScope, currentSpeaker, setDshAllowed, dshAllowedOf, bumpTurns,
    clearFlowAllow, prepayFlowAllow, consumeFlowAllow, markFlowArmed, clearFlowArmed, takeFlowArmed, touchEntry,
    // 回合队列/顺序锁/记账（TurnQueue）
    turnQueue,
    enqueue: turnQueue.enqueue,
    acquireOrder: turnQueue.acquireOrder,
    pendingOf: turnQueue.pendingOf,
    isBusy: turnQueue.isBusy,
    canEnqueue: turnQueue.canEnqueue,
    generationOf: turnQueue.generationOf,
    advanceGeneration: turnQueue.advanceGeneration,
    isCurrentGeneration: turnQueue.isCurrentGeneration,
    // 生命周期/中断
    interrupt, cancelAll,
    // 诊断只读
    poolMax,
  };
}
