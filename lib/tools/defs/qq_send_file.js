// 工具定义（从 lib/tools/index.js 的 registerTools 按工具拆出，只搬不改）。
import { scanText } from '../../shared/secret-scan.js';
import { checkFilePath, contentScanPlan, resolveSendFileTarget, sanitizeCardText } from '../send-file.js';
import { firstOwnerId, isOwnerId } from '../../api/authority.js';
import { currentSpeaker } from '../runtime.js';
import { supportsSendFileTool } from '../../shared/protocol-capabilities.js';
import { resolveAdapterClient } from '../../gateway/adapter-client.js';
import { storage as defaultStorage } from '../../shared/storage.js';

export function createQqSendFileTool(env) {
  const { defineTool, cfg, ctx, entryForAgent, outbound, hasOutbound, deliverEnvelope, describeError, storage: envStorage, sessionRootOf } = env;
  const adapter = resolveAdapterClient(env);
  const storage = (envStorage !== null && envStorage !== undefined && typeof envStorage.subdir === 'function') ? envStorage : defaultStorage;
  return defineTool({
      name: 'qq_send_file',
      description: '把一个已经存在的文件直接发到 QQ（图片 / 视频 / 语音 / 任意文件，单文件上限默认 20MB）。'
        + '用户说「把方案 md / 报告 / 导出的表格 / 截图 / 压缩包 发我」，或内容太长不适合塞进聊天正文时用它；'
        + '发完在聊天里只留一句说明，别把文件内容再粘一遍。默认私发给拥有者本人（群里要的也不会发进群）。',
      parameters: {
        file_path: { type: 'string', description: '要发送的文件路径（绝对路径，或相对工作目录的路径）' },
        target: { type: 'string', description: '可选：发送目标 "c2c:<QQ号或openid>" 或 "group:<群号或openid>"；省略 = 私发拥有者' },
        name: { type: 'string', description: '可选：在 QQ 里显示的文件名（默认取原文件名）' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        // 硬绑协议：附件上传这条路只有 qq-official 适配器实现了（file_type 1/2/3/4 + upload_*）。
        // 其它协议有各自的发文件写法，交给上游按协议实现，这里不插手，免得半通不通。
        if (supportsSendFileTool(cfg()) !== true) {
          return { ok: false, error: 'qq_send_file 只支持 QQ 官方协议（当前协议：' + String(cfg().protocol ?? '未设置') + '）' };
        }
        const conf = (cfg().sendFile === undefined || cfg().sendFile === null) ? {} : cfg().sendFile;
        if (conf.enabled === false) return { ok: false, error: 'qq_send_file 已关闭：设置页 → 能力 → 文件发送（仅官方协议显示）' };
        const agent = (exec !== null && exec !== undefined) ? exec.agent : null;
        const entry = entryForAgent(agent);
        // 权限判据与 qqbot 的 send 一致：QQ 会话里必须是拥有者；非 QQ 会话要显式开 admin.allowConsole。
        let callerId = '';
        if (entry === null || entry === undefined) {
          if (cfg().admin.allowConsole !== true) return { ok: false, error: 'qq_send_file 只能在 QQ 会话里用（Web UI 会话要开 admin.allowConsole）' };
        } else {
          const who = currentSpeaker(entry);
          callerId = (who !== null && who !== undefined && who.userId !== null && who.userId !== undefined) ? String(who.userId) : '';
          if (isOwnerId(cfg(), callerId) !== true) return { ok: false, error: 'qq_send_file 只给拥有者用（非拥有者请直接说话）' };
        }
        // 目标：显式 target 优先；没传时**群里要的也只私发拥有者**，群里不落文件。
        let target = null;
        const targetArg = (typeof args.target === 'string') ? args.target.trim() : '';
        if (targetArg !== '') {
          const idx = targetArg.indexOf(':');
          const scope = idx > 0 ? targetArg.slice(0, idx).trim() : '';
          const tid = idx > 0 ? targetArg.slice(idx + 1).trim() : '';
          if ((scope !== 'c2c' && scope !== 'group') || tid === '') {
            return { ok: false, error: 'target 格式错误，需要 "c2c:<id>" 或 "group:<id>"，收到：' + targetArg };
          }
          target = { messageType: scope === 'group' ? 'group' : 'private', targetId: tid, fromGroup: false };
        } else {
          target = resolveSendFileTarget(entry, callerId);
        }
        if (target === null || target === undefined) {
          return { ok: false, error: '无法确定发送目标：请显式传 target（c2c:<id> 或 group:<id>）' };
        }
        // 路径：先转绝对路径，再过「会话工作区」白名单，最后 stat
        const pathMod = await import('node:path');
        const fsMod = await import('node:fs');
        const rawPath = (typeof args.file_path === 'string') ? args.file_path.trim() : '';
        if (rawPath === '') return { ok: false, error: 'qq_send_file 需要 file_path' };
        const absPath = pathMod.resolve(rawPath);
        const sessionRoot = sessionRootOf(agent, entry);
        const blocked = checkFilePath(absPath, conf, sessionRoot);
        const stat = await fsMod.promises.stat(absPath).catch(() => null);
        if (stat === null || stat.isFile() !== true) return { ok: false, error: '文件不存在或不是普通文件：' + absPath };
        const maxBytes = Number(conf.maxBytes === undefined ? 20971520 : conf.maxBytes);
        if (stat.size > maxBytes) {
          return { ok: false, error: '文件 ' + stat.size + ' 字节，超过上限 ' + maxBytes + ' 字节（官方 /files 直传上限 20MB）' };
        }
        const fileName = (typeof args.name === 'string' && args.name.trim() !== '') ? args.name.trim() : pathMod.basename(absPath);
        // 内容闸：路径管不住「文件里是什么」。实测绕过链：bash 读配置（读不审批）→ 抄成新文件
        // 放进会话工作区 → 路径合法直接放行。所以只要内容像凭证/私钥/卡密，就算在工作区里、
        // 就算只发私聊，也必须审批；媒体按魔数放行，大文件（非媒体）不扫内容但强制审批。
        let secretHits = [];
        const head = await (async () => {
          const fh = await fsMod.promises.open(absPath, 'r').catch(() => null);
          if (fh === null) return Buffer.alloc(0);
          try {
            const buf = Buffer.alloc(16);
            const read = await fh.read(buf, 0, 16, 0);
            return buf.subarray(0, read.bytesRead);
          } finally {
            await fh.close().catch(() => {});
          }
        })();
        const scanPlan = contentScanPlan(stat.size, head, conf);
        if (scanPlan.scan === true) {
          const text = await fsMod.promises.readFile(absPath, 'utf8').catch(() => '');
          if (text !== '') secretHits = scanText(text).hits;
        }
        const why = [];
        if (blocked !== '') why.push('在会话工作区之外');
        if (secretHits.length > 0) why.push('含敏感内容（' + secretHits.join('、') + '）');
        if (scanPlan.reason !== '') why.push(scanPlan.reason);
        const needApproval = (blocked !== '') || (secretHits.length > 0) || (scanPlan.requireApproval === true);
        if (needApproval === true) {
          const cardName = sanitizeCardText(fileName) || '（未命名）';
          const targetZh = target.messageType === 'group'
            ? ('群 ' + sanitizeCardText(target.targetId))
            : ('私聊 ' + sanitizeCardText(target.targetId));
          const originZh = (target.fromGroup === true || (entry !== null && entry !== undefined && String(entry.key || '').indexOf('group') >= 0))
            ? '群聊里要的 → 私发给主人' : '私聊里要的';
          // 白名单外且明确关掉审批请求 → 直接拒绝（设置页文案就是「关闭：一律拒绝」）
          if (blocked !== '' && conf.askOutsideWhitelist === false) {
            return { ok: false, error: blocked };
          }
          const approval = (typeof ctx.get === 'function') ? ctx.get('approval') : undefined;
          if (approval === undefined || approval === null || typeof approval.request !== 'function' || agent === null || agent === undefined) {
            return { ok: false, error: '这次发送需要审批，但审批服务不可用：' + why.join('；') + '（' + absPath + '）' };
          }
          let sha8 = '未知';
          try {
            const { createHash } = await import('node:crypto');
            const buf = await fsMod.promises.readFile(absPath);
            sha8 = createHash('sha256').update(buf).digest('hex').slice(0, 8);
          } catch { sha8 = '未知'; }
          // 两段式：第一行给卡片当斜体正文，第二行给卡片当粗体「原因」（qq-approval 按 \n 拆）
          const reason = '📝 发文件到 QQ：' + cardName + '（' + stat.size + ' 字节，sha256:' + sha8 + '）→ ' + targetZh
            + '\n原因：' + why.concat([originZh]).join('；');
          let outcome = 'unavailable';
          try {
            outcome = await approval.request({
              agent,
              toolName: 'qq_send_file',
              callId: exec.callId,
              reason,
              displayReason: { en: 'Send this file to QQ?', zh: '要把「' + cardName + '」发到 ' + targetZh + '，是否允许这一次？' },
              signal: exec.signal,
            });
          } catch (error) {
            return { ok: false, error: '申请审批失败：' + describeError(error) + '（' + absPath + '）' };
          }
          if (outcome !== 'allowed-once') {
            // 拒绝后的兜底：原文不发；内容闸命中时把打码副本私发主人（设置可关）。
            const ownersQq = firstOwnerId(cfg());
            const canMask = (conf.maskedFallbackOnReject !== false) && secretHits.length > 0 && ownersQq !== '' && scanPlan.scan === true;
            if (canMask !== true) {
              return { ok: false, error: '主人没有放行这次发送（' + String(outcome) + '）：' + absPath + '。不要改成把内容抄进聊天正文，也不要换个路径再试。' };
            }
            const text = await fsMod.promises.readFile(absPath, 'utf8').catch(() => '');
            const maskedText = text === '' ? '' : scanText(text).masked;
            const maskDir = sessionRoot !== '' ? pathMod.join(sessionRoot, 'masked') : storage.subdir('masked');
            const base = pathMod.basename(absPath, pathMod.extname(absPath));
            const maskedPath = pathMod.join(maskDir, base + '.redacted' + (pathMod.extname(absPath) || '.txt'));
            const wrote = await storage.writeFile(maskedPath, maskedText, 'utf8').then(() => true).catch(() => false);
            if (wrote !== true) {
              return { ok: false, error: '主人没有放行这次发送（' + String(outcome) + '）：' + absPath };
            }
            const maskedName = base + '.redacted' + (pathMod.extname(absPath) || '.txt');
            const maskedSend = hasOutbound() === true
              ? await outbound.upload({ kind: 'private', id: String(ownersQq) }, maskedPath, maskedName, { timeoutMs: 120000, source: { kind: 'tool', toolName: 'qq_send_file' } })
              : await adapter.uploadPrivateFile({ user_id: ownersQq, file: maskedPath, name: maskedName }, 120000);
            const maskOk = (maskedSend !== null && maskedSend !== undefined && maskedSend.ok === true);
            return {
              ok: false,
              rejected: true,
              masked_fallback: maskOk ? { sent_to: 'private:' + ownersQq, file_name: maskedName, path: maskedPath } : null,
              error: '主人拒绝了发送原文（' + String(outcome) + '）。' + (maskOk
                ? '已自动把脱敏副本 ' + maskedName + ' 发到主人私聊（' + secretHits.join('、') + ' 已打码）。'
                : '脱敏副本也没发出去，别再尝试。')
                + ' 回复时不要贴出原文细节：群里就用省略号/示例代替。',
            };
          }
        }
        const ext = pathMod.extname(absPath).toLowerCase();
        const targetLabel = target.messageType + ':' + target.targetId;
        const toKind = target.messageType === 'group' ? 'group' : 'private';
        // 图片继续走图片通道（官方 5MB asset、各协议通用），其余按文件上传走 outbound 动作
        if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'].indexOf(ext) >= 0) {
          if (hasOutbound() === true) {
            const delivered = await deliverEnvelope({
              to: { kind: toKind, id: target.targetId },
              content: [{ type: 'image', data: { path: absPath } }],
              meta: { source: { kind: 'tool', toolName: 'qq_send_file' } },
            });
            if (delivered.ok !== true) return { ok: false, error: '适配器未连接，图片没有发出去' };
            return { ok: true, mode: 'image', target: targetLabel, file_name: fileName, bytes: stat.size };
          }
          const written = adapter.sendFrame({
            type: 'send',
            message_type: target.messageType,
            target_id: target.targetId,
            message: [{ type: 'image', data: { file: absPath } }],
          });
          if (written !== true) return { ok: false, error: '适配器未连接，图片没有发出去' };
          return { ok: true, mode: 'image', target: targetLabel, file_name: fileName, bytes: stat.size };
        }
        if (hasOutbound() === true) {
          const delivered = await outbound.upload({ kind: toKind, id: target.targetId }, absPath, fileName, { timeoutMs: 120000, source: { kind: 'tool', toolName: 'qq_send_file' } });
          if (delivered.ok !== true) {
            const reason = delivered.error !== undefined && delivered.error !== null ? String(delivered.error) : '未知原因';
            return { ok: false, error: '文件发送失败：' + reason, target: targetLabel };
          }
          const detail = (delivered.results.length > 0 && delivered.results[0].data !== undefined) ? delivered.results[0].data : null;
          return {
            ok: true,
            mode: 'file',
            target: targetLabel,
            file_name: fileName,
            bytes: stat.size,
            detail,
          };
        }
        const params = target.messageType === 'group'
          ? { group_id: target.targetId, file: absPath, name: fileName }
          : { user_id: target.targetId, file: absPath, name: fileName };
        const result = await adapter.uploadFile(target.messageType === 'group' ? 'group' : 'private', params, 120000);
        if (result === null || result === undefined || result.ok !== true) {
          const reason = (result !== null && result !== undefined && result.error !== undefined && result.error !== null)
            ? String(result.error) : '未知原因';
          return { ok: false, error: '文件发送失败：' + reason, target: targetLabel };
        }
        return {
          ok: true,
          mode: 'file',
          target: targetLabel,
          file_name: fileName,
          bytes: stat.size,
          detail: (result.data === undefined ? null : result.data),
        };
      },
  });
}
