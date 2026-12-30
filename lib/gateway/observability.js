/**
 * 可观测状态快照（REPORT.md §9 R5 / 原 P2-4 可观测部分）。
 *
 * `qqbot status` 的诊断输出汇总：出站 outbox 的回执/在途统计、会话通知（notice）计数与在途、
 * 回合队列计数。只输出**计数与短标识**，不输出：
 *   - 消息正文 / 模型回复 / 通知 content 或 summary；
 *   - 通知 dedupeKey（proactive 的 dedupeKey 内嵌群聊话题归一文本，可能含群成员发言片段）；
 *   - token / URL query / 配置密钥（status 的既有 onebot 等字段保持原样，不在此处扩展）。
 *
 * 所有读取都对缺失的服务与抛错做降级（缺服务/抛错只给 0 或空数组，绝不让 status 失败）。
 */

const DETAIL_LIMIT_DEFAULT = 20;
const DETAIL_LIMIT_MAX = 100;

/** 非负有限数字，否则 0（防止 NaN/undefined/负值混进 JSON 诊断）。 */
function countOf(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function textOf(value) {
  if (value === undefined || value === null) return '';
  return String(value);
}

function safeCall(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}

function normalizeLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return DETAIL_LIMIT_DEFAULT;
  return Math.min(DETAIL_LIMIT_MAX, Math.floor(n));
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * 出站在途回执（outbox.pendingReceipts 的白名单投影；去掉可能的扩展字段）。
 * @param {any} item
 */
function projectReceipt(item) {
  const r = (item !== null && item !== undefined && typeof item === 'object') ? item : {};
  return {
    echo: textOf(r.echo),
    kind: textOf(r.kind),
    envelopeId: textOf(r.envelopeId),
    at: countOf(r.at),
  };
}

/**
 * 在途会话通知（noticeService.pendingNotices 的白名单投影）：**不含 dedupeKey**（可能含话题文本）。
 * @param {any} item
 */
function projectNotice(item) {
  const n = (item !== null && item !== undefined && typeof item === 'object') ? item : {};
  return {
    messageId: textOf(n.messageId),
    entryKey: textOf(n.entryKey),
    kindId: textOf(n.kindId),
    delivery: textOf(n.delivery),
    at: countOf(n.at),
  };
}

/**
 * 组装可观测快照。
 *
 * @param {{ outbox?: any, noticeService?: any, sessionApi?: any, turnQueue?: any, limit?: number }} [deps]
 * @returns {{
 *   outbox: { stats: Record<string, number>, pendingReceipts: Array<{ echo: string, kind: string, envelopeId: string, at: number }>, truncated: boolean },
 *   notices: { stats: Record<string, number>, pending: Array<{ messageId: string, entryKey: string, kindId: string, delivery: string, at: number }>, truncated: boolean },
 *   queue: { pendingTurns: number, busyConversations: number, orderLocks: number }
 * }}
 */
export function collectObservability(deps) {
  const d = (deps !== null && deps !== undefined && typeof deps === 'object') ? deps : {};
  const limit = normalizeLimit(d.limit);
  const outbox = d.outbox;
  const noticeService = d.noticeService;
  const sessionApi = d.sessionApi;
  const turnQueue = d.turnQueue;

  // ── outbox：回执/在途统计 ────────────────────────────────────────────────
  const rawOutboxStats = safeCall(() => (outbox && typeof outbox.stats === 'function' ? outbox.stats() : null), null);
  const outboxStatsRaw = (rawOutboxStats !== null && rawOutboxStats !== undefined && typeof rawOutboxStats === 'object') ? rawOutboxStats : {};
  const outboxStats = {
    delivered: countOf(outboxStatsRaw.delivered),
    accepted: countOf(outboxStatsRaw.accepted),
    failed: countOf(outboxStatsRaw.failed),
    dropped: countOf(outboxStatsRaw.dropped),
    timeouts: countOf(outboxStatsRaw.timeouts),
    parts: countOf(outboxStatsRaw.parts),
    pending: countOf(outboxStatsRaw.pending),
    queues: countOf(outboxStatsRaw.queues),
  };
  const rawReceipts = safeCall(() => (outbox && typeof outbox.pendingReceipts === 'function' ? outbox.pendingReceipts() : []), []);
  const allReceipts = listOf(rawReceipts);
  const pendingReceipts = allReceipts.slice(0, limit).map(projectReceipt);

  // ── notices：通知计数与在途 ──────────────────────────────────────────────
  const rawNoticeStats = safeCall(() => (noticeService && typeof noticeService.stats === 'function' ? noticeService.stats() : null), null);
  const noticeStatsRaw = (rawNoticeStats !== null && rawNoticeStats !== undefined && typeof rawNoticeStats === 'object') ? rawNoticeStats : {};
  const noticeStats = {
    delivered: countOf(noticeStatsRaw.delivered),
    deduped: countOf(noticeStatsRaw.deduped),
    cancelled: countOf(noticeStatsRaw.cancelled),
    rejected: countOf(noticeStatsRaw.rejected),
    pending: countOf(noticeStatsRaw.pending),
    dedupe: countOf(noticeStatsRaw.dedupe),
  };
  const rawPendingNotices = safeCall(() => {
    if (noticeService && typeof noticeService.pendingNotices === 'function') return noticeService.pendingNotices();
    if (noticeService && typeof noticeService.pendingReceipts === 'function') return noticeService.pendingReceipts();
    return [];
  }, []);
  const allNotices = listOf(rawPendingNotices);
  const pendingNotices = allNotices.slice(0, limit).map(projectNotice);

  // ── queue：回合队列计数 ──────────────────────────────────────────────────
  const entries = safeCall(() => (sessionApi && typeof sessionApi.entries === 'function' ? sessionApi.entries() : []), []);
  let pendingTurns = 0;
  let busyConversations = 0;
  for (const entry of listOf(entries)) {
    const n = countOf(entry !== null && entry !== undefined && typeof entry === 'object' ? entry.pendingTurns : 0);
    if (n > 0) {
      pendingTurns += n;
      busyConversations += 1;
    }
  }
  const queueService = (turnQueue !== null && turnQueue !== undefined)
    ? turnQueue
    : (sessionApi && sessionApi.turnQueue !== null && sessionApi.turnQueue !== undefined ? sessionApi.turnQueue : null);
  const queueSnap = safeCall(() => (queueService && typeof queueService.snapshot === 'function' ? queueService.snapshot() : null), null);
  const orderLocks = countOf(queueSnap !== null && queueSnap !== undefined ? queueSnap.orderLocks : 0);

  return {
    outbox: { stats: outboxStats, pendingReceipts, truncated: allReceipts.length > pendingReceipts.length },
    notices: { stats: noticeStats, pending: pendingNotices, truncated: allNotices.length > pendingNotices.length },
    queue: { pendingTurns, busyConversations, orderLocks },
  };
}
