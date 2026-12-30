#!/usr/bin/env node
/**
 * 可观测状态自测：`node test/test-observability.mjs`
 *
 * 覆盖 gateway/observability.js 的 collectObservability（outbox 回执/在途、通知计数与在途、队列计数，
 * 敏感字段过滤、上限截断、缺服务/抛错降级）与 qqbot status 的新增字段（既有 JSON 形状保持兼容）。
 */
import { collectObservability } from '../lib/gateway/observability.js';
import { createQqbotTool } from '../lib/tools/defs/qqbot.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const json = (v) => JSON.stringify(v);

console.log('1. collectObservability：outbox 回执 / 通知在途 / 队列计数');
{
  const outbox = {
    stats: () => ({ delivered: 5, accepted: 2, failed: 1, dropped: 0, timeouts: 1, parts: 9, pending: 2, queues: 1 }),
    pendingReceipts: () => [
      { echo: 'qqo-om_1-0', kind: 'text', envelopeId: 'om_1', at: 1000, secret: 'tok-should-drop' },
      { echo: 'qqo-om_2-0', kind: 'rich', envelopeId: 'om_2', at: 2000, message: '正文不应出现' },
    ],
  };
  const noticeService = {
    stats: () => ({ delivered: 3, deduped: 1, cancelled: 0, rejected: 2, pending: 2, dedupe: 1 }),
    pendingNotices: () => [
      { messageId: 'n1', entryKey: 'group-123', kindId: 'proactive', delivery: 'wake', dedupeKey: 'proactive:123:敏感话题', at: 3000, content: '通知正文' },
      { messageId: 'n2', entryKey: 'group-456', kindId: 'system', delivery: 'silent', dedupeKey: '', at: 4000, summary: '摘要' },
    ],
  };
  const sessionApi = {
    entries: () => [{ key: 'group-1', pendingTurns: 2 }, { key: 'group-2', pendingTurns: 0 }, { key: 'group-3', pendingTurns: 1 }],
    turnQueue: { snapshot: () => ({ orderLocks: 4 }) },
  };
  const snap = collectObservability({ outbox, noticeService, sessionApi });
  check('outbox.stats 逐项计数', json(snap.outbox.stats) === json({ delivered: 5, accepted: 2, failed: 1, dropped: 0, timeouts: 1, parts: 9, pending: 2, queues: 1 }), json(snap.outbox.stats));
  check('pendingReceipts 白名单字段（丢弃 secret 等扩展字段）',
    snap.outbox.pendingReceipts.length === 2
      && json(snap.outbox.pendingReceipts[0]) === json({ echo: 'qqo-om_1-0', kind: 'text', envelopeId: 'om_1', at: 1000 })
      && json(snap.outbox.pendingReceipts[1]) === json({ echo: 'qqo-om_2-0', kind: 'rich', envelopeId: 'om_2', at: 2000 }),
    json(snap.outbox.pendingReceipts));
  check('notices.stats 逐项计数', json(snap.notices.stats) === json({ delivered: 3, deduped: 1, cancelled: 0, rejected: 2, pending: 2, dedupe: 1 }), json(snap.notices.stats));
  check('pendingNotices 不含 dedupeKey / content / summary（只留短标识）',
    snap.notices.pending.length === 2
      && json(snap.notices.pending[0]) === json({ messageId: 'n1', entryKey: 'group-123', kindId: 'proactive', delivery: 'wake', at: 3000 })
      && json(snap.notices.pending[1]) === json({ messageId: 'n2', entryKey: 'group-456', kindId: 'system', delivery: 'silent', at: 4000 }),
    json(snap.notices.pending));
  const serialized = json(snap);
  check('整个快照序列化后不含敏感/正文内容',
    !serialized.includes('敏感话题') && !serialized.includes('tok-should-drop') && !serialized.includes('正文不应出现')
      && !serialized.includes('通知正文') && !serialized.includes('摘要') && !serialized.includes('dedupeKey'));
  check('queue：pendingTurns 求和 / busy 会话数 / 顺序锁数',
    snap.queue.pendingTurns === 3 && snap.queue.busyConversations === 2 && snap.queue.orderLocks === 4, json(snap.queue));
  check('列表未截断时 truncated=false', snap.outbox.truncated === false && snap.notices.truncated === false);
  const viaQueue = collectObservability({ sessionApi: { entries: () => [] }, turnQueue: { snapshot: () => ({ orderLocks: 9 }) } });
  check('显式 turnQueue 参数优先于 sessionApi.turnQueue', viaQueue.queue.orderLocks === 9);
}

