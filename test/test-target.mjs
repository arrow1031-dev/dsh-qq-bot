#!/usr/bin/env node
/**
 * 目标与会话路由解析自测：`node test/test-target.mjs`
 *
 * 守的是 targetOfFrame / targetOfEntry / routeOf 复刻现有口径（sendReply 目标、
 * sticker 回合快照目标、sessionRoute + perChatSession 归并），且绝不读会被后到消息覆盖的 entry.groupId。
 */
import { targetOfFrame, targetOfEntry, routeOf } from '../lib/gateway/target.js';
import { safeSessionId } from '../lib/session/workspace.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const json = (v) => JSON.stringify(v);

console.log('1. targetOfFrame（复刻 sendReply：group 取 group_id，其它按 private 取 user_id）');
{
  check('群聊 → {kind:group, id:字符串}', json(targetOfFrame({ message_type: 'group', group_id: 123, user_id: '9' })) === json({ kind: 'group', id: '123' }));
  check('群聊字符串 id 原样', json(targetOfFrame({ message_type: 'group', group_id: '812820326', user_id: '9' })) === json({ kind: 'group', id: '812820326' }));
  check('私聊 → {kind:private, id:字符串}', json(targetOfFrame({ message_type: 'private', user_id: 88888 })) === json({ kind: 'private', id: '88888' }));
  check('缺 message_type 时与 sendReply 一致按私聊处理', json(targetOfFrame({ user_id: '5' })) === json({ kind: 'private', id: '5' }));
  check('群聊缺 group_id 返回 null', targetOfFrame({ message_type: 'group', group_id: null, user_id: '9' }) === null && targetOfFrame({ message_type: 'group', group_id: '', user_id: '9' }) === null);
  check('私聊缺 user_id 返回 null', targetOfFrame({ message_type: 'private', user_id: null }) === null && targetOfFrame({ message_type: 'private' }) === null && targetOfFrame({ message_type: 'private', user_id: '' }) === null);
  check('非法 frame 返回 null', targetOfFrame(null) === null && targetOfFrame(undefined) === null && targetOfFrame('x') === null);
  check('数字 0 视为有效 id（与 sendReply 非 null/undefined 判据一致）', json(targetOfFrame({ message_type: 'group', group_id: 0 })) === json({ kind: 'group', id: '0' }));
}

console.log('\n2. targetOfEntry（复刻 resolveStickerTarget：回合快照 + 剥 @tier + 不读 stale entry.groupId）');
{
  check('group-key 用快照 groupId', json(targetOfEntry({ key: 'group-12345', speaker: { userId: '9', groupId: '12345' } })) === json({ kind: 'group', id: '12345' }));
  check('剥掉 @guest 分流后缀', json(targetOfEntry({ key: 'group-12345@guest', turnSpeaker: { groupId: '12345' } })) === json({ kind: 'group', id: '12345' }));
  check('剥掉 @owner 后缀并取 private id', json(targetOfEntry({ key: 'private-88888@owner', speaker: { userId: '88888', groupId: null } })) === json({ kind: 'private', id: '88888' }));
  check('共享会话：快照 groupId 优先 → group', json(targetOfEntry({ key: 'shared', speaker: { userId: '7', groupId: '555' } })) === json({ kind: 'group', id: '555' }));
  check('共享会话：无 groupId 时取快照 userId → private', json(targetOfEntry({ key: 'shared', speaker: { userId: '7', groupId: null } })) === json({ kind: 'private', id: '7' }));
  check('turnSpeaker 优先于 speaker', json(targetOfEntry({ key: 'shared', turnSpeaker: { userId: '7', groupId: null }, speaker: { userId: '8', groupId: '999' } })) === json({ kind: 'private', id: '7' }));
  check('快照有 groupId 时优先于 key 里的群号', json(targetOfEntry({ key: 'group-123', speaker: { groupId: '999' } })) === json({ kind: 'group', id: '999' }));
  check('group-key 无快照时退回 key 里的 id', json(targetOfEntry({ key: 'group-123' })) === json({ kind: 'group', id: '123' }));
  check('private-key 取 key 里的 id', json(targetOfEntry({ key: 'private-42' })) === json({ kind: 'private', id: '42' }));
  check('private- 空 id 返回 null', targetOfEntry({ key: 'private-', speaker: { userId: '5' } }) === null);
  check('共享会话无发言快照返回 null（不猜）', targetOfEntry({ key: 'shared' }) === null && targetOfEntry(null) === null);
  check('忽略 stale entry.groupId（防串群）', targetOfEntry({ key: 'shared', groupId: '999' }) === null);
  check('显式 speaker 参数覆盖 entry 快照', json(targetOfEntry({ key: 'group-1', turnSpeaker: { groupId: '1' } }, { groupId: '777', userId: '8' })) === json({ kind: 'group', id: '777' }));
  check('显式 speaker=null 时退回 key 解析', json(targetOfEntry({ key: 'group-1', turnSpeaker: { groupId: '1' } }, null)) === json({ kind: 'group', id: '1' }));
  check('空 key + 快照 groupId → group', json(targetOfEntry({ key: '', speaker: { groupId: '555' } })) === json({ kind: 'group', id: '555' }));
}

