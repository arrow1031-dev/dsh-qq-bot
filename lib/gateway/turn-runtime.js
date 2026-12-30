// 回合运行时：入站消息的主流程（限流、鉴权、识图、模型回合、回复）与图片缓存清扫。
// 从 gateway/plugin.js 搬出（P3 2.4 第三阶段；后续变更见 CHANGELOG）：状态仍在插件 state，
// 其余依赖（会话/工具/权限/flowGate/适配器写帧）全部注入。
import { MARKDOWN_STYLE_HINT, officialMarkdownEnabled } from './official-markdown.js';
import { join } from 'node:path';
import { createStorage } from '../shared/storage.js';
import { shouldStream } from '../message/stream.js';
import { streamingEnabledFor } from '../shared/protocol-capabilities.js';
import { parseInline, containsInlineMediaPlaceholder } from '../message/outbound/placeholders.js';
import { pickInterim } from '../message/interim.js';
import { isStickerLike } from '../message/segments.mjs';
import { labelImagePlaceholders } from '../message/codec.js';
import { createTurnQueue } from '../session/turn-queue.js';
import { extractReply as extractReplyOf, lastTurnReason as lastTurnReasonOf, PROACTIVE_IDLE_TIMEOUT_DEFAULT_MS } from './turn-runner.js';
import { boundNoticeSummary } from '../session/notice-kinds.js';
import {
  applyInboundContext,
  withTurnSpeaker,
  setTurnAllowed,
  bumpEntryTurns,
  clearEntryFlowAllow,
} from '../session/session-service.js';
import { speakerOf } from '../api/authority.js';
import { createAdmissionPipeline } from './admission/pipeline.js';
import { createCommandRegistry } from './commands-registry.js';
import { buildReplyHints } from './reply-hints.js';
import { createImageHintInjector, messageNeedsImageHint, buildImageHintText } from './image-hint-context.js';
import { createQuoteContextInjector } from './quote-context.js';
import { targetOfFrame } from './target.js';
import { conversationKeyOf } from './reply-media.js';
import { buildReplyImageSections, readReplyContext, buildQuotedReplyBlock, composeQuotedReply } from './reply-context.js';

// 通知 summary 截断与主动回合超时来自 turn-runner / notice-kinds（单一实现）；
// 这里重新导出 boundNoticeSummary 保持旧 import 兼容（测试仍从本模块取）。
export { boundNoticeSummary };
export { PROACTIVE_IDLE_TIMEOUT_DEFAULT_MS };

/**
 * qq:* 系统提示段的排序位（systemPrompt.section 的 order，越小越靠前）。
 * 避开宿主 SECTION_ORDERS 已占用的值 —— 尤其 BEHAVIOR_PROGRESS_UPDATES: 100：
 * 同 order 按段名码点排序，与宿主段撞 100 会让相对次序不稳定。
 * 三段排在 DEPLOYMENT_PERSONA_PREFIX(0) 与 BEHAVIOR_PROGRESS_UPDATES(100) 之间；
 * qq:proactive(210) 在 turn-runner 单独注册，保持不变。
 */
export const QQ_SECTION_ORDERS = Object.freeze({
  persona: 60,
  outputStyle: 70,
  replyHints: 80,
});

