/**
 * 引用（回复）消息正文的动态上下文注入。
 *
 * 背景：以前被引用消息的正文由 admission compose 拼到用户消息正文前面，直接出现在用户消息文本里；
 * 现在改为在 turn-runtime 构造好本条用户消息后，把引用块登记到本条消息 id 上，
 * 由 agent 作用域的 agent/pre-step 钩子在本步领取到该消息时追加一条带 source 的 snapshot 用户消息
 * （与 DSH 官方 time-context / latest-reminder、本插件 image-hint-context 同形态）：
 *   source: { kind: 'qq-quote-context', form: 'snapshot', sections: [{ name: 'qq:quote-context', text }] }
 * 用户消息正文保持干净；引用块仍做单行化/方括号折全角/截断（由 buildQuotedReplyBlock 完成），
 * 并在 snapshot 内转义 </system-reminder> 防闭合注入。
 *
 * 宿主没有 agent.ctx.on（或注册失败）时 attach 返回 false，由 turn-runtime 退回旧的内联引用块。
 */

export const QUOTE_CONTEXT_SOURCE_KIND = 'qq-quote-context';
export const QUOTE_CONTEXT_SECTION_NAME = 'qq:quote-context';
/** 已注入过的消息 id 上限（防长会话无界增长）。 */
export const QUOTE_CONTEXT_SEEN_LIMIT = 512;
/** 待注入登记表上限（回合异常退出后遗留的条目会被最旧的挤掉）。 */
export const QUOTE_CONTEXT_PENDING_LIMIT = 256;

/**
 * 构造一条模型可见的引用上下文 snapshot 用户消息。
 * @param {string} text 已格式化好的引用块（buildQuotedReplyBlock 产物）
 * @param {(prefix: string) => string} [uid]
 * @returns {any}
 */
export function buildQuoteContextMessage(text, uid) {
  const raw = String(text === undefined || text === null ? '' : text);
  const escaped = raw.replace(/<\/system-reminder\s*>/gi, '&lt;/system-reminder&gt;');
  const id = (typeof uid === 'function') ? uid('qqquote') : ('qqquote-' + Date.now().toString(36));
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: '<system-reminder>\n' + escaped + '\n</system-reminder>' }],
    source: {
      kind: QUOTE_CONTEXT_SOURCE_KIND,
      form: 'snapshot',
      sections: [{ name: QUOTE_CONTEXT_SECTION_NAME, text: raw }],
    },
  };
}

/**
 * @param {{
 *   uid?: (prefix: string) => string,
 *   log?: (line: string) => void,
 *   describeError?: (error: any) => string
 * }} deps
 */
export function createQuoteContextInjector(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const uid = typeof d.uid === 'function' ? d.uid : (prefix) => String(prefix || 'qqquote') + '-' + Date.now().toString(36);
  const log = typeof d.log === 'function' ? d.log : () => {};
  const describeError = typeof d.describeError === 'function'
    ? d.describeError
    : (error) => (error !== null && error !== undefined && error.message ? String(error.message) : String(error));
  /** agent -> true（已挂 pre-step 钩子） */
  const attached = new WeakSet();
  /** agent -> Map<messageId, quoteText> */
  const pendingByAgent = new WeakMap();
  /** agent -> Set<messageId>（已注入过的消息，避免重试重复） */
  const seenByAgent = new WeakMap();

  function pendingFor(agent) {
    let pending = pendingByAgent.get(agent);
    if (pending === undefined) {
      pending = new Map();
      pendingByAgent.set(agent, pending);
    }
    return pending;
  }

  function seenFor(agent) {
    let seen = seenByAgent.get(agent);
    if (seen === undefined) {
      seen = new Set();
      seenByAgent.set(agent, seen);
    }
    return seen;
  }

  /** 登记某条即将送入 agent 的用户消息对应的引用上下文；等 pre-step 领取该消息时注入。 */
  function register(agent, messageId, text) {
    if (agent === null || agent === undefined || typeof agent !== 'object') return false;
    if (typeof messageId !== 'string' || messageId === '') return false;
    const content = String(text === undefined || text === null ? '' : text);
    if (content.trim() === '') return false;
    const pending = pendingFor(agent);
    pending.set(messageId, content);
    if (pending.size > QUOTE_CONTEXT_PENDING_LIMIT) {
      const oldest = pending.keys().next().value;
      if (oldest !== undefined) pending.delete(oldest);
    }
    return true;
  }

  /** 回合收尾清理未消费的登记（异常退出/宿主未触发 pre-step 时不留内存）。 */
  function forget(agent, messageId) {
    if (agent === null || agent === undefined || typeof agent !== 'object') return false;
    const pending = pendingByAgent.get(agent);
    if (pending === undefined) return false;
    return pending.delete(messageId);
  }

  /**
   * 在 agent 作用域挂一次 agent/pre-step 监听（幂等）。
   * @param {any} agent
   * @returns {boolean} true = 钩子已挂上（或此前已挂）；false = 缺 agent.ctx.on / 注册失败 → 调用方回退内联引用块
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
        const pending = pendingByAgent.get(agent);
        if (pending === undefined || pending.size === 0) return decision;
        const messages = Array.isArray(decision.messages) ? decision.messages : [];
        const seen = seenFor(agent);
        const injected = [];
        for (const message of messages) {
          if (message === null || message === undefined || typeof message !== 'object') continue;
          const id = message.id;
          if (typeof id !== 'string' || id === '' || pending.has(id) !== true) continue;
          const quoteText = pending.get(id);
          pending.delete(id);
          if (seen.has(id) === true) continue;
          seen.add(id);
          if (seen.size > QUOTE_CONTEXT_SEEN_LIMIT) {
            const oldest = seen.values().next().value;
            if (oldest !== undefined) seen.delete(oldest);
          }
          injected.push(buildQuoteContextMessage(quoteText, uid));
        }
        if (injected.length === 0) return decision;
        return { ...decision, messages: [...messages, ...injected] };
      } catch (error) {
        // 注入失败绝不能阻断回合：退回不带引用上下文的原始 decision。
        log('引用上下文按需注入失败（忽略，不影响本步）：' + describeError(error));
        return decision;
      }
    };
    try {
      agentCtx.on('agent/pre-step', handler, { prepend: true });
      attached.add(agent);
      return true;
    } catch (error) {
      log('引用上下文 pre-step 钩子注册失败（退回正文内联引用块）：' + describeError(error));
      return false;
    }
  }

  return { attach, register, forget, buildQuoteContextMessage };
}
