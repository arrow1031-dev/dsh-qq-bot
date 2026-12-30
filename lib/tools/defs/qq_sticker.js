// 工具定义（从 lib/tools/index.js 的 registerTools 按工具拆出，只搬不改）。
import { readFileSync } from 'node:fs';
import { resolveStickerTarget, seriesOfRel } from '../sticker.js';
import { pickStickerSendStyle } from '../../session/proactive.js';
import { isOwnerId } from '../../api/authority.js';
import { buildStickerSendFrames, currentSpeaker } from '../runtime.js';
import { resolveAdapterClient } from '../../gateway/adapter-client.js';

export function createQqStickerTool(env) {
  const { defineTool, cfg, entryForAgent, sticker, stickerGate, replyMedia, hasOutbound, deliverEnvelope, describeError } = env;
  const adapter = resolveAdapterClient(env);
  return defineTool({
        name: 'qq_sticker',
        description: '本机表情包图库（目录 + 索引 + AI 自动打标）。'
          // 隐式引导：不往会话提示词里加任何东西，靠工具描述告诉模型「什么时候该自己想起来用它」。
          // 「每轮都调一次」是本插件的核心约定：发不发交给闸门（概率 / 每小时上限 / 同图去重），
          // 判断权不留在模型手里——实测它会把整轮判成「正经场合」连着跳过，等于没有概率闸可言。
          + '**每次回复前都先调一次 action="send" 并传 send=false 拿行内占位符**，不用等用户开口要；'
          + '闸门（概率 / 每小时上限 / 同图去重）放行时会返回 token（形如 [/img/]），'
          + '把它写进你这条普通回复正文里想放的位置——表情包会和文字合成同一条消息（单气泡）一起发出去，不要另起一条只发表情包。'
          + '发不发由闸门决定；如果返回 skipped 或没有 token，就当这轮不配图，正文照常说，'
          + '不要自己写占位符，也不要因为被挡就去改关键词重试。一次最多一张，别刷屏。'
          + 'action="list" 看有哪些系列、各多少张、多少张还没打标；'
          + 'action="search" 按关键词/系列找图（返回 id、标签、描述）；'
          + 'action="send" 把选中的一张表情包发进当前 QQ 会话（id 与 query 二选一，一次一张；'
          + '用户明确要求时传 force=true，会被概率/去重闸门挡住时也能发）；'
          + 'send=false（推荐）时不直接发图，只登记行内占位符并返回 token（如 [/img/]），把 token 原样写进普通回复正文对应位置，与文字同一条消息（单气泡）发出；'
          + 'send=true（默认）是直接单独发图，仅当前协议不支持行内（见回复格式提示）、或用户明确要求单独发时用；'
          + 'action="rebuild" 重新扫描目录：按文件内容哈希比对，只重建有变动的图并给新图打标（仅拥有者）。'
          + '第一次用会自动建索引，不会重复吃模型的 token。',
        parameters: {
          action: { type: 'string', description: 'list | search | send | rebuild' },
          query: { type: 'string', description: 'search/send 用：关键词（标签/描述/文件名，空格分隔多个词）' },
          series: { type: 'string', description: 'search/send 用：限定某个系列（子目录名）' },
          limit: { type: 'number', description: 'search 用：最多返回几张（默认 8，上限 20）' },
          id: { type: 'string', description: 'send 用：表情包 id（就是索引里的相对路径，如 猫猫/无语.jpg）' },
          text: { type: 'string', description: 'send 用：可选，跟图一起发的一句文字（send=false 时不需要，文字直接写在回复正文里）' },
          force: { type: 'boolean', description: 'send 用：用户明确要求发表情包时传 true，跳过概率与去重闸门（每小时上限仍生效）' },
          send: { type: 'boolean', description: 'send 用：是否直接发图（默认 true）；推荐传 false：只登记行内占位符并返回 token（如 [/img/]），由你的普通回复正文嵌入，与文字同一条消息（单气泡）一起发' },
          tag: { type: 'boolean', description: 'rebuild 用：是否顺带自动打标（默认 true）' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args, exec) {
          const conf = cfg().sticker === undefined || cfg().sticker === null ? {} : cfg().sticker;
          if (conf.enabled !== true) {
            return { ok: false, error: '表情包功能未开启：到「插件 → 已安装 → QQ 机器人 → 能力 → 表情包」打开开关' };
          }
          const action = (args !== null && args !== undefined && typeof args.action === 'string') ? args.action : '';
          const entry = entryForAgent(exec !== null && exec !== undefined ? exec.agent : null);

          if (action === 'rebuild') {
            // 重建 = 扫盘 + 可能打标（花 token），只给拥有者；Web UI 会话要开 admin.allowConsole。
            if (entry === null || entry === undefined) {
              if (cfg().admin.allowConsole !== true) return { ok: false, error: '重建表情包索引只能在 QQ 拥有者会话里做（Web UI 要开 admin.allowConsole）' };
            } else {
              const who = currentSpeaker(entry);
              const callerId = (who !== null && who !== undefined && who.userId !== null && who.userId !== undefined) ? String(who.userId) : '';
              if (isOwnerId(cfg(), callerId) !== true) return { ok: false, error: '重建表情包索引只给拥有者用（其他人可以直接让 bot 发表情）' };
            }
            const result = sticker.startRebuild({ tag: args !== undefined && args !== null && args.tag === false ? false : true });
            return { ok: true, action: 'rebuild', started: result.started, job: result.job, dir: sticker.resolveDir() };
          }

          // list / search / send：先过一遍「首次使用或有变动就重建索引」的轻量流程
          //（只算哈希，打标丢后台；拿不到模型也不会卡住这次调用）。
          const fresh = await sticker.ensureFresh();
          if (fresh.ok !== true) return fresh;

          if (action === 'list' || action === 'status') {
            const st = await sticker.status();
            return Object.assign({ ok: true, action: 'list' }, st, {
              pendingNote: st.untagged > 0 && st.job !== null && st.job.running === true ? '正在后台自动打标' : '',
            });
          }

          if (action === 'search') {
            const items = sticker.search({
              q: typeof args.query === 'string' ? args.query : '',
              series: typeof args.series === 'string' ? args.series : '',
              limit: Number(args.limit),
            });
            const st = await sticker.status();
            return { ok: true, action: 'search', count: items.length, items, untagged: st.untagged, dir: st.dir };
          }

          if (action === 'send') {
            const id = typeof args.id === 'string' ? args.id.trim() : '';
            const query = typeof args.query === 'string' ? args.query.trim() : '';
            if (id === '' && query === '') return { ok: false, error: 'send 需要 id 或 query：先用 search 挑一张' };
            const picked = sticker.pick({ id, q: query, series: typeof args.series === 'string' ? args.series : '' });
            if (picked === null) {
              return { ok: false, error: '没有找到这张表情包（id 不存在，或关键词没有命中）。先用 action="search" 看看索引里有什么' };
            }
            const target = resolveStickerTarget(entry);
            if (target === null) return { ok: false, error: '不知道要发到哪个会话（qq_sticker 只能在 QQ 会话里用）' };
            const inlineOnly = args !== null && args !== undefined && args.send === false;
            // 闸门：概率（force 可跳过）+ 每群每小时上限 + 同图去重。
            // 行内组合（send=false）也走同一道闸门：发不发由闸门决定；被挡仅不配表情包，
            // 模型随后照常发的文字回复不受影响（拦截只拦图片，不拦文本）。
            // 「每轮对话都配上」会变成刷图，所以默认 chance=0.3；用户明确要求时传 force=true。
            const gate = (stickerGate !== undefined && stickerGate !== null && typeof stickerGate.decide === 'function')
              ? stickerGate.decide({ groupId: target.targetId, id: picked.item.file, force: args.force === true })
              : { allowed: true, reason: '' };
            // 被闸门挡掉不是「调用失败」：ok:true + sent:false，模型看到就知道这轮不配图、
            // 正文照常说即可。用 ok:false 会让它误判成出错，去改关键词重试（既费 token 又刷屏）。
            if (gate.allowed !== true) return { ok: true, action: 'send', sent: false, skipped: true, reason: gate.reason };
            // picked.path 是 resolveInsideDir 之后的 realpath；空串 = 不在图库目录内（软链或路径穿越）。
            if (String(picked.path === undefined || picked.path === null ? '' : picked.path) === '') {
              return { ok: false, error: '选中的表情包不在图库目录内（可能是指向目录外的软链）：' + String(picked.file) };
            }
            let dataUrl = '';
            try {
              const buf = readFileSync(picked.path);
              dataUrl = 'base64://' + buf.toString('base64');
            } catch (error) {
              return { ok: false, error: '读图失败：' + describeError(error) };
            }
            const caption = typeof args.text === 'string' ? args.text : '';
            if (inlineOnly === true) {
              if (replyMedia === null || replyMedia === undefined || typeof replyMedia.add !== 'function') {
                return { ok: false, error: '行内占位符不可用（未注入回复媒体登记表）' };
              }
              try {
                const added = replyMedia.add(target.messageType + '-' + target.targetId, {
                  kind: 'sticker', label: '表情包', data: { file: dataUrl }, sticker: true,
                });
                // 行内登记成功即计入闸门配额（模型会按返回的 token 把它写进本轮正文）。
                if (typeof stickerGate === 'object' && stickerGate !== null && typeof stickerGate.record === 'function') {
                  stickerGate.record({ groupId: target.targetId, id: picked.item.file });
                }
                return { ok: true, action: 'send', sent: false, inline: true, placeholder: added.token, style: 'inline',
                  message_type: target.messageType, target_id: target.targetId,
                  note: '把占位符原样写进你这条普通回复正文对应位置，会和文字合成同一条消息（单气泡）发出去；不要单独发图，也不要原样输出占位符；不需要就别写' };
              } catch (error) {
                return { ok: false, error: '登记行内占位符失败：' + describeError(error) };
              }
            }
            // 发送方式随机：图文合并一条 / 先图后字两条（与主动发言同一套观感）
            const style = caption !== '' ? pickStickerSendStyle() : 'together';
            let written;
            if (hasOutbound() === true) {
              const to = { kind: target.messageType === 'group' ? 'group' : 'private', id: target.targetId };
              const meta = { source: { kind: 'tool', toolName: 'qq_sticker' } };
              if (style === 'separate') {
                const imageRes = await deliverEnvelope({ to, content: [{ type: 'image', data: { file: dataUrl } }], meta });
                const textRes = imageRes.ok === true ? await deliverEnvelope({ to, text: caption, meta }) : null;
                written = imageRes.ok === true && textRes !== null && textRes.ok === true;
              } else {
                // together = 同一条消息的有序段数组 [text?, image]；qq-official 冻结适配器无法单帧交错时
                // 按原子降级策略（meta.atomic=false）改发有序多帧，仍保留文案与图。
                const content = [];
                if (caption !== '') content.push({ type: 'text', text: caption });
                content.push({ type: 'image', data: { file: dataUrl } });
                const delivered = await deliverEnvelope({ to, content, meta: { ...meta, atomic: false } });
                written = delivered.ok === true;
              }
            } else {
              const image = { type: 'image', data: { file: dataUrl } };
              const frames = buildStickerSendFrames(target, image, caption, style);
              if (style === 'separate') {
                const imageOk = adapter.sendFrame(frames[0]);
                written = imageOk === true
                  ? adapter.sendFrame(frames[1])
                  : false;
              } else {
                written = adapter.sendFrame(frames[0]);
              }
            }
            if (written === true && typeof stickerGate === 'object' && stickerGate !== null && typeof stickerGate.record === 'function') {
              stickerGate.record({ groupId: target.targetId, id: picked.item.file });
            }
            return {
              ok: written === true,
              action: 'send',
              style,
              sent: { id: picked.item.file, series: seriesOfRel(picked.item.file), tags: picked.item.tags, desc: picked.item.desc },
              message_type: target.messageType,
              target_id: target.targetId,
              error: written === true ? undefined : '适配器未连接，图没有发出去',
            };
          }

          return { ok: false, error: '未知 action ' + JSON.stringify(action) + '（可选 list / search / send / rebuild）' };
        },
  });
}
