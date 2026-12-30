/**
 * 目标与会话路由解析（纯函数）：复刻现有目标口径的唯一实现。
 *
 * 取代/收口多处重复实现（见 REPORT.md §3.4、flow.md D2/D8）：
 *   - targetOfFrame：plugin.js sendReply 的目标解析（message_type==='group' ? group_id : user_id）
 *   - targetOfEntry：tools/sticker.js resolveStickerTarget 的回合快照目标解析（不读会被后到消息覆盖的 entry.groupId）
 *   - routeOf：session/manager.js sessionRoute + turn-runtime.js acceptMessage 的 perChatSession 归并
 *
 * 不接线、不改现有行为（P0-2）。纯函数，无 IO / 不读全局配置。
 */

import { safeSessionId } from '../session/workspace.js';

/** @typedef {{ kind: 'group'|'private', id: string }} MessageTarget */

function nonEmptyString(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}

/**
 * 入站帧 → 出站目标（复刻 sendReply：group 取 group_id，其它一律按 private 取 user_id）。
 * 目标缺失返回 null（调用方不应发送/不应猜）。
 *
 * @param {any} frame
 * @returns {MessageTarget|null}
 */
export function targetOfFrame(frame) {
  if (frame === null || frame === undefined || typeof frame !== 'object') return null;
  const isGroup = frame.message_type === 'group';
  const raw = isGroup ? frame.group_id : frame.user_id;
  if (raw === null || raw === undefined) return null;
  const id = String(raw);
  if (id === '') return null;
  return { kind: isGroup ? 'group' : 'private', id };
}

/**
 * 会话 entry → 出站目标（复刻 resolveStickerTarget 的口径）。
 *
 * - 优先取本回合发言人快照 `speaker`（显式传入优先；否则 entry.turnSpeaker ?? entry.speaker）；
 * - key 去掉分流后缀 @tier；
 * - key=group-<id>：优先快照 groupId，其次 key 里的 id；
 * - key=private-<id>：取 key 里的 id；
 * - 共享会话（key=shared 等）：先快照 groupId → group，再快照 userId → private；
 * - 拿不到目标返回 null，绝不读 entry.groupId（会被后到的其它群消息改写，有串群风险）。
 *
 * @param {any} entry
 * @param {any} [speaker]
 * @returns {MessageTarget|null}
 */
export function targetOfEntry(entry, speaker) {
  if (entry === null || entry === undefined || typeof entry !== 'object') return null;
  const snap = (speaker !== undefined)
    ? ((speaker !== null && typeof speaker === 'object') ? speaker : null)
    : ((entry.turnSpeaker !== undefined && entry.turnSpeaker !== null)
      ? entry.turnSpeaker
      : ((entry.speaker !== undefined && entry.speaker !== null) ? entry.speaker : null));
  const snapGroup = (snap !== null && snap.groupId !== undefined && snap.groupId !== null)
    ? String(snap.groupId) : '';
  const snapUser = (snap !== null && snap.userId !== undefined && snap.userId !== null)
    ? String(snap.userId) : '';
  const key = String(entry.key === undefined || entry.key === null ? '' : entry.key).replace(/@[a-z]+$/i, '');
  if (key.startsWith('group-') === true) {
    const keyId = key.slice(6);
    const groupId = snapGroup !== '' ? snapGroup : keyId;
    return groupId === '' ? null : { kind: 'group', id: groupId };
  }
  if (key.startsWith('private-') === true) {
    const userId = key.slice(8);
    return userId === '' ? null : { kind: 'private', id: userId };
  }
  if (snapGroup !== '') return { kind: 'group', id: snapGroup };
  if (snapUser !== '') return { kind: 'private', id: snapUser };
  return null;
}

/**
 * 入站帧 + 配置 → 会话路由（复刻 sessionRoute + perChatSession 归并）。
 *
 * 口径（session/manager.js:85-103 + turn-runtime.js:305-308）：
 *   - scope = (group|private)-<chatId>；baseId = safeSessionId('qqbot-' + scope)；
 *   - auth.ownerPreset 或 auth.guestPreset 非空即分流：
 *       owner  -> entryKey=scope@owner, sessionId=baseId, preset=ownerPreset || agentPreset
 *       guest  -> entryKey=scope@guest, sessionId=baseId+'-guest', preset=guestPreset || agentPreset
 *   - 不分流：entryKey=scope, sessionId=baseId, preset=agentPreset；
 *   - perChatSession 为假时一律回落 entryKey='shared' / sessionId='qqbot-shared' / preset=agentPreset
 *     （tier 仍按 owner 名单判定）。
 *
 * @param {any} frame
 * @param {any} cfg 完整插件配置（只读 auth.owners / auth.ownerPreset / auth.guestPreset / agentPreset / perChatSession）
 * @returns {{ entryKey: string, sessionId: string, preset: string, tier: 'owner'|'guest' }}
 */
export function routeOf(frame, cfg) {
  const conf = (cfg !== null && typeof cfg === 'object') ? cfg : {};
  const auth = (conf.auth !== null && typeof conf.auth === 'object') ? conf.auth : {};
  const isGroup = (frame !== null && frame !== undefined && typeof frame === 'object') && frame.message_type === 'group';
  const chatId = isGroup ? frame.group_id : (frame !== null && frame !== undefined && typeof frame === 'object' ? frame.user_id : '');
  const scope = (isGroup ? 'group-' : 'private-') + nonEmptyString(chatId);
  const baseId = safeSessionId('qqbot-' + scope);
  const owners = Array.isArray(auth.owners) ? auth.owners : [];
  const userId = (frame !== null && frame !== undefined && typeof frame === 'object') ? frame.user_id : undefined;
  const owner = userId !== undefined && userId !== null && owners.some((item) => String(item) === String(userId));
  const tier = owner ? 'owner' : 'guest';
  const agentPreset = typeof conf.agentPreset === 'string' ? conf.agentPreset : '';
  const ownerPreset = typeof auth.ownerPreset === 'string' ? auth.ownerPreset : '';
  const guestPreset = typeof auth.guestPreset === 'string' ? auth.guestPreset : '';
  const split = ownerPreset !== '' || guestPreset !== '';
  let entryKey;
  let sessionId;
  let preset;
  if (split === true) {
    entryKey = scope + '@' + tier;
    sessionId = baseId + (owner ? '' : '-guest');
    preset = (owner ? ownerPreset : guestPreset) || agentPreset;
  } else {
    entryKey = scope;
    sessionId = baseId;
    preset = agentPreset;
  }
  // perChatSession 为假：所有会话共用一个会话（旧 turn-runtime 口径是 truthy 判定）。
  if (conf.perChatSession !== true) {
    entryKey = 'shared';
    sessionId = 'qqbot-shared';
    preset = agentPreset;
  }
  return { entryKey, sessionId, preset, tier };
}
