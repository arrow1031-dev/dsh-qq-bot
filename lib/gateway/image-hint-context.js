/**
 * 图片提示（reply.imageHint）按需动态注入（P2-3 / REPORT.md §6、context-token.md）。
 *
 * 背景：reply.imageHint（默认 154 字符 ≈ 73 token）以前挂在 agent 级 systemPrompt.section
 * （qq:image-hint, order 200）上——每个 QQ 会话无论有没有图都常驻系统提示。实际上这段提示
 * 只在「这一步的输入真的带图」时才有用（正文 [图片<文件名>]、[图片描述]、[被回复消息的图片]、
 * [图片文件] 或 image 内容块）。
 *
 * 选型：用 DSH 0.4 的 agent/pre-step 瀑布（prepend:true）+ 带 source 的 snapshot 用户消息，
 * 不用 systemPrompt.context()：
 *   - systemPrompt.context() 贡献进整份 runtime-context 快照（含工作目录/文件策略等，本机实测
 *     约 825 字符 ≈ 271 token），按 sections 整体去重；图片提示随步骤开/关会让整份快照反复重发，
 *     且 provider 只能拿到 session，判断「本步是否新来一张图」很别扭；
 *   - pre-step 拿到本步真正领取到的 decision.messages：只有其中确实存在带图消息（且该消息 id
 *     还没注入过）时，才在消息末尾追加一条 <system-reminder> 包裹的 snapshot 用户消息
 *     （与 DSH 官方 time-context / latest-reminder 同形态：{kind:'qq-image-hint', form:'snapshot',
 *     sections:[{name:'qq:image-hint', text}]}）。纯文字步骤零注入；同一步/同一回合的后续 step
 *     不重复；后续再出现新图（或压缩后再次出现）按新消息 id 再次注入；每次注入时读取当前配置，
 *     reply.imageHint 热更新即时生效；宿主没有 agent.ctx.on 或注册失败时返回 false，由
 *     turn-runtime 走原来的「把提示内联进带图消息」回退路径。
 *
 * 纯逻辑 + 一个 attach()；不直接依赖 DSH 包（消息对象由本地 uid 构造，与 turn-runtime 同形）。
 */

export const IMAGE_HINT_SOURCE_KIND = 'qq-image-hint';
export const IMAGE_HINT_SECTION_NAME = 'qq:image-hint';
/** 记过的消息 id 上限（防超长会话无界增长；旧的图消息已被压缩/滚出窗口，重新注入无意义）。 */
export const IMAGE_HINT_SEEN_LIMIT = 512;

/**
 * 判断一条消息是否需要图片提示：带 image 内容块，或正文含图片占位/描述标记
 * （[图片<文件名>] / [被回复消息的图片] / [图片文件] / [图片描述]）。
 * 注意：不把裸字面量 [图片] 算进来（用户纯文字里手打 [图片] 不该触发注入；引用文本里的
 * [图片] 已在 turn-runtime 里换成全角 ［图片］）。
 */
const IMAGE_MARKER_RE = /\[(?:图片<[^\]\n>]+>|被回复消息的图片|图片文件|图片描述)\]/;

/**
 * @param {any} message
 * @returns {boolean}
 */
export function messageNeedsImageHint(message) {
  if (message === null || message === undefined || typeof message !== 'object') return false;
  const source = (message.source !== null && typeof message.source === 'object') ? message.source : null;
  if (source !== null && (source.kind === IMAGE_HINT_SOURCE_KIND || source.kind === 'runtime-context')) return false;
  const content = Array.isArray(message.content) ? message.content : [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type === 'image' || block.type === 'image_url') return true;
    if (block.type === 'text' && typeof block.text === 'string' && IMAGE_MARKER_RE.test(block.text)) return true;
  }
  return false;
}

/**
 * 读当前配置里的图片提示文本（每次注入时现读，等价于 provider 函数）。
 * @param {any} config
 * @returns {string}
 */
