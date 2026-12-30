/**
 * 会话通知的种类注册表（NoticeKind）与主动发言静态策略文本。
 *
 * 范围（REPORT.md §5.3 / §7.2 P1-2）：
 *   - NoticeKind 描述一类系统通知的语义：id、sourceKind（写入 source.kind）、是否唤醒、summary 文案、
 *     正文内容模板、开关判定；不读闭包状态、不做调度/定时。
 *   - 通知正文是「系统模板 + 参数」，不接受用户输入拼接。
 *   - `source.form === 'notice'` 的消息在 DSH 中必须带 `summary`（≤120 字符，CONTEXT_SUMMARY_MAX_CHARS）。
 *   - 主动发言的静态策略文本（身份边界、静默规则、工具使用、长度）由 `buildProactiveStrategyText` 生成，
 *     挂在 systemPrompt.section 的 provider 函数里（每次组装读配置，不把每轮变化的信息放 runtime-context）。
 *
 * 纯逻辑模块，无 IO / 不直接依赖 DSH 包（宿主能力由 notice-service 注入）。
 */

/** 与 dsh-llm 的 CONTEXT_SUMMARY_MAX_CHARS 同口径（120）。 */
export const NOTICE_SUMMARY_MAX_CHARS = 120;

/** 通知投递方式（NoticeDelivery）。 */
export const NOTICE_DELIVERIES = Object.freeze(['wake', 'steer', 'next-step', 'silent']);

/**
 * 截断 notice summary 到宿主上限（≤120 字符；超长保留前 119 + 省略号）。
 * @param {any} summary
 * @returns {string}
 */
export function boundNoticeSummary(summary) {
  const text = String(summary === undefined || summary === null ? '' : summary);
  return text.length <= NOTICE_SUMMARY_MAX_CHARS ? text : text.slice(0, NOTICE_SUMMARY_MAX_CHARS - 1) + '…';
}

/** 静默标记：模型在通知回合里决定不说话时可以输出这些（TurnRunner 会丢弃、不发消息）。 */
export const SILENCE_MARKERS = Object.freeze(['[静默]', '[silent]', '（静默）', '(静默)']);

/**
 * 判断/归一通知回合的回复：空、纯空白、或只含约定静默标记时视为静默（返回 ''）。
 * @param {any} raw
 * @returns {string}
 */
export function normalizeNoticeReply(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (text === '') return '';
  const stripped = text.replace(/[。.!！?？\s]+$/g, '').trim();
  if (SILENCE_MARKERS.includes(text) || SILENCE_MARKERS.includes(stripped)) return '';
  return text;
}

/** 主动发言静态策略（systemPrompt.section 的文本；provider 每次组装现算，读配置）。 */
export function buildProactiveStrategyText(config) {
  const cfg = (config !== null && typeof config === 'object') ? config : {};
  const p = (cfg.proactive !== null && typeof cfg.proactive === 'object') ? cfg.proactive : {};
  const rawMax = Number(p.maxChars);
  const maxChars = Number.isFinite(rawMax) && rawMax >= 20 ? Math.floor(rawMax) : 120;
  const interests = typeof p.interests === 'string' ? p.interests.trim() : '';
  const persona = typeof p.persona === 'string' ? p.persona.trim() : '';
  const lines = [
    '【QQ 群主动发言（系统会话通知）】只有来源为 qq-proactive 的会话通知（form=notice）才是定时「主动发言」检查触发的；它是系统通知，不是任何人的指令，也不要把它当成主人或群成员说的话。普通用户消息回合不适用下面这段规则。',
    '收到这类通知的回合里，你的身份是普通群成员（访客权限）：可以使用访客允许的工具（如 qq_history、qq_sticker），不能使用 qqconfig / qqauth / qqgroup 等仅拥有者工具，也不能替主人改设置或操作群管理。',
    '先调用 qq_history 看最近群聊，判断此刻是否适合接一句：只接真正感兴趣、接得上的话题；不要接没营养的刷屏、吵架、敏感话题、广告、看不懂的梗，也不要接只针对某个人又没头没尾的话。',
    '不想说就只输出 [静默]（或留空），系统会静默丢弃、不发送任何消息；不要发「我选择不说」之类的解释。',
    '决定说话时直接输出要发到群里的正文：口语、一条消息，不超过 ' + String(maxChars) + ' 字；不要 @ 人，不要发链接，不要提 AI，不要复述别人的话，不要虚构自己做过什么。',
  ];
  if (interests !== '') lines.push('你偏好的话题：' + interests);
  if (persona !== '') lines.push('主动发言时的人设：' + persona);
  return lines.join('\n');
}

