/**
 * 回复探针：查询被引用（回复）消息的发送者是否 bot 自己（「被回复 bot 消息视同 @」的准入依据）。
 * 从 gateway/plugin.js 抽出（只搬不改）。
 */
import { idValue } from './turn-text.js';
import { resolveAdapterClient } from './adapter-client.js';

/**
 * @param {{ adapter?: any, callAdapterAction?: (action: string, params: any, timeoutMs?: number) => Promise<any> }} deps
 * @returns {(frame: any) => Promise<boolean>}
 */
export function createReplyProbe(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const adapter = resolveAdapterClient(d);
  return async function isReplyToSelf(frame) {
    if (frame.reply_to === null || frame.reply_to === undefined) return false;
    const selfId = frame.self_id === null || frame.self_id === undefined ? null : String(frame.self_id);
    if (selfId === null) return false;
    try {
      // 和 collectReplyContext 一样要带上会话上下文：Milky 需要 message_scene+peer_id、
      // Satori 需要 channel_id，只给 message_id 时它们只查入站缓存 —— 查不到就判「不是回复 bot」，
      // 于是「引用窗口外旧消息」在这种情况下连准入都过不了。
      const probe = { message_id: idValue(frame.reply_to) };
      if (frame.message_type === 'group' && frame.group_id !== null && frame.group_id !== undefined) probe.group_id = frame.group_id;
      if (frame.message_type === 'private' && frame.user_id !== null && frame.user_id !== undefined) probe.user_id = frame.user_id;
      if (frame.channel_id !== null && frame.channel_id !== undefined) probe.channel_id = frame.channel_id;
      const result = await adapter.getMessage(probe, 8000);
      // 把这次查询结果**留在 frame 上**：后面 collectReplyContext 要的正是同一条消息，
      // 再拉一次等于同一个 message_id 白打两次适配器（实测探针里 get_msg 调用数 = 2）。
      // 只留「查成功」的结果；查不到就让下游自己再试一次（别把失败也缓存成定论）。
      if (result.ok === true && result.data !== null && result.data !== undefined) frame.__replyProbe = result.data;
      if (result.ok === true && result.data !== null && result.data !== undefined
        && result.data.sender !== null && result.data.sender !== undefined
        && String(result.data.sender.user_id) === selfId) return true;
    } catch { /* 查不到按非 bot 处理 */ }
    return false;
  };
}