export function buildImageHintText(config) {
  const cfg = (config !== null && typeof config === 'object') ? config : {};
  const reply = (cfg.reply !== null && typeof cfg.reply === 'object') ? cfg.reply : {};
  const raw = reply.imageHint;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * 构造一条模型可见的图片提示 snapshot 用户消息（与 DSH 官方 pre-step 注入同形）。
 * @param {string} hint
 * @param {(prefix: string) => string} [uid]
 * @returns {any}
 */
export function buildImageHintMessage(hint, uid) {
  const text = String(hint === undefined || hint === null ? '' : hint);
  const escaped = text.replace(/<\/system-reminder\s*>/gi, '&lt;/system-reminder&gt;');
  const id = (typeof uid === 'function') ? uid('qqimghint') : ('qqimghint-' + Date.now().toString(36));
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: '<system-reminder>\n' + escaped + '\n</system-reminder>' }],
    source: {
      kind: IMAGE_HINT_SOURCE_KIND,
      form: 'snapshot',
      sections: [{ name: IMAGE_HINT_SECTION_NAME, text }],
    },
  };
}

/**
 * @param {{
 *   getConfig?: () => any,
 *   uid?: (prefix: string) => string,
 *   log?: (line: string) => void,
 *   describeError?: (error: any) => string
 * }} deps
 */
export function createImageHintInjector(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const getConfig = typeof d.getConfig === 'function' ? d.getConfig : () => ({});
  const uid = typeof d.uid === 'function' ? d.uid : (prefix) => String(prefix || 'qqimghint') + '-' + Date.now().toString(36);
  const log = typeof d.log === 'function' ? d.log : () => {};
  const describeError = typeof d.describeError === 'function'
    ? d.describeError
    : (error) => (error !== null && error !== undefined && error.message ? String(error.message) : String(error));
  /** agent -> true（已挂 pre-step 钩子） */
  const attached = new WeakSet();
  /** agent -> { ids: Set<string>, objs: WeakSet<object> }（已注入过的消息，避免同步/重试重复） */
  const seenByAgent = new WeakMap();

  function seenFor(agent) {
    let state = seenByAgent.get(agent);
    if (state === undefined) {
      state = { ids: new Set(), objs: new WeakSet() };
      seenByAgent.set(agent, state);
    }
    return state;
  }

  function wasSeen(state, message) {
    if (typeof message.id === 'string' && message.id !== '') return state.ids.has(message.id);
    return state.objs.has(message);
  }

  function markSeen(state, message) {
    if (typeof message.id === 'string' && message.id !== '') {
      state.ids.add(message.id);
      if (state.ids.size > IMAGE_HINT_SEEN_LIMIT) {
        const oldest = state.ids.values().next().value;
        if (oldest !== undefined) state.ids.delete(oldest);
      }
      return;
    }
    if (message !== null && typeof message === 'object') state.objs.add(message);
  }

  /**
   * 在 agent 作用域挂一次 agent/pre-step 监听（幂等）。
   * @param {any} agent
   * @returns {boolean} true = 钩子已挂上（或此前已挂）；false = 缺 agent.ctx.on / 注册失败 → 调用方走内联回退
   */
  function attach(agent) {
    if (agent === null || agent === undefined || typeof agent !== 'object') return false;
    if (attached.has(agent) === true) return true;
    const agentCtx = agent.ctx;
    if (agentCtx === null || agentCtx === undefined || typeof agentCtx.on !== 'function') return false;
    const handler = async (payload, next) => {
      const decision = await next();
      try {
        if (decision === null || decision === undefined || typeof decision !== 'object') return decision;
        if (decision.kind !== 'enter') return decision;
        if (payload !== null && payload !== undefined && payload.signal !== undefined && payload.signal !== null && payload.signal.aborted === true) return decision;
        const hint = buildImageHintText(getConfig());
        if (hint === '') return decision;
        const messages = Array.isArray(decision.messages) ? decision.messages : [];
        const state = seenFor(agent);
        const picked = [];
        for (const message of messages) {
          if (messageNeedsImageHint(message) !== true) continue;
          if (wasSeen(state, message) === true) continue;
          picked.push(message);
        }
        if (picked.length === 0) return decision;
        for (const message of picked) markSeen(state, message);
        return { ...decision, messages: [...messages, buildImageHintMessage(hint, uid)] };
      } catch (error) {
        // 注入失败绝不能阻断回合：退回不带提示的原始 decision。
        log('图片提示按需注入失败（忽略，不影响本步）：' + describeError(error));
        return decision;
      }
    };
    try {
      agentCtx.on('agent/pre-step', handler, { prepend: true });
      attached.add(agent);
      return true;
    } catch (error) {
      log('图片提示 pre-step 钩子注册失败（走消息内回退）：' + describeError(error));
      return false;
    }
  }

  return { attach, messageNeedsImageHint, buildImageHintMessage, buildImageHintText };
}
