/**
 * 行内媒体占位符登记表（P1-4 开放行内占位符）：让工具把「本回合刚生成/选中的媒体」
 * 交给模型，模型在回复正文里写占位符（参照 HTML 命名：[/img/]、多张编号 [/img#2/]；换行 [/br/]）即可在
 * 该位置行内发出（由 outbox/翻译器按协议能力还原成段数组或降级为标签文本）。
 *
 * 生命周期：按「会话目标」隔离（group-<id> / private-<id>，与 outbox 的 conversation 同口径）；
 * 工具在回合内登记条目并拿到 token；回合发送最终回复时 turn-runtime take 出来交给
 * outbound.sendReply 作为 envelope.placeholders（用完即清，不跨回合残留）。
 */

/** 把 MessageTarget / {messageType,targetId} / 字符串统一成 outbox 的 conversation 键。 */
export function conversationKeyOf(target) {
  if (typeof target === 'string') return target;
  if (target === null || target === undefined || typeof target !== 'object') return '';
  if (typeof target.conversation === 'string' && target.conversation !== '') return target.conversation;
  const kind = target.kind === 'group' || target.messageType === 'group' ? 'group' : 'private';
  const raw = target.id !== undefined && target.id !== null ? target.id : target.targetId;
  const id = raw === undefined || raw === null ? '' : String(raw);
  return id === '' ? '' : kind + '-' + id;
}

/**
 * @param {{ maxEntriesPerScope?: number }} [options]
 */
export function createReplyMediaRegistry(options) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const maxPerScope = Number.isFinite(Number(opts.maxEntriesPerScope)) && Number(opts.maxEntriesPerScope) > 0
    ? Math.floor(Number(opts.maxEntriesPerScope)) : 16;
  /** @type {Map<string, any[]>} */
  const byScope = new Map();
  let seq = 0;

  function scopeKey(scope) {
    return conversationKeyOf(scope);
  }

  /**
   * 登记一条媒体条目，返回给模型用的占位符 token。
   * @param {any} scope 会话目标（MessageTarget / {messageType,targetId} / conversation 字符串）
   * @param {{ kind: string, label?: string, data?: any, alt?: string, sticker?: boolean }} spec
   * @returns {{ token: string, index: number, label: string, id: string }}
   */
  function add(scope, spec) {
    const key = scopeKey(scope);
    if (key === '') throw new Error('replyMedia.add: 缺少会话目标');
    const raw = (spec !== null && typeof spec === 'object') ? spec : {};
    const kind = String(raw.kind === undefined || raw.kind === null ? '' : raw.kind).toLowerCase();
    if (kind === '') throw new Error('replyMedia.add: 缺少媒体类型 kind');
    const label = (typeof raw.label === 'string' && raw.label !== '') ? raw.label
      : (kind === 'sticker' ? '表情包' : (kind === 'image' ? '图片' : '文件'));
    let list = byScope.get(key);
    if (list === undefined) { list = []; byScope.set(key, list); }
    seq += 1;
    const entry = {
      id: 'rm_' + String(seq),
      label,
      kind,
      ...(raw.data !== undefined ? { data: raw.data } : {}),
      ...(raw.alt !== undefined ? { alt: raw.alt } : {}),
      ...(raw.sticker === true || kind === 'sticker' ? { sticker: true } : {}),
      order: list.length,
      token: '',
      createdAt: Date.now(),
    };
    list.push(entry);
    while (list.length > maxPerScope) list.shift();
    // 重新编号（order 与 placeholders 数组下标一致，#n 绑定才稳定）
    for (let i = 0; i < list.length; i += 1) list[i].order = i;
    const index = list.indexOf(entry);
    // HTML 风格占位符命名：图片/表情包统一叫 img；同回合多张按登记顺序编号（第一张 [/img/]，其后 [/img#2/]）。
    // 编号是 session 内登记表下标（1-based），所以绘图与表情包混用时 token 仍各自唯一、不会互相顶掉。
    const tag = (kind === 'image' || kind === 'sticker') ? 'img' : label;
    const token = index === 0 ? '[/' + tag + '/]' : '[/' + tag + '#' + String(index + 1) + '/]';
    entry.token = token;
    return { token, index, label: tag, id: entry.id };
  }

  /** 只读查看某会话当前登记（不消费）。 */
  function peek(scope) {
    const key = scopeKey(scope);
    const list = byScope.get(key);
    return list === undefined ? [] : list.map((item) => ({ ...item }));
  }

  /** 取出并清空某会话登记（发给 outbound 时用）。 */
  function take(scope) {
    const key = scopeKey(scope);
    const list = byScope.get(key);
    if (list === undefined) return [];
    byScope.delete(key);
    return list.map((item) => ({ ...item }));
  }

  /** 清空某会话登记（回合开始/放弃时清掉上一轮残留）。 */
  function clear(scope) {
    const key = scopeKey(scope);
    if (key !== '') byScope.delete(key);
  }

  function size(scope) {
    const list = byScope.get(scopeKey(scope));
    return list === undefined ? 0 : list.length;
  }

  return Object.freeze({ add, peek, take, clear, size });
}