export function createTurnRuntime(deps) {
  const { TAG, getConfig, getState, ctx, describeError, sendReply, adminApi, sessionApi, takeTurnSlot, notifyThrottled, inboundMaxChars, inboundQueueMax, handleAuthMessage, handleFlowCommand, ownerQq, describeImages, deliverFlowArtifacts, handleModelCommand, parseModelCommand, flowInterceptKind, stripInvisible, buildPersonaHint, sanitizeDisplayName, stripUnsafeCodepoints, summarizeTurnReason, streamBridge, allowlistOk, uid, warnOwnerMissingOnce, isReplyToSelf, sticker, turnQueue, replyMedia } = deps;
  const storage = (deps.storage !== null && deps.storage !== undefined && typeof deps.storage.imageCacheDir === 'function')
    ? deps.storage
    : createStorage({ rootSync: (typeof deps.qqMsgRootSync === 'function') ? deps.qqMsgRootSync : undefined });
  const log = (typeof deps !== 'undefined' && deps !== null && typeof deps.log === 'function') ? deps.log : (line) => console.log(TAG + ' ' + line);
  const logError = (typeof deps !== 'undefined' && deps !== null && typeof deps.logError === 'function') ? deps.logError : (line) => console.error(TAG + ' ' + line);
  // SessionService / TurnQueue：生产由 plugin.js 注入共享实例；单测直接构造 runtime 时
  // （只调 runTurn）用同源纯函数与本地 TurnQueue 兜底，行为与注入路径一致。
  const sessions = (sessionApi !== null && sessionApi !== undefined && typeof sessionApi === 'object') ? sessionApi : null;
  const queueService = (turnQueue !== null && turnQueue !== undefined && typeof turnQueue === 'object'
    && typeof turnQueue.enqueue === 'function')
    ? turnQueue
    : createTurnQueue({ log: logError });
  const acquireOrder = (typeof deps.acquireOrder === 'function') ? deps.acquireOrder : queueService.acquireOrder;
  // 图片提示按需注入器（P2-3）：reply.imageHint 只在带图步骤经 agent/pre-step 注入一次，
  // 不再作为静态 systemPrompt.section 常驻；宿主没有 pre-step 能力时走消息内文本回退。
  const imageHintInjector = createImageHintInjector({ getConfig, uid, log, describeError });
  // 引用（回复）消息正文按需动态注入：不再拼进用户消息正文，由 agent/pre-step 追加 snapshot。
  const quoteContextInjector = createQuoteContextInjector({ uid, log, describeError });

  // 指令注册表 + 入站准入管线（P1-4）：acceptMessage 只负责跑管线与路由/入队，
  // 各 stage 独立可测；依赖从 createTurnRuntime 的 deps 原样传入，行为与拆分前一致。
  const commandRegistry = createCommandRegistry({
    getConfig, adminApi, parseModelCommand, stripInvisible, flowInterceptKind,
    handleAuthMessage, handleFlowCommand, handleModelCommand, sendReply,
  });
  const admissionPipeline = createAdmissionPipeline({
    TAG, getConfig, getState, describeError, sessionApi, adminApi, isReplyToSelf, allowlistOk,
    ownerQq, warnOwnerMissingOnce, scheduleStickerCollect, sendReply,
    sanitizeDisplayName, stripUnsafeCodepoints, inboundMaxChars, commandRegistry,
  });
  /** 入站帧 → 会话路由：优先 SessionService.routeOf（统一 safeSessionId + perChatSession 归并）。 */
  function routeOfFrame(frame) {
    if (sessions !== null && typeof sessions.routeOf === 'function') return sessions.routeOf(frame);
    const route = sessionApi.sessionRoute(frame);
    const config = getConfig();
    if (!config.perChatSession) return { entryKey: 'shared', sessionId: 'qqbot-shared', preset: config.agentPreset, tier: route.tier };
    return route;
  }

  /** 入站帧 → outbox conversation 键（group-<id> / private-<id>）；与 reply-media 登记同口径。 */
  function targetScopeOfFrame(frame) {
    try { return conversationKeyOf(targetOfFrame(frame)); } catch { return ''; }
  }

  /** 取走本回合通过工具登记的行内媒体条目（replyMedia 未注入时返回空数组）。 */
  function takeReplyMedia(frame) {
    if (replyMedia === null || replyMedia === undefined || typeof replyMedia.take !== 'function') return [];
    const scope = targetScopeOfFrame(frame);
    return scope === '' ? [] : replyMedia.take(scope);
  }
  /**
   * 把这条消息里「像表情包」的图丢给图库收集器。
   *
   * 三条刻意的取舍：
   *   1. **fire-and-forget**：下载/落盘/打标全在后台，入站主链 0 等待（收图不该拖慢回复）；
   *   2. 只收元数据判定像表情包的（isStickerLike），普通照片一张都不收；
   *   3. 单条消息最多收 3 张，且失败只记日志、绝不抛（入站主链不能因为收图报错）。
   */
  const STICKER_COLLECT_MAX_PER_MSG = 3;
  function stickerMetaOf(frame) {
    if (frame !== null && frame !== undefined && Array.isArray(frame.image_meta) && frame.image_meta.length > 0) {
      return frame.image_meta;
    }
    // 老适配器/自定义适配器没给 image_meta：退回从 image_urls 拼一份（判定会全部落空，
    // 于是只按 .gif 收——这比「把所有图都收进来」安全得多）。
    const urls = (frame !== null && frame !== undefined && Array.isArray(frame.image_urls)) ? frame.image_urls : [];
    // 取扩展名先认「以扩展名结尾」：整条链接里 .com/.org 这类域名后缀会先撞上正则，
    // 于是 ext 恒为域名后缀，GIF 表情永远判不成表情包（与 message/segments.mjs 同一处瑕疵）。
    return urls.map((url) => {
      const pathOnly = String(url).split(/[?#]/)[0];
      const tail = /(\.\w{2,5})$/.exec(pathOnly);
      const any = tail !== null ? tail : /(\.\w{2,5})\b/.exec(pathOnly);
      return { url, file: '', summary: '', subType: null, ext: any === null ? '' : any[1].toLowerCase() };
    });
  }
  let stickerCollectInflight = 0;
  function scheduleStickerCollect(frame) {
    const store = sticker;
    if (store === undefined || store === null || typeof store.collect !== 'function') return;
    try {
      if (typeof store.collectEnabled === 'function' && store.collectEnabled() !== true) return;
    } catch { return; }
    let metas;
    try { metas = stickerMetaOf(frame); } catch { return; }
    const picks = metas.filter((meta) => isStickerLike(meta) === true).slice(0, STICKER_COLLECT_MAX_PER_MSG);
    if (picks.length === 0) {
      // 有图但一张都没通过元数据判定：记一行，否则排查时根本看不出「收到了图但按规则不收」。
      if (metas.length > 0) {
        log('偷表情包跳过：这条消息的 ' + String(metas.length) + ' 张图按元数据都不像表情包'
          + '（' + metas.map((m) => 'sub=' + String(m.subType) + '/ext=' + (m.ext || '?')).join('、') + '）');
      }
      return;
    }
    for (const meta of picks) {
      if (stickerCollectInflight >= 3) break;   // 图片轰炸时不把连接打满
      stickerCollectInflight += 1;
      void store.collect(meta.url).then((result) => {
        stickerCollectInflight -= 1;
        if (result === null || result === undefined) return;
        // 四种结果都记一行：以前只打 new / error，dup 与 skip 完全静默——
        // 排查「为什么这张图没进库」时日志里什么都没有，只能靠猜。
        if (result.status === 'new') {
          log('偷表情包：#' + String(result.id || '') + ' 已入库'
            + (Number(result.trimmed) > 0 ? ('（超上限，删掉最早收的 ' + String(result.trimmed) + ' 张）') : ''));
        } else if (result.status === 'dup') {
          log('偷表情包：已在库（#' + String(result.id || '') + '），跳过');
        } else if (result.status === 'skip') {
          log('偷表情包跳过：' + String(result.reason || '未知原因'));
        } else if (result.status === 'error') {
          log('偷表情包失败（忽略）：' + String(result.reason || ''));
        }
      }, (error) => {
        stickerCollectInflight -= 1;
        log('偷表情包失败（忽略）：' + describeError(error));
      });
    }
  }

  async function acceptMessage(frame) {
    // 准入管线（InboundPipeline，P1-4）：去重 → 策略 → 指令 → 点名 → 引用上下文 → 正文组装。
    // 每一步都是独立 stage（lib/gateway/admission/*.js），行为/顺序/错误文案与拆分前一致。
    const admitted = await admissionPipeline.run(frame);
    if (admitted.action !== 'continue') return;
    const input = admitted.input;
    const isGroup = input.isGroup;
    const chatId = input.chatId;
    const text = input.text;
    const botMentioned = input.botMentioned;

    // 入口路由：按「拥有者 / 非拥有者」决定走哪条会话与 preset；
    // 两个 preset 都不配就共用一条会话（行为与以前一致）。
    const route = routeOfFrame(frame);
    const entryKey = route.entryKey;
    const sessionId = route.sessionId;
    const preset = route.preset;

    const fixedTitle = (getConfig().session !== null && getConfig().session !== undefined && getConfig().session.fixedName === true)
      ? (frame.message_type === 'group' ? '群聊_' : '私聊_') + String(frame.message_type === 'group' ? frame.group_id : frame.user_id)
      : null;
    // 从这里开始的处理必须按到达顺序进行（建会话、查群成员鉴权都是 await）。
    const releaseOrder = await acquireOrder(entryKey);
    try {
      let entry;
      try { entry = await sessionApi.getEntry(entryKey, sessionId, preset, fixedTitle); }
      catch (error) {
        getState().stats.errors += 1;
        logError('为 ' + entryKey + ' 建会话失败：' + describeError(error));
        sendReply(frame, '（内部错误：无法创建对话会话）');
        return;
      }

    // 记录本条消息的说话人与身份：qqgroup 工具的鉴权依据（三路并行）。
    const speakerAuthority = await adminApi.resolveAuthority(frame.user_id, isGroup ? chatId : null);
    const groupId = isGroup ? String(chatId) : null;
    const inboundSpeaker = {
      userId: String(frame.user_id),
      groupId,
      tier: speakerAuthority.tier,
      owner: speakerAuthority.owner === true,
      sources: speakerAuthority.sources,
    };
    // 记录本条触发消息（qq_history 锚点）/群号/说话人；写入统一走 SessionService（唯一 owner）。
    if (sessions !== null && typeof sessions.noteInbound === 'function') sessions.noteInbound(entry, { frame, groupId, speaker: inboundSpeaker });
    else applyInboundContext(entry, { frame, groupId, speaker: inboundSpeaker });

    // 本回合是否允许使用 DSH 内部工具：只有拥有者（或显式放开 guestDshTools）才行。
    const allowDsh = speakerAuthority.owner === true || getConfig().auth.guestDshTools === true;

    // 入站限流（#22）：同一个人在同一会话里每分钟最多驱动 N 个回合。
    // 必须等「这条消息确定会驱动回合」之后再计费：放在入口处会把群里的闲聊、
    // 图片消息和没点名的消息全算进去，活跃群里几十条闲聊就能把额度刷光，
    // 之后真正的 @ 反而被静默丢掉（群里不回复，只加 skipped 计数）。
    if (takeTurnSlot((isGroup === true ? 'g' : 'p') + String(chatId) + ':' + String(frame.user_id)) !== true) {
      getState().stats.skipped += 1;
      notifyThrottled(frame, isGroup);
      return;
    }

    const generation = (sessions !== null && typeof sessions.generationOf === 'function') ? sessions.generationOf(entry) : entry.generation;
    // 入队时就把发言人钉住：排队期间新消息不会改动这一回合的身份判定。
    const turnSpeaker = { userId: String(frame.user_id), groupId, tier: speakerAuthority.tier, owner: speakerAuthority.owner === true, sources: speakerAuthority.sources };
    // 队列深度上限（#22）：排太多就直接拒收，不让消息无限堆在内存里（每条都要跑一个完整回合）。
    const queueMax = inboundQueueMax();
    const pendingNow = (sessions !== null && typeof sessions.pendingOf === 'function')
      ? sessions.pendingOf(entry)
      : Number(entry.pendingTurns === undefined ? 0 : entry.pendingTurns);
    if (pendingNow + 1 > queueMax) {
      getState().stats.skipped += 1;
      sendReply(frame, '（这条先不处理：同一会话排队的回合太多了，等前面的回答完再发）');
      return;
    }
    // 入队/记账统一走 TurnQueue：pendingTurns 由队列维护（成功/失败/抛错都减回去），
    // 会话池 LRU 才能看见忙会话；entry.queue 始终落成已决 promise。
    queueService.enqueue(entry, async () => {
      await runTurn(entry, frame, text, generation, allowDsh, botMentioned, turnSpeaker);
      await deliverFlowArtifacts(entry, frame);
    }, {
      onError: (error) => {
        getState().stats.errors += 1;
        logError(entryKey + ' 回合失败：' + describeError(error));
      },
    });
    // 已挂上会话队列：顺序由 entry.queue 保证，这里释放顺序锁。
    } finally {
      // 任何早退/异常路径都释放到达顺序锁（release 幂等；漏释放还有 TurnQueue 超时兜底）。
      releaseOrder();
    }
  }

  /** 昵称/群名片 → 一行安全文本（去 \r\n 与方括号、压空白、限长）。 */
  function buildPrompt(frame, text, entry) {
    const sender = frame.sender;
    // 昵称/群名片是外部输入，进提示词前必须清洗：换行与方括号能让访客伪造出第二行身份头。
    const who = sanitizeDisplayName(sender === null || sender === undefined ? '' : (sender.card || sender.nickname));
    const body = text === '' ? '（发来了一张图片）' : text;
    if (getConfig().reply.contextHeader !== true) return body;
    const where = frame.message_type === 'group' ? 'QQ群 ' + String(frame.group_id) : 'QQ私聊';
    // 把说话人身份带给 Agent：非拥有者的请求是否该执行，由 Agent 结合权限判断。
    let tag = '';
    // 身份标签同样读本回合的快照：排队串台时 entry.speaker 可能已经是别人的了。
    const speakerSnap = speakerOf(entry);
    if (speakerSnap !== null && speakerSnap !== undefined) {
      const tier = adminApi.TIER_LABEL[speakerSnap.tier] === undefined ? speakerSnap.tier : adminApi.TIER_LABEL[speakerSnap.tier];
      const src = Array.isArray(speakerSnap.sources) && speakerSnap.sources.length > 0 ? '｜' + speakerSnap.sources.join('+') : '';
      tag = ' · 身份:' + tier + src;
    }
    let head = '[' + where + ' · ' + who + '(' + String(frame.user_id) + ')' + tag + ']';
    return head + ' ' + body;
  }

  /**
   * 中间发言循环：每过一会儿看一眼会话日志，把「说完但后面还有内容」的 assistant 段落发一条。
   * 最后一条 assistant 消息不在这里发（那是最终结算的正文），所以不会出现「先说一遍再正式回一遍」。
   * 返回停止函数；回合结束（whenIdle）时务必调用，否则会继续说下去。
   */
  function startInterimLoop(entry, frame, afterId, onInterim) {
    const conf = getConfig().reply || {};
    const maxPerTurn = Math.max(0, Math.floor(Number(conf.interimMaxPerTurn) || 0));
    if (conf.interim !== true || maxPerTurn === 0) return () => {};
    const gapMs = Math.max(500, Math.floor(Number(conf.interimMinGapMs) || 2500));
    const spoken = new Set();
    let sent = 0;
    let stopped = false;
    let cancel = null;
    const schedule = () => {
      if (stopped === true || sent >= maxPerTurn) return;
      try { cancel = ctx.timeout(tick, gapMs); } catch (error) { cancel = null; }
    };
    const tick = () => {
      cancel = null;
      if (stopped === true) return;
      const agent = entry.agent;
      const session = (agent === null || agent === undefined) ? null : agent.session;
      if (session === null || session === undefined || typeof session.deriveMessages !== 'function') { schedule(); return; }
      let messages = [];
      try { messages = session.deriveMessages(); } catch (error) { messages = []; }
      const picks = pickInterim(messages, afterId);
      for (const item of picks) {
        // 这里的 sent < maxPerTurn 由 schedule() 保证，不需要再判一次。
        if (spoken.has(item.id)) continue;
        spoken.add(item.id);
        sent += 1;
        // 不传 withQuote：中间发言不引用、也不 @ 任何人。
        // 流式模式下（官方 v2 私聊）交给桥累积，不单独再发一条。
        if (typeof onInterim === 'function') onInterim(item.text);
        else sendReply(frame, item.text);
        log('中间发言（' + String(item.text.length) + ' 字）：' + item.text.slice(0, 40).replace(/\s+/g, ' '));
        break;      // 一次最多发一条，间隔交给下一轮定时器
      }
      schedule();
    };
    schedule();
    return () => {
      stopped = true;
      if (typeof cancel === 'function') { try { cancel(); } catch (error) { /* 已经触发过了 */ } }
    };
  }

  /**
   * 往这个 QQ 会话的 agent 上挂一段系统提示（agent 作用域，只影响这一个 agent 的每次组装，
   * 别的 DSH 会话完全看不到）。同一段名只会挂一次，重复调用是空操作。
   *
   * 为什么不用撒在 user 消息里的「提示」文本：那种只出现在当轮/首轮，聊到后面模型就忘了；
   * system prompt 每轮都参与组装，权重也更高。撒在消息里的写法保留成回退路径
   * （见 buildPrompt 里的 note 拼装），前提是这段系统提示没被挂上。
   *
   * 与 preset 的关系：段名带 qq: 前缀，与人格段（persona:prefix / persona:suffix）不同名，各拼各的；
   * 只有 preset 的人格段声明 complete:true 时官方组装会把其它段整体丢弃，那时这些段也会被丢掉
   * （静默、不报错）——这正是「消息里的文本」那条回退路径存在的理由。
   *
   * @param agent 会话的 agent（可为空）
   * @param name 段名（qq:persona / qq:output-style / qq:reply-hints 这类，带 qq: 前缀避免与别人撞名）
   * @param order 排序位：数值越小越靠前（取 QQ_SECTION_ORDERS，避开宿主 0/100 等已占用值）
   * @param text 提示正文；传函数则作为 provider，每次系统提示组装时现读当前配置（热更新生效）
   * @returns true = 这次真的挂上了（或此前已挂），false = 没挂（没服务 / 文本为空 / 注册失败）
   */
  function attachAgentSection(agent, name, order, text) {
    if (agent === null || agent === undefined) return false;
    const isProvider = typeof text === 'function';
    const body = isProvider ? '' : String(text === undefined || text === null ? '' : text).trim();
    if (isProvider !== true && body === '') return false;
    const marks = agent.__qqSections === undefined ? (agent.__qqSections = {}) : agent.__qqSections;
    if (marks[name] === true) return true;              // 这个段已经挂过了
    const agentCtx = agent.ctx;
    if (agentCtx === null || agentCtx === undefined) return false;
    let sp;
    try { sp = (typeof agentCtx.get === 'function') ? agentCtx.get('systemPrompt') : agentCtx.systemPrompt; }
    catch (error) { sp = undefined; }
    if (sp === undefined || sp === null || typeof sp.section !== 'function') {
      // verbose 只有 proactive 组里有，顶层没有这个键：以前读 getConfig().verbose，
      // 恒为 undefined，这两条最关键的「系统提示挂没挂上」日志就永远打不出来。
      if (getConfig().proactive !== undefined && getConfig().proactive !== null && getConfig().proactive.verbose === true) log('系统提示未注入（' + name + '）：agent 上下文没有 systemPrompt 服务');
      return false;
    }
    try {
      sp.section({ name, order, text: isProvider ? text : body, interpolate: false });
      marks[name] = true;                               // 挂成功了才记，失败下轮还能再试
      if (getConfig().proactive !== undefined && getConfig().proactive !== null && getConfig().proactive.verbose === true) {
        log('已挂系统提示 ' + name + (isProvider ? '（动态 provider）' : '（' + String(body.length) + ' 字）') + '到本次 QQ 会话的 agent');
      }
      return true;
    } catch (error) {
      log('系统提示注入失败（' + name + '，不影响对话）：' + describeError(error));
      return false;
    }
  }

  /**
   * 人格设定（设置页「能力 → 对话与人格」那组 persona.enabled/name/text）。
   * 以前只在会话第一轮末尾附一句，聊天中后段模型就淡忘了；现在挂成系统提示的
   * 第一个段（order 60，排在输出风格之前），每轮都参与组装。
   * text 传 provider 函数：每个 agent 只注册一次 .section()，之后每次组装现读当前配置
   * （配置变化时由 DSH 自动追加替换型 system/message；不变则零开销）。
   * 当前配置没内容时暂不注册；返回是否已挂上——没挂上时仍回退到首轮消息里附一次（旧行为）。
   */
  function ensurePersonaSection(agent) {
    if (currentPersonaText() === '') return false;
    return attachAgentSection(agent, 'qq:persona', QQ_SECTION_ORDERS.persona, currentPersonaText);
  }

  /**
   * 输出风格提示（reply.stylePrompt + 官方 markdown 追加提示）。
   * text 传 provider 函数读当前配置（与 qq:persona 同一套热更新口径）；当前配置为空时不注册，
   * 返回是否已挂上——没挂上时首轮提示词回退顶上。
   */
  function ensureStyleSection(agent) {
    if (currentStyleText() === '') return false;
    return attachAgentSection(agent, 'qq:output-style', QQ_SECTION_ORDERS.outputStyle, currentStyleText);
  }

  /**
   * 人格段文本（当前配置）：provider 每次组装现算，配置变化后 DSH 自动写入替换型 system/message。
   * 未启用/没填内容返回空串（DSH 把空段文本视为撤回该段指令）。
   */
  function currentPersonaText() {
    const cfg = getConfig();
    const persona = (cfg !== null && typeof cfg === 'object') ? cfg.persona : undefined;
    const text = buildPersonaHint(persona);
    return (typeof text === 'string') ? text : '';
  }

  /**
   * 输出风格段文本（当前配置）。官方协议开原生 markdown 时，必须顶掉默认 stylePrompt 里
   * 「一律纯文本」的约束，否则模型压根不会输出 markdown —— 发送侧改了也是白改。
   */
  function currentStyleText() {
    const cfg = getConfig();
    const conf = (cfg !== null && typeof cfg === 'object') ? cfg : {};
    const reply = (conf.reply !== null && typeof conf.reply === 'object') ? conf.reply : {};
    const raw = reply.stylePrompt;
    const base = (raw === undefined || raw === null) ? '' : String(raw);
    const hint = officialMarkdownEnabled(conf) ? MARKDOWN_STYLE_HINT : '';
    return hint === '' ? base : (base === '' ? hint : base + '\n\n' + hint);
  }

  /**
   * 图片提示（reply.imageHint）按需动态注入（P2-3）：
   * 不再挂静态 systemPrompt.section，只在 agent 作用域挂一次 agent/pre-step 钩子；
   * 本步领取到的消息真的带图（image 块 / [图片<name>] / [图片描述] / [被回复消息的图片] /
   * [图片文件]）时，才在消息末尾追加一条带 source 的 snapshot 消息（模型可见）。
   * 返回 true=钩子已挂上；false=宿主缺 agent.ctx.on / 注册失败，调用方按旧行为内联回退。
   */
  function ensureImageHintHook(agent) {
    return imageHintInjector.attach(agent);
  }

  /** 引用正文按需动态注入：宿主缺 agent.ctx.on/注册失败时返回 false，由 runTurn 回退内联引用块。 */
  function ensureQuoteContextHook(agent) {
    return quoteContextInjector.attach(agent);
  }

  /**
   * 回复格式提示（P1-4）：[/br/] 拆消息/分气泡 + 行内媒体占位符用法 + 转义写法。
   * 用 provider 函数动态读配置（协议能力 / reply.inlineSequence），配置不变时文本逐字稳定，
   * 不随回合变化 → 不会破坏 prompt 缓存；也不改用户可编辑的 stylePrompt 静态段。
   */
  function ensureReplyHintsSection(agent) {
    return attachAgentSection(agent, 'qq:reply-hints', QQ_SECTION_ORDERS.replyHints, () => buildReplyHints(getConfig()));
  }

  async function runTurn(entry, frame, text, generation, allowDsh, quoteReply, turnSpeaker) {
    // 发言人快照（回合作用域）：排队期间的其它消息会覆盖 entry.speaker，闸门必须看本回合的。
    // 快照只在本次回合存活（工具执行期间 currentSpeaker(entry) 读得到），回合结束——无论
    // 正常返回、早退还是抛错——都在 finally 里清掉，绝不残留到下一回合。
    const body = () => runTurnBody(entry, frame, text, generation, allowDsh, quoteReply);
    if (sessions !== null && typeof sessions.withTurnScope === 'function') return sessions.withTurnScope(entry, turnSpeaker, body);
    return withTurnSpeaker(entry, turnSpeaker, body);
  }

  /** runTurn 的回合实体（turnSpeaker 由 runTurn 在回合作用域内写入并在 finally 清理）。 */
  async function runTurnBody(entry, frame, text, generation, allowDsh, quoteReply) {
    // 上一轮可能留下没被消费的「已付码」记账（例如守卫放行后工具自己没跑成），新回合一律清空。
    if (sessions !== null && typeof sessions.clearFlowAllow === 'function') sessions.clearFlowAllow(entry);
    else clearEntryFlowAllow(entry);
    const currentGeneration = (sessions !== null && typeof sessions.isCurrentGeneration === 'function')
      ? sessions.isCurrentGeneration(entry, generation)
      : entry.generation === generation;
    if (currentGeneration !== true) return;   // 已被 interrupt 作废

    // 必须在串行回合内部设置：如果在接收入口设，排队的两条消息（先拥有者后访客）
    // 会互相覆盖，导致后一个回合用错权限。
    if (sessions !== null && typeof sessions.setDshAllowed === 'function') sessions.setDshAllowed(entry, allowDsh === true);
    else setTurnAllowed(entry, allowDsh === true);
    if (entry.guardUnavailable === true && allowDsh !== true) {
      sendReply(frame, '（本会话无法安装工具隔离，已拒绝这次驱动）');
      return;
    }

    if (sessions !== null && typeof sessions.bumpTurns === 'function') sessions.bumpTurns(entry);
    else bumpEntryTurns(entry);
    // 第一轮就把两段系统提示挂到这个会话的 agent 上：之后每轮都带着，
    // 不依赖「塞在 user 消息里」那种一次性记忆（长会话后半段模型早忘了）。
    const personaMounted = ensurePersonaSection(entry.agent);
    const styleMounted = ensureStyleSection(entry.agent);
    const imageHintAttached = ensureImageHintHook(entry.agent);
    const replyHintsMounted = ensureReplyHintsSection(entry.agent);

    // 引用（回复）正文：有 pre-step 能力时走动态上下文（本条用户消息正文保持干净）；
    // 宿主缺能力 / 钩子注册失败才回退旧行为，把引用块内联进正文。
    const replyContext = readReplyContext(frame);
    const quoteCap = (typeof inboundMaxChars === 'function') ? inboundMaxChars() : 4000;
    const quoteText = buildQuotedReplyBlock(replyContext, quoteCap);
    const quoteHookAttached = quoteText === '' ? true : ensureQuoteContextHook(entry.agent);
    const promptText = quoteHookAttached === true ? text : composeQuotedReply(replyContext, text, quoteCap);

    const body = buildPrompt(frame, promptText, entry);
    // 人格（persona）与首轮提示都只在会话第一轮追加一次：零额外 token。
    const firstHints = [];
    // 人格段挂进系统提示后，就不再往首轮消息里塞同一段（否则两处重复）；
    // 挂不上（preset complete:true / 没有 systemPrompt 服务）才回退到旧写法。
    const personaHint = buildPersonaHint(getConfig().persona);
    if (personaMounted !== true && personaHint !== '') firstHints.push(personaHint);
    // 首轮提示词只在「没有输出风格提示」时才塞进上下文——后者是 agent 级 system prompt、
    // 每轮都生效，两者内容重叠（风格 + 工具引导），同时塞等于重复。
    // 所以回复风格与工具引导走 stylePrompt；它被清空（例如 preset 声明 complete:true 把
    // 这段丢掉、或用户不想要）时才回退到首轮提示词这条路。
    if (styleMounted !== true && getConfig().reply.firstTurnHint !== '') firstHints.push(getConfig().reply.firstTurnHint);
    // 回复格式提示（[/br/] 分气泡 / 行内媒体占位符）走系统段；没有 systemPrompt 服务时只在首轮消息里兜底一次。
    if (replyHintsMounted !== true) firstHints.push(buildReplyHints(getConfig()));
    const userText = entry.turns === 1 && firstHints.length > 0
      ? body + '\n\n' + firstHints.join('\n\n')
      : body;

    const content = [{ type: 'text', text: userText }];
    const vision = await describeImages(frame, entry);
    if (vision.error !== '') {
      // 模型不支持图片 / 图片下载失败：给用户可读报错，引导去插件设置切换模型
      sendReply(frame, vision.error);
      return;
    }
    // 两条路径共用同一段排版：
    //   * 本条消息里的每个 [图片] 占位符按顺序换成 [图片<文件名>]（内容 sha1，与落盘文件同名），
    //     模型才分得清「这条消息里第几张图」；只消费 min(图片数, 出现次数)，剩余字面 [图片]
    //     转义为 \[图片]、已转义的 \[图片] 不消费（统一实现在 message/codec.js）；
    //   * 图片文件路径 / 图片描述由 reply-context.js 拼装；被回复消息的图片不再自动抓取/识别，
    //     只在引用隐藏上下文里提示消息 id 与图片数，由模型按需调 qq_history 查看；
    //     图片文件路径照旧列出，供 qq_imgsearch 之类的工具按路径反搜。
    const ownNames = Array.isArray(vision.ownNames) ? vision.ownNames : [];
    const labeled = labelImagePlaceholders(userText, ownNames);
    const { imgPaths, descText } = buildReplyImageSections(vision);
    // 图片怎么摆、要不要反搜、别凭空猜——这层引导按需动态注入（P2-3：只在带图步骤由
    // agent/pre-step 追加一次 snapshot 消息，见 gateway/image-hint-context.js），不再常驻系统提示。
    // 宿主缺 agent/pre-step 能力（或钩子注册失败）时，退回旧行为：把同一段话内联进带图消息。
    if (Array.isArray(vision.imageBlocks) && vision.imageBlocks.length > 0) {
      // 「留空复用会话模型」路径：图片作为附件随这条 user 消息一起提交，会话模型自己看图。
      content[0] = { type: 'text', text: labeled + imgPaths + descText };
      for (const block of vision.imageBlocks) content.push(block);
    } else if (descText !== '') {
      // 显式识图模型路径：正文只带 [图片<文件名>] 标记，描述统一放底部 [图片描述] 段。
      content[0] = { type: 'text', text: labeled + imgPaths + descText };
    }
    const message = {
      id: uid('qqmsg'),
      role: 'user',
      content,
      source: { kind: 'user' },
    };
    if (imageHintAttached !== true && messageNeedsImageHint(message)) {
      const fallbackImageHint = buildImageHintText(getConfig());
      if (fallbackImageHint !== '') {
        content[0] = {
          type: 'text',
          text: String(content[0].text === undefined || content[0].text === null ? '' : content[0].text) + '\n\n' + fallbackImageHint,
        };
      }
    }
    // 清掉上一轮可能残留的行内媒体登记（工具在本回合内重新登记）。
    if (replyMedia !== null && replyMedia !== undefined && typeof replyMedia.clear === 'function') {
      const scope = targetScopeOfFrame(frame);
      if (scope !== '') replyMedia.clear(scope);
    }

    let cancelAck = null;
    if (getConfig().reply.ackAfterMs > 0 && getConfig().reply.ackText !== '') {
      try {
        // 以前这里还写了个 acked 标志，但全流程没有读它的地方（只写不读的死变量）—— 只留发消息。
        cancelAck = ctx.timeout(() => { sendReply(frame, getConfig().reply.ackText); }, getConfig().reply.ackAfterMs);
      } catch { /* 定时器不可用就跳过 */ }
    }

    // 流式：只有「官方 v2 + 私聊 + 有被动回复 msg_id + 开关打开」才走；其它协议保持原来的分段回复。
    const streamOn = shouldStream({
      protocol: getConfig().protocol,
      streaming: streamingEnabledFor(getConfig()),
      isGroup: frame.message_type === 'group',
      messageId: frame.message_id,
    });
    const streamKey = streamOn === true ? ('o:' + String(frame.user_id) + ':' + String(frame.message_id)) : null;
    let streamedText = '';
    const onInterim = streamKey === null ? null : (fragment) => {
      streamedText += String(fragment);
      streamBridge.push(streamKey, null, String(fragment));
    };
    if (streamKey !== null) {
      streamBridge.push(streamKey, { messageType: 'private', targetId: String(frame.user_id), msgId: String(frame.message_id) }, '');
    }
    // 中间发言：回合没跑完时，模型先说的那几句单独发出去（不引用、不 @）。
    const stopInterim = startInterimLoop(entry, frame, message.id, onInterim);
    if (quoteText !== '' && quoteHookAttached === true) {
      quoteContextInjector.register(entry.agent, message.id, quoteText);
    }
    try {
      entry.agent.followup(message);
      await entry.agent.whenIdle();
    } finally {
      quoteContextInjector.forget(entry.agent, message.id);
      stopInterim();
      if (typeof cancelAck === 'function') cancelAck();
    }

    const reply = extractReply(entry.agent, message.id);
    // 取出本回合工具登记的行内媒体占位符条目（用完即清）；没有登记时等价于空表（纯文本快路径不变）。
    const replyPlaceholders = takeReplyMedia(frame);
    const replyOpts = (Array.isArray(replyPlaceholders) && replyPlaceholders.length > 0)
      ? { quote: quoteReply === true, placeholders: replyPlaceholders }
      : (quoteReply === true);
    if (reply === '') {
      // 失败提示总是作为正式回复发出（即使 ack 已发过「正在处理」也不吞掉结论）
      sendReply(frame, '（本轮没有产生文字回复：' + lastTurnReason(entry.agent) + '）');
      // 这一支以前直接 return，跳过了下面的缓存清理：失败的回合一定留图。
      await cleanupImageCache(entry);
      return;
    }
    const parsedReply = parseInline(reply, []);
    const boundReply = (Array.isArray(replyPlaceholders) && replyPlaceholders.length > 0)
      ? parseInline(reply, replyPlaceholders)
      : null;
    const hasInlineMedia = containsInlineMediaPlaceholder(reply)
      || (boundReply !== null && boundReply.blocks.some((block) => block !== null && typeof block === 'object'
        && ['image', 'sticker', 'file', 'record', 'video'].includes(block.type)));
    if (streamKey !== null && (parsedReply.splitCount > 0 || hasInlineMedia)) {
      // 模型用 [/br/]（或兼容 [切]）分条或带媒体占位符：流式只能单条替换纯文本，遇切分/媒体占位符关闭 stream，
      // 改走普通发送（由翻译器按分条符与协议能力还原/降级）。
      streamBridge.cancel(streamKey);
      sendReply(frame, reply, replyOpts);
    } else if (streamKey !== null) {
      // 最后一帧用 done 收尾：把中间没发到的剩余文本补进去（官方流式是全量替换）。
      const rest = streamedText !== '' && reply.startsWith(streamedText) ? reply.slice(streamedText.length) : (streamedText === '' ? reply : reply);
      if (rest !== '') streamBridge.push(streamKey, null, rest);
      const ended = await streamBridge.end(streamKey);
      if (ended === null || ended.ok !== true) {
        // 桥没发出任何帧（例如官方接口拒绝）：退化为普通发送，保证用户至少拿到一条。
        sendReply(frame, reply, replyOpts);
      }
    } else {
      sendReply(frame, reply, replyOpts);
    }
    getState().stats.replies += 1;

    // 会话结算：删除本会话缓存的图片目录（<QQ_msg>/qq-images/<会话id>/），
    // 图片仅用于本轮识图与联网查证，结算后不留残留；会话与工作区保留。
    await cleanupImageCache(entry);
  }

  /**
   * 删掉本会话的图片缓存目录。异常/中断的回合走不到这里，靠启动后的定期 sweep 兜底
   * （见 sweepStaleImages），这里只负责「正常收尾时立刻清掉」。
   */
  async function cleanupImageCache(entry) {
    const imgRoot = storage.imageCacheDir(entry !== null && entry !== undefined && entry.sessionId ? entry.sessionId : 'default');
    try {
      // 路径已由 safeSessionId 净化；删除前再复核一次归属，绝不递归删 QQ_msg 之外的东西。
      if (storage.isInside(storage.subdir('qq-images'), imgRoot) !== true) {
        log('图片缓存目录越界，拒绝删除：' + imgRoot);
        return;
      }
      await storage.removeTree(imgRoot);
    } catch (cleanErr) {
      log('图片缓存清理失败：' + describeError(cleanErr));
    }
  }

  const IMAGE_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
  const IMAGE_SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

  /**
   * 图片缓存的兜底收尸：回合抛异常、被取消、或者 qq_draw 的 gen 目录，都不会走
   * cleanupImageCache。这里按 mtime 清掉 24 小时以上的东西——正常回合结束就删了，
   * 剩下的按定义都是漏网的。只动 <QQ_msg>/qq-images 之下，不做递归越界。
   */
  async function sweepStaleImages() {
    const root = storage.subdir('qq-images');
    const now = Date.now();
    const entries = await storage.listDir(root, { withFileTypes: true });
    if (entries.length === 0) return;
    let removed = 0;
    for (const ent of entries) {
      const abs = join(root, ent.name);
      try {
        const st = await storage.stat(abs);
        if (st === null || now - st.mtimeMs <= IMAGE_SWEEP_MAX_AGE_MS) continue;
        if (ent.isDirectory()) await storage.removeTree(abs);
        else await storage.removeFile(abs);
        removed += 1;
      } catch { /* 正在被写真删不掉，下一轮再说 */ }
    }
    if (removed > 0) log('清理过期图片缓存 ' + removed + ' 项');
  }

  function scheduleImageSweep() {
    const tick = () => {
      void sweepStaleImages().catch((error) => {
        log('图片缓存清理失败：' + describeError(error));
      });
      try { ctx.timeout(tick, IMAGE_SWEEP_INTERVAL_MS); } catch { /* 插件已卸载 */ }
    };
    try { ctx.timeout(tick, 8000); } catch { /* 定时器不可用就跳过 */ }
  }

  /** 只取 afterId（本条用户消息 id）之后新增的 assistant 文本；实现与通知回合并用 turn-runner 的同一份。 */
  const extractReply = extractReplyOf;

  /** 把 turn/end reason 清洗成一句话（只保留失败号）：实现来自 turn-runner。 */
  const lastTurnReason = (agent) => lastTurnReasonOf(agent, summarizeTurnReason);

  // runTurn 必须导出：auth-flow 的「授权后续跑」经 getRunTurn() 调它（接在 plugin.js 的
  // `getRunTurn: () => turnRuntime.runTurn`）。漏掉这一个键不会报错，只会被那边的 .catch
  // 吞成一行「授权后续跑失败」——用户侧表现为动态码用掉了、被拦下的任务再也没继续。
  return { acceptMessage, scheduleImageSweep, runTurn, cleanupImageCache, ensureStyleSection, ensureImageHintHook, ensurePersonaSection, ensureReplyHintsSection, attachAgentSection, admissionPipeline, commandRegistry };
}