console.log('\n3. routeOf：不分流 / 分流 / 共享会话（复刻 sessionRoute + perChatSession）');
{
  const noSplit = { perChatSession: true, agentPreset: 'standard', auth: { owners: ['10000'], ownerPreset: '', guestPreset: '' } };
  const ownerGroup = routeOf({ message_type: 'group', group_id: 812, user_id: '10000' }, noSplit);
  check('不分流群聊拥有者', json(ownerGroup) === json({ entryKey: 'group-812', sessionId: 'qqbot-group-812', preset: 'standard', tier: 'owner' }), json(ownerGroup));
  const guestGroup = routeOf({ message_type: 'group', group_id: 812, user_id: '20000' }, noSplit);
  check('不分流群聊访客共用会话但 tier=guest', json(guestGroup) === json({ entryKey: 'group-812', sessionId: 'qqbot-group-812', preset: 'standard', tier: 'guest' }));
  const ownerPrivate = routeOf({ message_type: 'private', user_id: 10000, group_id: null }, noSplit);
  check('私聊会话键 private-<id>', json(ownerPrivate) === json({ entryKey: 'private-10000', sessionId: 'qqbot-private-10000', preset: 'standard', tier: 'owner' }));
  const numericOwner = routeOf({ message_type: 'group', group_id: '1', user_id: 10000 }, { perChatSession: true, agentPreset: 'standard', auth: { owners: [10000], ownerPreset: '', guestPreset: '' } });
  check('owners 数字/字符串比较一致', numericOwner.tier === 'owner');

  const split = { perChatSession: true, agentPreset: 'standard', auth: { owners: ['10000'], ownerPreset: 'qq-owner', guestPreset: 'qq-guest' } };
  const splitOwner = routeOf({ message_type: 'group', group_id: 812, user_id: '10000' }, split);
  check('分流：owner 用 ownerPreset 与 @owner 键、sessionId 不加后缀', json(splitOwner) === json({ entryKey: 'group-812@owner', sessionId: 'qqbot-group-812', preset: 'qq-owner', tier: 'owner' }), json(splitOwner));
  const splitGuest = routeOf({ message_type: 'group', group_id: 812, user_id: '20000' }, split);
  check('分流：guest 用 guestPreset 与 @guest 键、sessionId 加 -guest', json(splitGuest) === json({ entryKey: 'group-812@guest', sessionId: 'qqbot-group-812-guest', preset: 'qq-guest', tier: 'guest' }), json(splitGuest));
  const splitOnlyGuest = { perChatSession: true, agentPreset: 'standard', auth: { owners: ['10000'], ownerPreset: '', guestPreset: 'g-preset' } };
  const ownerFallback = routeOf({ message_type: 'group', group_id: '1', user_id: '10000' }, splitOnlyGuest);
  check('只配 guestPreset 也视为分流，owner 预设回落 agentPreset', json(ownerFallback) === json({ entryKey: 'group-1@owner', sessionId: 'qqbot-group-1', preset: 'standard', tier: 'owner' }));
  const guestOnly = routeOf({ message_type: 'private', user_id: '2' }, splitOnlyGuest);
  check('只配 guestPreset：私聊访客走 -guest 会话', json(guestOnly) === json({ entryKey: 'private-2@guest', sessionId: 'qqbot-private-2-guest', preset: 'g-preset', tier: 'guest' }));

  const sharedSplit = routeOf({ message_type: 'group', group_id: 812, user_id: '10000' }, { ...split, perChatSession: false });
  check('perChatSession=false：一律 shared 会话（preset 回落 agentPreset）', json(sharedSplit) === json({ entryKey: 'shared', sessionId: 'qqbot-shared', preset: 'standard', tier: 'owner' }), json(sharedSplit));
  const sharedPrivate = routeOf({ message_type: 'private', user_id: '2' }, { ...noSplit, perChatSession: false });
  check('perChatSession=false：私聊也落 shared', json(sharedPrivate) === json({ entryKey: 'shared', sessionId: 'qqbot-shared', preset: 'standard', tier: 'guest' }));
  const sharedNoSplit = routeOf({ message_type: 'group', group_id: '9', user_id: '3' }, { ...noSplit, perChatSession: false });
  check('perChatSession=false 不分流同样 shared', sharedNoSplit.entryKey === 'shared' && sharedNoSplit.sessionId === 'qqbot-shared');
}