console.log('\n2. 截断与降级（缺服务 / 抛错都不让 status 失败）');
{
  const many = Array.from({ length: 5 }, (_, i) => ({ echo: 'e' + i, kind: 'text', envelopeId: 'om_' + i, at: i }));
  const snap = collectObservability({
    outbox: { stats: () => ({ pending: 5 }), pendingReceipts: () => many },
    noticeService: { stats: () => ({ pending: 5 }), pendingNotices: () => many.map((r) => ({ messageId: r.echo, entryKey: 'group-1', kindId: 'k', delivery: 'wake', at: r.at })) },
    limit: 2,
  });
  check('limit 截断 pendingReceipts / pending 列表并标 truncated',
    snap.outbox.pendingReceipts.length === 2 && snap.outbox.truncated === true && snap.notices.pending.length === 2 && snap.notices.truncated === true);
  check('stats 仍是原始计数（不被截断影响）', snap.outbox.stats.pending === 5 && snap.notices.stats.pending === 5);
  const zero = collectObservability();
  check('无任何依赖：全 0 / 空数组 / truncated=false',
    zero.outbox.stats.delivered === 0 && zero.outbox.pendingReceipts.length === 0 && zero.outbox.truncated === false
      && zero.notices.stats.delivered === 0 && zero.notices.pending.length === 0 && zero.queue.pendingTurns === 0 && zero.queue.orderLocks === 0,
    json(zero));
  const bad = collectObservability({
    outbox: { stats: () => { throw new Error('boom'); }, pendingReceipts: () => { throw new Error('boom'); } },
    noticeService: { stats: () => { throw new Error('boom'); }, pendingNotices: () => { throw new Error('boom'); } },
    sessionApi: { entries: () => { throw new Error('boom'); }, turnQueue: { snapshot: () => { throw new Error('boom'); } } },
  });
  check('依赖抛错：降级为零值，不向外抛', bad.outbox.stats.delivered === 0 && bad.notices.pending.length === 0 && bad.queue.orderLocks === 0);
  const alias = collectObservability({ noticeService: { pendingReceipts: () => [{ messageId: 'm', entryKey: 'e', kindId: 'k', delivery: 'wake', at: 1 }] } });
  check('noticeService 只有 pendingReceipts 别名时也兼容', alias.notices.pending.length === 1 && alias.notices.pending[0].messageId === 'm');
  const weird = collectObservability({
    outbox: { stats: () => ({ delivered: 'x', pending: -3 }), pendingReceipts: () => 'not-array' },
    sessionApi: { entries: () => [{ pendingTurns: NaN }, { pendingTurns: 2.9 }, null] },
  });
  check('非法数字/非数组输入被归一（NaN/负值→0，小数取整）',
    weird.outbox.stats.delivered === 0 && weird.outbox.stats.pending === 0 && weird.outbox.pendingReceipts.length === 0
      && weird.queue.pendingTurns === 2 && weird.queue.busyConversations === 1, json(weird));
}

