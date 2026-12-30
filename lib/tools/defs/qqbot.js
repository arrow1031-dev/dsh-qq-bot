// 工具定义（从 lib/tools/index.js 的 registerTools 按工具拆出，只搬不改）。
import { readFileSync } from 'node:fs';
import { isOwnerId } from '../../api/authority.js';
import { currentSpeaker, resolveSendImagePath } from '../runtime.js';
import { resolveAdapterClient } from '../../gateway/adapter-client.js';
import { collectObservability } from '../../gateway/observability.js';
import { storage as defaultStorage } from '../../shared/storage.js';

export function createQqbotTool(env) {
  const { defineTool, cfg, state, entryForAgent, listConversations, interruptConversations, currentAdapterPath, storage: envStorage, runProactiveTickFor, hasOutbound, deliverEnvelope, describeError, outbox, getNoticeService, sessionApi } = env;
  const adapter = resolveAdapterClient(env);
  const storage = (envStorage !== null && envStorage !== undefined && typeof envStorage.rootSync === 'function') ? envStorage : defaultStorage;
  const rootOf = () => storage.rootSync();
  return defineTool({
      name: 'qqbot',
      // 隐式引导（与 qq_sticker 同一套）：工具描述每轮请求都会下发，把「什么时候该主动用」
      // 写在这里等于零额外上下文地教会模型自己想起来，不用往会话提示词里塞东西。
      description: '查看或操作本地 QQ Bot 桥接（协议由插件设置里的 protocol 决定：OneBot 11/12、Satori、Milky、QQ 官方）。'
        + '有人问「bot 连上了吗」「现在有几个会话」「那条怎么没回」时，先 action="status" 查一眼再答，别凭猜。'
        + 'action="status" 查看连接状态与所有 QQ 会话；action="send" 主动发一条 QQ 消息（可选带一张本地图片）；'
        + 'action="interrupt" 中断某个（或全部）会话正在跑的回合；'
        + 'action="proactive" 立刻对某个群触发一次主动发言判定（调试用，必须给 target_id = 群号）。'
        + 'send / interrupt 只给拥有者（非 QQ 会话要开 admin.allowConsole）。',
      parameters: {
        action: { type: 'string', description: 'status | send | interrupt | proactive' },
        message_type: { type: 'string', description: 'send 用：group 或 private' },
        target_id: { type: 'string', description: 'send 用：QQ 群号或用户号；proactive 用：要触发的群号（必填）' },
        text: { type: 'string', description: 'send 用：消息正文（带 image 时可留空）' },
        image: { type: 'string', description: 'send 用：可选，本地图片绝对路径（只允许 QQ_msg/qq-images 目录内）' },
        conversation: { type: 'string', description: 'interrupt 用：会话键（group-123 / private-456）或 all' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        const action = (args !== null && args !== undefined && typeof args.action === 'string') ? args.action : '';
        // 这个工具能往任意 QQ 发消息、也能掐断任意会话的回合：只给拥有者。
        // 以前它同时被放进了访客白名单，等于群成员一句提示注入就能让 bot 变成任意发言机。
        const callerEntry = entryForAgent(exec !== null && exec !== undefined ? exec.agent : null);
        // proactive 也会真的往群里发消息，和外发动作同等对待（只给拥有者）。
        const outwardAction = action === 'send' || action === 'interrupt' || action === 'proactive';
        if (callerEntry === null || callerEntry === undefined) {
          // 非 QQ 会话（Web UI / 任务板 / 子代理）以前整段跳过拥有者判断，等于谁都能用它
          // 往任意群发消息、掐断任意会话的回合。status 是只读的照旧给看，外发动作与 qqgroup
          // 用同一条判据：默认不许，开了 admin.allowConsole 才许。
          if (outwardAction === true && cfg().admin.allowConsole !== true) {
            return { ok: false, error: 'qqbot 的 send / interrupt 只能在 QQ 会话里用（Web UI 会话要开 admin.allowConsole）' };
          }
        } else {
          const who = currentSpeaker(callerEntry);
          const callerId = (who !== null && who !== undefined && who.userId !== null && who.userId !== undefined) ? String(who.userId) : '';
          if (isOwnerId(cfg(), callerId) !== true) return { ok: false, error: 'qqbot 只给拥有者用（非拥有者请直接说话，或用 qq_history 看记录）' };
        }

        if (action === 'status') {
          const conversations = listConversations();
          // 可观测快照（R5）：outbox 回执/在途、通知计数与在途、队列计数。只输出计数与短标识，
          // 不含消息正文 / 通知 dedupeKey / token；既有字段形状保持不变（只新增三个顶层键）。
          const observability = collectObservability({
            outbox,
            noticeService: typeof getNoticeService === 'function' ? getNoticeService() : null,
            sessionApi,
          });
          return {
            ok: true,
            connected: state.connected,
            reason: state.statusReason,
            mode: cfg().mode,
            onebot: { wsUrl: cfg().onebot.wsUrl, listen: cfg().onebot.listen, httpUrl: cfg().onebot.httpUrl },
            adapter: { path: currentAdapterPath(), pid: state.adapterPid, listenPort: state.listenPort, restarts: state.restarts },
            runtime: {
              dsh: state.dsh && state.dsh.version ? state.dsh.version : null,
              supportingRange: state.dsh ? state.dsh.floor + ' <= v < ' + state.dsh.ceiling : null,
              compatible: state.dsh ? state.dsh.supported : null,
              note: state.dsh && state.dsh.reason ? state.dsh.reason : null,
            },
            workspace: rootOf(),
            policy: {
              groups: { enabled: cfg().group.enabled, requireAt: cfg().group.requireAt, allow: cfg().group.allow },
              private: { enabled: cfg().private.enabled, allow: cfg().private.allow },
              perChatSession: cfg().perChatSession,
            },
            stats: {
              inbound: state.stats.inbound, accepted: state.stats.accepted, skipped: state.stats.skipped,
              replies: state.stats.replies, chunksSent: state.stats.chunks, errors: state.stats.errors, guestBlocked: state.stats.guestBlocked,
              // 这四项以前只增不读：排障最想看的「群管理执行了几次」「被流程授权拦了几次」恰好看不到。
              admin: state.stats.admin, actions: state.stats.actions, notices: state.stats.notices, flowBlocked: state.stats.flowBlocked,
            },
            conversations,
            outbox: observability.outbox,
            notices: observability.notices,
            queue: observability.queue,
          };
        }

        if (action === 'proactive') {
          // 调试钩子：手动对指定群触发一次主动发言判定，走同一套 proactiveConsiderGroup。
          if (typeof runProactiveTickFor !== 'function') return { ok: false, error: '主动发言模块未提供调试入口' };
          const gid = String(args.target_id === undefined || args.target_id === null ? '' : args.target_id).trim();
          if (gid === '') return { ok: false, error: 'proactive 需要 target_id（群号）' };
          const result = await runProactiveTickFor(gid);
          return Object.assign({ action: 'proactive' }, result);
        }
        if (action === 'send') {
          const messageType = args.message_type === 'group' ? 'group' : 'private';
          const targetId = (args.target_id === null || args.target_id === undefined) ? '' : String(args.target_id);
          const text = typeof args.text === 'string' ? args.text : '';
          const imageArg = (typeof args.image === 'string' && args.image.trim() !== '') ? args.image.trim() : '';
          if (targetId === '') return { ok: false, error: 'send 需要 target_id' };
          if (text === '' && imageArg === '') return { ok: false, error: 'send 需要 text 或 image' };
          if (imageArg !== '') {
            // 本地图片：只允许 QQ_msg/qq-images 目录内。**比 qq_imgsearch 松**：那边还会 realpath
            // 解符号链接、并限定当前会话子目录；这里只做前缀比较（见下方 realpath 补强）。
            // 读盘转 base64 交给适配器；适配器本来就支持 message 段数组（qq_draw 同样走这条路）。
            let imgRootDir = '';
            try { imgRootDir = storage.subdir('qq-images'); } catch (error) { imgRootDir = ''; }
            // 判定与读取用同一个路径：resolveSendImagePath 返回的是 realpath 之后的结果，
            // 校验的和读到的必然是同一个文件（不会出现「校验时还没换链接」的窗口）。
            const imgPath = resolveSendImagePath(imageArg, imgRootDir);
            if (imgPath === '') {
              return { ok: false, error: 'image 只允许 QQ_msg/qq-images 目录下的图片（拒绝：' + imageArg + '）' };
            }
            let dataUrl = '';
            try {
              // 适配器只认 base64:// 前缀，不带 mime：读出来的字节直接拼上即可。
              const buf = readFileSync(imgPath);
              dataUrl = 'base64://' + buf.toString('base64');
            } catch (error) {
              return { ok: false, error: '读图失败：' + describeError(error) };
            }
            if (hasOutbound() === true) {
              // 走统一出站：content 块数组按序编译成同一 send 帧 message 段数组（文本+图片保序）。
              const content = [];
              if (text !== '') content.push({ type: 'text', text });
              content.push({ type: 'image', data: { file: dataUrl } });
              const delivered = await deliverEnvelope({
                to: { kind: messageType === 'group' ? 'group' : 'private', id: targetId },
                content,
                meta: { source: { kind: 'tool', toolName: 'qqbot' } },
              });
              return {
                ok: delivered.ok === true, message_type: messageType, target_id: targetId, image: imgPath, connected: state.connected,
              };
            }
            const segments = [];
            if (text !== '') segments.push({ type: 'text', data: { text } });
            segments.push({ type: 'image', data: { file: dataUrl } });
            const written = await adapter.sendFrameAsync({ type: 'send', message_type: messageType, target_id: targetId, text, message: segments }, 15000);
            return {
              ok: written, message_type: messageType, target_id: targetId, image: imgPath, connected: state.connected,
            };
          }
          if (hasOutbound() === true) {
            const delivered = await deliverEnvelope({
              to: { kind: messageType === 'group' ? 'group' : 'private', id: targetId },
              text,
              meta: { source: { kind: 'tool', toolName: 'qqbot' } },
            });
            return {
              ok: delivered.ok === true, message_type: messageType, target_id: targetId, connected: state.connected,
            };
          }
          return {
            ok: adapter.sendFrame({ type: 'send', message_type: messageType, target_id: targetId, text }),
            message_type: messageType, target_id: targetId, connected: state.connected,
          };
        }

        if (action === 'interrupt') {
          const wanted = (typeof args.conversation === 'string' && args.conversation !== '') ? args.conversation : 'all';
          const interrupted = interruptConversations(wanted);
          return { ok: true, interrupted };
        }

        return { ok: false, error: '未知 action ' + JSON.stringify(action) };
      },
  });
}