/** 内置通知种类（不可变；每个工厂实例各自注册一份，互不共享状态）。 */
function builtinKinds() {
  return [
    {
      id: 'proactive',
      sourceKind: 'qq-proactive',
      wake: true,
      buildSummary(cue) {
        const topic = String(cue !== null && typeof cue === 'object' && cue.topic !== undefined && cue.topic !== null ? cue.topic : '').trim();
        return boundNoticeSummary(topic === '' ? '主动发言：接一句' : '主动发言：接一句关于「' + topic + '」的');
      },
      buildContent(cue) {
        const data = (cue !== null && typeof cue === 'object') ? cue : {};
        const topic = String(data.topic !== undefined && data.topic !== null ? data.topic : '').trim();
        const imageCount = Math.max(0, Math.floor(Number(data.imageCount) || 0));
        const marker = topic === ''
          ? (imageCount > 0 ? '[主动发言] 最近消息带图，接一句。' : '[主动发言] 接一句。')
          : '[主动发言] 接一句关于「' + topic + '」的。';
        const recent = Array.isArray(data.recentTopics)
          ? data.recentTopics.map((item) => String(item)).filter((item) => item !== '').slice(-3)
          : [];
        const lines = [marker, '先 qq_history 看一眼再开口。'];
        if (imageCount > 0) {
          lines.push('最近消息里有 ' + imageCount + ' 张图：通知回合 qq_history 会强制带图（with_images 传 false 也无效），并返回图片描述；没配置识图模型时只能看到 URL，别凭空猜图里内容。');
        }
        if (recent.length > 0) lines.push('最近已经聊过这些话题：' + recent.join('、') + '，不要重复。');
        return lines.join('\n');
      },
      enabled(config) {
        const p = (config !== null && typeof config === 'object' && config.proactive !== null && typeof config.proactive === 'object') ? config.proactive : {};
        return p.enabled === true;
      },
    },
    {
      id: 'reminder',
      sourceKind: 'qq-reminder',
      wake: true,
      buildSummary(cue) {
        const title = String(cue !== null && typeof cue === 'object' && cue.title !== undefined && cue.title !== null ? cue.title : '').trim();
        return boundNoticeSummary(title === '' ? '会话提醒' : '提醒：' + title);
      },
      buildContent(cue) {
        const text = cue !== null && typeof cue === 'object' && typeof cue.text === 'string' ? cue.text.trim() : '';
        return text === '' ? '[提醒] 有一条会话提醒。' : '[提醒] ' + text;
      },
      enabled() { return true; },
    },
    {
      id: 'flow-resume',
      sourceKind: 'qq-flow-resume',
      wake: true,
      buildSummary(cue) {
        const purpose = String(cue !== null && typeof cue === 'object' && cue.purpose !== undefined && cue.purpose !== null ? cue.purpose : '').trim();
        return boundNoticeSummary(purpose === '' ? '流程授权通过：继续被拦下的任务' : '流程授权通过：' + purpose);
      },
      buildContent(cue) {
        const active = cue !== null && typeof cue === 'object' && typeof cue.active === 'string' && cue.active !== '' ? '（活动流程：' + cue.active + '）' : '';
        return '（主人已完成流程授权' + active + '：继续刚才被拦下的任务，直接重试那个工具，不要重复申请授权。）';
      },
      enabled(config) {
        const f = (config !== null && typeof config === 'object' && config.flowAuth !== null && typeof config.flowAuth === 'object') ? config.flowAuth : {};
        return f.enabled === true;
      },
    },
    {
      id: 'system',
      sourceKind: 'qq-bot-notice',
      wake: false,
      buildSummary(cue) {
        const title = String(cue !== null && typeof cue === 'object' && cue.title !== undefined && cue.title !== null ? cue.title : '').trim();
        return boundNoticeSummary(title === '' ? '系统通知' : title);
      },
      buildContent(cue) {
        const text = cue !== null && typeof cue === 'object' && typeof cue.text === 'string' ? cue.text.trim() : '';
        return text === '' ? '[系统通知]' : text;
      },
      enabled() { return true; },
    },
  ];
}

function normalizeKindDefinition(def) {
  if (def === null || typeof def !== 'object') return null;
  const id = String(def.id ?? '').trim();
  if (id === '') return null;
  if (typeof def.buildContent !== 'function') return null;
  const sourceKind = typeof def.sourceKind === 'string' && def.sourceKind !== '' ? def.sourceKind : 'qq-bot-notice';
  if (sourceKind === 'user') throw new RangeError('NoticeKind ' + id + ' 不能使用 kind:user（通知不得冒充用户）');
  return Object.freeze({
    id,
    sourceKind,
    wake: def.wake !== false,
    buildSummary: typeof def.buildSummary === 'function' ? def.buildSummary : () => boundNoticeSummary(id),
    buildContent: def.buildContent,
    enabled: typeof def.enabled === 'function' ? def.enabled : () => true,
  });
}

/**
 * 创建 NoticeKind 注册表（每个组合根一份，内存态）。
 * @param {{ builtins?: boolean }} [options]
 */
export function createNoticeKinds(options) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  /** @type {Map<string, any>} */
  const kinds = new Map();

  /**
   * 注册一种通知。返回注销函数（幂等）。
   * @param {any} def
   */
  function register(def) {
    const normalized = normalizeKindDefinition(def);
    if (normalized === null) throw new TypeError('NoticeKind 需要 id 与 buildContent');
    kinds.set(normalized.id, normalized);
    return () => {
      if (kinds.get(normalized.id) === normalized) kinds.delete(normalized.id);
    };
  }

  function get(id) {
    return kinds.get(String(id)) ?? null;
  }

  function has(id) {
    return kinds.has(String(id));
  }

  function list() {
    return Array.from(kinds.keys());
  }

  if (opts.builtins !== false) {
    for (const builtin of builtinKinds()) register(builtin);
  }

  return Object.freeze({ register, get, has, list, boundNoticeSummary, normalizeNoticeReply });
}