console.log('\n3. qqbot status：新增 outbox / notices / queue 字段且既有形状兼容');
{
  const makeTool = (overrides = {}) => createQqbotTool({
    defineTool: (spec) => spec,
    cfg: () => ({
      mode: 'forward', admin: { allowConsole: false },
      onebot: { wsUrl: 'ws://127.0.0.1:3001', listen: '', httpUrl: '' },
      group: { enabled: true, requireAt: true, allow: [] },
      private: { enabled: true, allow: [] },
      perChatSession: true,
    }),
    state: {
      connected: true, statusReason: '', adapterPid: 123, listenPort: 3001, restarts: 0, dsh: null,
      stats: { inbound: 3, accepted: 2, skipped: 1, replies: 2, chunks: 3, errors: 0, guestBlocked: 0, admin: 0, actions: 0, notices: 4, flowBlocked: 0 },
    },
    entryForAgent: () => null,
    listConversations: () => [{ conversation: 'group-33333', sessionId: 'qqbot-group-33333', turns: 2, agentStatus: 'idle' }],
    interruptConversations: () => [],
    currentAdapterPath: () => '/tmp/adapter.mjs',
    storage: { rootSync: () => '/tmp/QQ_msg', subdir: () => '/tmp/QQ_msg/qq-images' },
    runProactiveTickFor: async () => ({ ok: true }),
    hasOutbound: () => true,
    deliverEnvelope: async () => ({ ok: true }),
    describeError: String,
    outbox: {
      stats: () => ({ delivered: 7, accepted: 1, failed: 0, dropped: 0, timeouts: 0, parts: 8, pending: 1, queues: 0 }),
      pendingReceipts: () => [{ echo: 'qqo-om_9-0', kind: 'text', envelopeId: 'om_9', at: 111 }],
    },
    getNoticeService: () => ({
      stats: () => ({ delivered: 2, deduped: 0, cancelled: 0, rejected: 1, pending: 1, dedupe: 0 }),
      pendingNotices: () => [{ messageId: 'n9', entryKey: 'group-33333', kindId: 'proactive', delivery: 'wake', dedupeKey: 'proactive:33333:秘密话题', at: 222 }],
    }),
    sessionApi: {
      entries: () => [{ key: 'group-33333', pendingTurns: 1 }],
      turnQueue: { snapshot: () => ({ orderLocks: 2 }) },
    },
    ...overrides,
  }).execute({ action: 'status' }, { agent: null });

  const status = await makeTool();
  check('status 仍 ok/connected，既有顶层键都在',
    status.ok === true && status.connected === true && status.reason === '' && status.mode === 'forward'
      && status.onebot && status.adapter && status.runtime && status.workspace === '/tmp/QQ_msg'
      && status.policy && status.stats && Array.isArray(status.conversations),
    json(Object.keys(status)));
  check('既有 stats 计数原样（含 inbound notice 事件计数 notices=4）',
    status.stats.accepted === 2 && status.stats.replies === 2 && status.stats.notices === 4, json(status.stats));
  check('outbox 字段：stats + pendingReceipts', status.outbox.stats.delivered === 7 && status.outbox.pendingReceipts.length === 1
    && status.outbox.pendingReceipts[0].echo === 'qqo-om_9-0' && status.outbox.truncated === false, json(status.outbox));
  check('notices 字段：stats + pending（无 dedupeKey）', status.notices.stats.delivered === 2 && status.notices.pending.length === 1
    && status.notices.pending[0].messageId === 'n9' && status.notices.pending[0].dedupeKey === undefined, json(status.notices));
  check('queue 字段：pendingTurns / busyConversations / orderLocks', status.queue.pendingTurns === 1 && status.queue.busyConversations === 1 && status.queue.orderLocks === 2, json(status.queue));
  check('status 序列化不含通知 dedupeKey 里的群聊话题文本', !json(status).includes('秘密话题'));

  const minimal = await makeTool({ outbox: undefined, getNoticeService: undefined, sessionApi: undefined });
  check('旧调用方未注入可观测依赖时：status 仍可用且新字段为零值（向后兼容）',
    minimal.ok === true && minimal.outbox.stats.delivered === 0 && minimal.notices.pending.length === 0 && minimal.queue.pendingTurns === 0,
    json({ outbox: minimal.outbox, notices: minimal.notices, queue: minimal.queue }));
}

console.log('\n' + pass + '/' + (pass + fail) + ' 项通过');
if (fail > 0) { console.log('可观测状态自测失败'); process.exit(1); }
console.log('可观测状态自测通过');
process.exit(0);