console.log('\n4. routeOf：sessionId 净化与边界输入');
{
  const cfg = { perChatSession: true, agentPreset: 'standard', auth: { owners: ['1'], ownerPreset: '', guestPreset: '' } };
  const evil = '../evil/x';
  const sanitized = routeOf({ message_type: 'group', group_id: evil, user_id: '3' }, cfg);
  const expectedId = safeSessionId('qqbot-group-' + evil);
  check('sessionId 走 safeSessionId（与 session/manager.js 同口径）', sanitized.sessionId === expectedId);
  check('恶意群号不会留在 sessionId 里', sanitized.sessionId.startsWith('sess-') === true && sanitized.sessionId.includes('..') === false, sanitized.sessionId);
  check('entryKey 仍保留原始 scope（与旧 sessionRoute 一致）', sanitized.entryKey === 'group-' + evil);
  const weirdPrivate = routeOf({ message_type: 'private', user_id: 'a b/c', group_id: null }, cfg);
  check('私聊非法 id 同样净化', weirdPrivate.sessionId === safeSessionId('qqbot-private-a b/c') && weirdPrivate.sessionId.startsWith('sess-') === true);
  const noAuth = routeOf({ message_type: 'private', user_id: '1' }, { perChatSession: true, agentPreset: 'std' });
  check('缺 auth 配置不抛错且 tier=guest', json(noAuth) === json({ entryKey: 'private-1', sessionId: 'qqbot-private-1', preset: 'std', tier: 'guest' }));
  const emptyCfg = routeOf({ message_type: 'group', group_id: '1', user_id: '2' }, {});
  check('缺省 perChatSession（falsy）回落 shared', emptyCfg.entryKey === 'shared' && emptyCfg.sessionId === 'qqbot-shared' && emptyCfg.preset === '' && emptyCfg.tier === 'guest');
  let threw = false;
  try { routeOf(null, null); } catch { threw = true; }
  check('null frame/cfg 不抛错', threw === false);
  const cfgSnapshot = JSON.stringify(cfg);
  routeOf({ message_type: 'group', group_id: '9', user_id: '1' }, cfg);
  check('纯函数不修改 cfg', JSON.stringify(cfg) === cfgSnapshot);
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
