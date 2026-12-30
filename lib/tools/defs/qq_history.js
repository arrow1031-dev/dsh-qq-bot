// 工具定义（从 lib/tools/index.js 的 registerTools 按工具拆出，只搬不改）。
import { currentConversationOf, resolveHistoryTarget, judgeHistoryAccess, buildHistoryRequest, normalizeHistory, resolveHistoryCount } from '../../valve/security/history-auth.js';
import { currentSpeaker, fmtTime, summarizeHistoryMessage } from '../runtime.js';
import { resolveAdapterClient } from '../../gateway/adapter-client.js';

export function createQqHistoryTool(env) {
  const { defineTool, cfg, ctx, TAG, entryForAgent, resolveAuthority, groupInScope, describeHistoryImages, downloadImage, askVision, describeError } = env;
  const adapter = resolveAdapterClient(env);
  const log = (typeof env.log === 'function') ? env.log : (line) => console.log(TAG + ' ' + line);
  return defineTool({
      name: 'qq_history',
      description: '读取 QQ 聊天记录（只读）：返回结构化消息列表（message_id / 时间 / 说话人 / 文本 / 图片 URL），默认当前会话。'
        + '上下文接不上时自己翻：出现「刚才」「上面那条」「之前那张图」这类指代、或有人问以前聊过什么，'
        + '就直接拉最近记录补齐（图片一并识别），不用等用户开口要求。'
        + '主动调用时按权限取：当前群或当前私聊可直接读；跨群需要「拥有者、高级管理员」，或「你本身就是该群管理员且该群在可管理范围」；'
        + '别人的私聊只有拥有者/高级管理员能读。分页用 before_seq（上一页最旧的 message_id），返回的 next_before 就是下一页游标。'
        + '识图：默认锚定「触发本条回复的那条消息」往前最多 scopeMessages 条、最多 imageLimit 张（最近优先）；'
        + '也可用 from_message_id / to_message_id 指定一段聊天记录区间（含端点，端点需在本次拉取到的历史里），拉取并识别该区间内的图片；'
        + 'image_limit 可指定本次少拉几张（受插件设置「单次拉取图片上限」硬上限约束，不传时：指定范围按硬上限、未指定范围按配置默认值）；'
        + '下载的原图临时写入本会话 qq-images 缓存目录，回合结算（含主动发言通知回合）后删除。'
        + '主动发言/通知回合会改锚到最新一条消息并强制带图（with_images 传 false 也不生效）。',
      parameters: {
        group_id: { type: 'string', description: '群号（默认当前群；跨群需相应权限）' },
        peer_id: { type: 'string', description: '私聊对象 QQ 号（默认当前私聊；别人的私聊仅拥有者/高级管理员，且需 before_seq）' },
        user_id: { type: 'string', description: '只拉某个用户的发言（仅群聊，可选）' },
        count: { type: 'number', description: '拉取消息条数（默认 20；上限由插件设置「单次最多拉取几条消息」控制，默认 50）' },
        before_seq: { type: 'number', description: '分页游标：上一页最旧消息的 message_id（留空 = 最新一页）' },
        with_images: { type: 'boolean', description: '是否识别图片（默认 true；主动发言/通知回合强制 true）' },
        from_message_id: { type: 'number', description: '识图范围起点消息 id（含）；与 to_message_id 成对使用，只拉取该聊天记录区间内的图片' },
        to_message_id: { type: 'number', description: '识图范围终点消息 id（含）；与 from_message_id 成对使用' },
        image_limit: { type: 'number', description: '可选：本次最多识别几张图；受插件设置的单次硬上限约束，可少拉不能超；不传时按范围/配置默认值' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        // 会话/锚点来自执行上下文（entryForAgent 从 SessionService 的 convos 反查），而不是闭包自由变量。
        const entry = entryForAgent(exec !== null && exec !== undefined ? exec.agent : null);
        if (entry === null || entry === undefined) return { ok: false, error: '无法确定当前 QQ 会话（qq_history 仅在 QQ 会话内可用）' };
        // 主动发言/通知回合没有新的入站 frame：锚到最新一条群消息（而非上一次触发机器人的旧 currentFrame），
        // 否则窗口往旧方向取，最新消息与其中的图片都看不到。
        const noticeAnchor = (entry.noticeAnchorFrame !== null && entry.noticeAnchorFrame !== undefined) ? entry.noticeAnchorFrame : null;
        const frame = noticeAnchor !== null ? noticeAnchor : (entry.currentFrame !== null && entry.currentFrame !== undefined ? entry.currentFrame : null);
        // 身份必须取本回合固化的发言人：entry.currentFrame 会被后到的消息覆盖，
        // 竞态下访客就能借主人身份读跨群历史（判定结果直接变成「拥有者」）。
        const who = currentSpeaker(entry) || frame;
        const requester = (who !== null && who !== undefined && who.userId !== null && who.userId !== undefined)
          ? String(who.userId)
          : (entry.userId !== null && entry.userId !== undefined ? String(entry.userId) : '');
        // 「当前会话」同样必须取本回合快照：perChatSession=false 时所有聊天共用一个 entry，
        // entry.currentFrame 会被后到的消息覆盖 —— 晚到的 A 群消息就能把 B 群访客的回合认成
        // 「正在 A 群」，从而跳过下面那道跨会话鉴权，直接读到 A 群历史。
        const snapGroupId = (who !== null && who !== undefined && who.groupId !== null && who.groupId !== undefined) ? String(who.groupId) : '';
        const snapUserId = (who !== null && who !== undefined && who.userId !== null && who.userId !== undefined) ? String(who.userId) : '';
        const current = snapGroupId !== ''
          ? { kind: 'group', id: snapGroupId }
          : (snapUserId !== '' ? { kind: 'private', id: snapUserId } : currentConversationOf(entry, frame));
        if (current === null) return { ok: false, error: '无法确定当前会话类型（群聊/私聊）' };
        const argGroup = (args !== null && args !== undefined && typeof args.group_id === 'string') ? args.group_id : '';
        const argPeer = (args !== null && args !== undefined && typeof args.peer_id === 'string') ? args.peer_id : '';
        const targetResult = resolveHistoryTarget({ argGroup, argPeer, current });
        if (targetResult.error !== undefined) return { ok: false, error: targetResult.error };
        const target = targetResult.target;
        // 鉴权：当前会话直接读；跨会话要拥有者/高级管理员，或「目标群管理员 + 目标群在可管理范围」。
        let access = { allowed: true, scope: 'current', reason: '当前会话' };
        if (!(target.kind === current.kind && target.id === current.id)) {
          const authority = await resolveAuthority(requester, current.kind === 'group' ? current.id : null);
          let targetAuthority = null;
          let withinScope = true;
          if (target.kind === 'group') {
            withinScope = groupInScope(target.id);
            targetAuthority = await resolveAuthority(requester, target.id);
          }
          access = judgeHistoryAccess({ target, current, authority, targetAuthority, withinScope });
          if (access.allowed !== true) {
            return { ok: false, error: '没有权限读取该范围的历史消息', reason: access.reason, requester, target };
          }
        }
        const filterUid = (args !== null && args !== undefined && typeof args.user_id === 'string') ? args.user_id.trim() : '';
        const histCfg = (cfg().history !== null && cfg().history !== undefined) ? cfg().history : {};
        const maxCountRaw = Math.floor(Number(histCfg.maxCount));
        const maxCount = Number.isFinite(maxCountRaw) ? Math.max(1, Math.min(200, maxCountRaw)) : 50;
        const count = resolveHistoryCount(args !== null && args !== undefined ? args.count : undefined, maxCount);
        const imageLimitRaw = Math.floor(Number(histCfg.imageLimit));
        const imageLimit = Number.isFinite(imageLimitRaw) ? Math.max(1, Math.min(20, imageLimitRaw)) : 3;
        const maxImagesPerCallRaw = Math.floor(Number(histCfg.maxImagesPerCall));
        const maxImagesPerCall = Number.isFinite(maxImagesPerCallRaw) ? Math.max(1, Math.min(50, maxImagesPerCallRaw)) : 20;
        // 通知回合强制带图：模型常为省 token 传 with_images:false，会看不到图片而纯猜。
        const withImages = noticeAnchor !== null ? true : !(args !== null && args !== undefined && args.with_images === false);
        const scopeMessages = Math.max(1, Math.floor(Number.isFinite(histCfg.scopeMessages) ? histCfg.scopeMessages : 5));
        // 识图范围：可选用 from_message_id / to_message_id 指定聊天记录区间（含端点）。
        const argFrom = (args !== null && args !== undefined) ? args.from_message_id : undefined;
        const argTo = (args !== null && args !== undefined) ? args.to_message_id : undefined;
        const hasFrom = argFrom !== undefined && argFrom !== null && argFrom !== '';
        const hasTo = argTo !== undefined && argTo !== null && argTo !== '';
        if (hasFrom !== hasTo) return { ok: false, error: 'from_message_id 与 to_message_id 需要成对提供', target };
        let range = null;
        if (hasFrom === true) {
          const fromId = Math.floor(Number(argFrom));
          const toId = Math.floor(Number(argTo));
          if (!Number.isFinite(fromId) || !Number.isFinite(toId)) return { ok: false, error: 'from_message_id / to_message_id 必须是消息 id 数字', target };
          range = { from: Math.min(fromId, toId), to: Math.max(fromId, toId) };
        }
        // 图片张数：模型可传 image_limit 少拉，但不能超过插件设置的 maxImagesPerCall 硬上限；
        // 不传时：指定范围默认按硬上限拉取范围内图片，未指定范围默认按 imageLimit 锚点窗口值。
        const argImageLimit = (args !== null && args !== undefined) ? args.image_limit : undefined;
        let requestedImageLimit = NaN;
        if (argImageLimit !== undefined && argImageLimit !== null && argImageLimit !== '') {
          const n = Math.floor(Number(argImageLimit));
          if (!Number.isFinite(n)) return { ok: false, error: 'image_limit 必须是正整数', target };
          requestedImageLimit = Math.max(1, Math.min(maxImagesPerCall, n));
        }
        const effectiveImageLimit = Number.isFinite(requestedImageLimit)
          ? requestedImageLimit
          : (range !== null ? maxImagesPerCall : Math.min(imageLimit, maxImagesPerCall));
        let beforeSeq = NaN;
        if (args !== null && args !== undefined && args.before_seq !== undefined && args.before_seq !== null && args.before_seq !== '') {
          const seq = Math.floor(Number(args.before_seq));
          if (Number.isFinite(seq)) beforeSeq = seq;
        }
        const frameMessageId = (frame !== null && frame.message_id !== null && frame.message_id !== undefined) ? Math.floor(Number(frame.message_id)) : NaN;
        if (target.kind === 'private' && (current.kind !== 'private' || String(target.id) !== String(current.id)) && !Number.isFinite(beforeSeq)) {
          return { ok: false, error: '读取其他私聊历史需要 before_seq（该会话里的一条消息 id）', target, requester };
        }
        const request = buildHistoryRequest({ target, count, maxCount, beforeSeq, anchorId: frameMessageId });
        if (request.error !== undefined) return { ok: false, error: request.error, target };
        // 1) 拉历史（统一归一化成新→旧）
        let rawMessages = [];
        const failPrefix = target.kind === 'group' ? '拉取群历史失败：' : '拉取私聊历史失败：';
        try {
          const result = await adapter.getMessageHistory(request.kind === 'private' ? 'private' : 'group', request.params, 8000);
          if (result.ok === true && result.data !== null && result.data !== undefined && Array.isArray(result.data.messages)) {
            rawMessages = normalizeHistory(result.data.messages, request.paged === true);
          } else if (result.ok !== true) {
            // 动作失败必须如实报出来：以前这里什么都不做，最后变成「ok:true, count:0」，
            // 看起来像「这个群没有历史」，把超时 / 适配器错误全吞掉了。
            return { ok: false, target, error: failPrefix + String(result.error === undefined || result.error === null || result.error === '' ? '适配器未返回结果' : result.error) };
          } else if (result.data === null || result.data === undefined || !Array.isArray(result.data.messages)) {
            return { ok: false, target, error: failPrefix + '适配器返回的格式不对（没有 messages 数组）' };
          }
        } catch (error) {
          return { ok: false, target, error: failPrefix + describeError(error) };
        }
        const rangeScopeOf = (matched) => (range === null ? null : { from_message_id: range.from, to_message_id: range.to, matched });
        if (rawMessages.length === 0) {
          return {
            ok: true, target, access, count: 0, messages: [],
            scope: { scopeMessages, imageLimit, maxCount, maxImagesPerCall, effectiveImageLimit, range: rangeScopeOf(0) },
          };
        }
        // 2.5) 识图范围：指定 from/to_message_id 时按消息 id 区间选图（含端点），否则用锚点窗口。
        let rangeMatched = null;
        if (range !== null) {
          const matched = new Set();
          for (let i = 0; i < rawMessages.length; i += 1) {
            const m = rawMessages[i];
            if (m === null || typeof m !== 'object') continue;
            const mid = Number(m.message_id);
            if (Number.isFinite(mid) && mid >= range.from && mid <= range.to) matched.add(i);
          }
          if (matched.size === 0) {
            return { ok: false, target, error: '指定的消息范围 [' + range.from + ', ' + range.to + '] 不在本次拉取的历史里（可增大 count 或先用 before_seq 翻页到包含该范围）' };
          }
          rangeMatched = matched;
        }
        // 2) 锚点：普通回合 = 触发本条回复的那条消息（entry.currentFrame）；通知回合 = noticeAnchorFrame（最新消息）
        const anchorFrame = frame;
        const anchorId = anchorFrame && anchorFrame.message_id !== null && anchorFrame.message_id !== undefined ? Number(anchorFrame.message_id) : null;
        const anchorTime = anchorFrame && typeof anchorFrame.time === 'number' ? anchorFrame.time : null;
        let anchorIndex = 0;
        if (anchorId !== null) {
          const found = rawMessages.findIndex((m) => m !== null && typeof m === 'object' && Number(m.message_id) === anchorId);
          if (found >= 0) anchorIndex = found;
        }
        if (anchorId === null || !rawMessages.some((m) => m !== null && typeof m === 'object' && Number(m.message_id) === anchorId)) {
          // 触发消息不在历史里（如超窗/被清）：退化为按时间找最接近的一条。
          if (anchorTime !== null) {
            let best = -1, bestDiff = Infinity;
            for (let i = 0; i < rawMessages.length; i += 1) {
              const m = rawMessages[i];
              if (m === null || typeof m !== 'object') continue;
              const t = typeof m.time === 'number' ? m.time : null;
              if (t === null) continue;
              const diff = Math.abs(t - anchorTime);
              if (diff < bestDiff) { bestDiff = diff; best = i; }
            }
            if (best >= 0) anchorIndex = best;
          }
        }
        const anchorMsg = rawMessages[anchorIndex];
        // 3) 窗口：指定范围时 = 消息 id 区间；否则 [anchorIndex, anchorIndex + scopeMessages - 1]（新→旧，往旧方向）
        const windowStart = anchorIndex;
        const windowEnd = Math.min(rawMessages.length - 1, anchorIndex + scopeMessages - 1);
        const inWindowAt = (i) => (rangeMatched !== null ? rangeMatched.has(i) : (i >= windowStart && i <= windowEnd));
        // 4) 组装 messages + 收集窗口内图片（最近的优先；对象引用共享，识别后 description 自动回填）
        const messages = [];
        const windowImages = [];
        for (let i = 0; i < rawMessages.length; i += 1) {
          const m = rawMessages[i];
          if (m === null || typeof m !== 'object') continue;
          const senderId = (m.user_id !== undefined && m.user_id !== null) ? String(m.user_id)
            : (m.sender !== null && m.sender !== undefined && m.sender.user_id !== null && m.sender.user_id !== undefined ? String(m.sender.user_id) : '');
          if (filterUid !== '' && senderId !== filterUid) continue;
          const inWindow = inWindowAt(i);
          const images = [];
          if (withImages && inWindow && Array.isArray(m.message)) {
            for (const seg of m.message) {
              if (seg === null || typeof seg !== 'object') continue;
              if (String(seg.type ?? '').toLowerCase() !== 'image') continue;
              const url = (seg.data && typeof seg.data.url === 'string') ? seg.data.url : '';
              if (url === '' || !/^https?:\/\//.test(url)) continue;
              const img = { url };
              images.push(img);
              if (windowImages.length < effectiveImageLimit) windowImages.push(img);
            }
          }
          const msgIdNum = (m.message_id !== undefined && m.message_id !== null && Number.isFinite(Number(m.message_id))) ? Number(m.message_id) : null;
          messages.push({
            message_id: msgIdNum,
            time: fmtTime(m.time),
            user_id: senderId,
            nickname: (m.sender !== null && m.sender !== undefined && typeof m.sender === 'object' && typeof m.sender.nickname === 'string') ? m.sender.nickname : '',
            text: summarizeHistoryMessage(m),
            images,
          });
        }
        // 5) 窗口内图片识别（最近的优先，最多 imageLimit 张；失败只给 URL 不阻塞）
        const vision = (cfg().vision !== null && cfg().vision !== undefined) ? cfg().vision : {};
        if (vision.enabled === true && windowImages.length > 0) {
          // P1-4 VisionService：模型路由（显式优先 → 会话当前模型）与识图能力检查统一在
          // gateway/vision.js（resolveVisionRoute / askVision）；qq_history 与 describeImages 同源。
          if (typeof describeHistoryImages === 'function') {
            const described = await describeHistoryImages(entry, windowImages.map((img) => img.url));
            for (let k = 0; k < windowImages.length; k += 1) {
              const item = described[k];
              windowImages[k].description = (item !== undefined && typeof item.description === 'string') ? item.description : '（图片识别失败）';
              if (item !== undefined && typeof item.path === 'string' && item.path !== '') windowImages[k].path = item.path;
            }
          } else {
            // 单测桩没有注入 VisionService 时退回旧路径（仍走注入的 downloadImage/askVision）。
            const provider = (typeof vision.provider === 'string' && vision.provider !== '') ? vision.provider
              : (entry && entry.agent && entry.agent.model && typeof entry.agent.model.current === 'function' && entry.agent.model.current() && typeof entry.agent.model.current().provider === 'string'
                ? entry.agent.model.current().provider
                : (entry && entry.agent && entry.agent.options && typeof entry.agent.options.provider === 'string' ? entry.agent.options.provider : ''));
            const model = (typeof vision.model === 'string' && vision.model !== '') ? vision.model
              : (entry && entry.agent && entry.agent.model && typeof entry.agent.model.current === 'function' && entry.agent.model.current() && typeof entry.agent.model.current().model === 'string'
                ? entry.agent.model.current().model
                : (entry && entry.agent && entry.agent.options && typeof entry.agent.options.model === 'string' ? entry.agent.options.model : ''));
            const attachments = ctx.attachments;
            const timeoutMs = vision.downloadTimeoutMs ?? 10000;
            if (provider !== '' && model !== '' && attachments !== undefined && attachments !== null && typeof attachments.saveImage === 'function') {
              for (let k = 0; k < windowImages.length; k += 1) {
                const img = windowImages[k];
                try {
                  const downloaded = await downloadImage(img.url, timeoutMs);
                  if (downloaded === null) { img.description = '（图片下载失败）'; continue; }
                  const ref = await attachments.saveImage({ data: downloaded.data, mediaType: downloaded.mediaType });
                  const text = await askVision(provider, model, ref, { index: k + 1, isOwn: false, where: '聊天记录里' });
                  img.description = text !== '' ? text
                    : ('（图片识别无返回：多半是当前视觉模型 ' + provider + '/' + model
                      + ' 不支持图片输入，或模型没有输出文字。到「插件 → 已安装 → QQ 机器人 → 能力 → 识图与绘图」换一个支持图片的模型试试）');
                } catch (error) {
                  log('qq_history 图片识别失败（给 URL 不阻塞）：' + describeError(error));
                  img.description = '（图片识别失败）';
                }
              }
            } else if (provider === '' || model === '') {
              for (const img of windowImages) img.description = '（图片视觉未配置 provider/model，仅给 URL）';
            } else {
              for (const img of windowImages) img.description = '（图片视觉附件服务不可用，仅给 URL）';
            }
          }
        }
        const oldest = rawMessages.length > 0 ? rawMessages[rawMessages.length - 1] : null;
        return {
          ok: true,
          target,
          access,
          count: messages.length,
          next_before: oldest !== null && oldest !== undefined && oldest.message_id !== undefined && oldest.message_id !== null ? oldest.message_id : null,
          anchor: { message_id: anchorMsg && typeof anchorMsg.message_id !== 'undefined' ? anchorMsg.message_id : null, time: anchorMsg ? fmtTime(anchorMsg.time) : '' },
          scope: {
            scopeMessages,
            imageLimit,
            maxCount,
            maxImagesPerCall,
            effectiveImageLimit,
            range: rangeScopeOf(rangeMatched === null ? 0 : rangeMatched.size),
          },
          messages,
        };
      },
  });
}
