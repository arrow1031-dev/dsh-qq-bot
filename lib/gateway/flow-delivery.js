// 流程产物投递：打包本回合产物并按 flow.deliver 上传（私聊 / 指定群 / none）。
// 从 gateway/plugin.js 搬出（P3 2.4 第二阶段，只搬不改）。
import { takeEntryFlowArmed } from '../session/session-service.js';
import { resolveAdapterClient } from './adapter-client.js';

export function createFlowDelivery(deps) {
  const { TAG, getConfig, describeError, sendReply, ownerQq, artifactDirs, listFreshFiles, packFlowFiles, outbound, getSessionApi } = deps;
  const adapter = resolveAdapterClient(deps);
  const log = (typeof deps !== 'undefined' && deps !== null && typeof deps.log === 'function') ? deps.log : (line) => console.log(TAG + ' ' + line);
  const hasOutbound = outbound !== null && outbound !== undefined && typeof outbound.upload === 'function' && typeof outbound.sendReply === 'function';
  const replyText = (frame, text) => (hasOutbound === true ? outbound.sendReply(frame, text) : sendReply(frame, text));
  async function deliverFlowArtifacts(entry, frame) {
    // flowArmedAt 的读取并清空走 SessionService（唯一 owner）；单测未注入时用同源纯函数兜底。
    const session = (typeof getSessionApi === 'function') ? getSessionApi() : null;
    const armedAt = (session !== null && session !== undefined && typeof session.takeFlowArmed === 'function')
      ? session.takeFlowArmed(entry)
      : takeEntryFlowArmed(entry);
    if (armedAt === undefined || armedAt === null) return;
    const conf = getConfig().flow || {};
    const deliver = String(conf.deliver === undefined || conf.deliver === null ? 'private' : conf.deliver);
    if (deliver === 'none') return;
    const maxFiles = Math.max(1, Math.floor(Number(conf.maxFiles) || 40));
    const maxBytes = Math.max(1024, Math.floor(Number(conf.maxBytes) || 20971520));
    let dir = '';
    let files = [];
    for (const candidate of artifactDirs(entry)) {
      const found = await listFreshFiles(candidate, armedAt, maxFiles, conf.skipHidden !== false);
      if (found.length > 0) { dir = candidate; files = found; break; }
    }
    if (files.length === 0) return;
    let total = 0;
    const picked = [];
    for (const file of files) {
      if (total + file.size > maxBytes) continue;
      total += file.size;
      picked.push(file);
    }
    if (picked.length === 0) return;
    const truncated = picked.length < files.length ? ('（超出上限，只打包了 ' + picked.length + '/' + files.length + ' 个）') : '';
    if (truncated !== '') log('产物超出上限，只打包 ' + picked.length + '/' + files.length + ' 个文件');
    const packPath = await packFlowFiles(dir, picked);
    if (packPath === '') return;
    const name = packPath.slice(dir.length + 1);
    const toGroup = deliver.indexOf('group:') === 0;
    const target = toGroup ? deliver.slice(6).trim() : ownerQq();
    if (target === '' || !/^\d+$/.test(target)) {
      log('产物投递目标无效（' + deliver + '），跳过投递');
      return;
    }
    const params = toGroup
      ? { group_id: Number(target), file: packPath, name }
      : { user_id: Number(target), file: packPath, name };
    let delivered = false;
    let note = '';
    try {
      if (hasOutbound === true) {
        // 统一出站：产物上传 = file 块（delivery:'action'）信封 → outbox action 帧。
        const result = await outbound.upload(
          toGroup ? { kind: 'group', id: String(target) } : { kind: 'private', id: String(target) },
          packPath,
          name,
          { timeoutMs: 120000, source: { kind: 'flow' } },
        );
        delivered = result !== null && result !== undefined && result.ok === true;
        if (delivered !== true) note = String(result !== null && result !== undefined && result.error !== undefined ? result.error : '未知原因');
      } else {
        const result = await adapter.uploadFile(toGroup ? 'group' : 'private', params, 120000);
        delivered = result.ok === true;
        if (delivered !== true) note = String(result.error === undefined ? (result.status === undefined ? '未知原因' : result.status) : result.error);
      }
    } catch (error) {
      note = describeError(error);
    }
    if (delivered !== true) {
      log('产物上传失败：' + note);
      await replyText(frame, '产物已打包但上传失败（协议端可能不支持文件上传，' + note + '），路径：' + packPath);
      return;
    }
    await replyText(frame, '产物已打包：' + name + '（' + picked.length + ' 个文件，' + total + ' 字节）' + truncated);
  }

  return { deliverFlowArtifacts };
}
