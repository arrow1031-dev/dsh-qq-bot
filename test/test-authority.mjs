#!/usr/bin/env node
/**
 * AuthorityService 单测（P1-4）：owner/私聊/权限判据与发言人快照口径唯一实现。
 *   node test/test-authority.mjs
 */
import {
  ownerIds, firstOwnerId, isOwnerId, isSuperAdminId, speakerOf, isGroupSpeaker,
  checkOwnerPrivate, createAuthorityService,
} from '../lib/api/authority.js';
import { checkCaller } from '../lib/valve/security/owner-settings.js';
import { createAdmin } from '../lib/api/group-admin.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const cfg = { auth: { owners: [10000, ' 20000 ', '', '30000'], superAdmins: ['40000'] } };
const privateEntry = { key: 'private-10000', groupId: null, speaker: { userId: '10000', groupId: null, owner: true } };
const groupEntry = { key: 'group-9', turnSpeaker: { userId: '10000', groupId: '9', owner: true }, speaker: { userId: '10000', groupId: '9' } };

console.log('1. 名单归一化与 owner/super 判定');
{
  check('ownerIds 把数字/字符串统一成字符串', JSON.stringify(ownerIds(cfg)) === JSON.stringify(['10000', ' 20000 ', '', '30000']), JSON.stringify(ownerIds(cfg)));
  check('firstOwnerId 取第一个非空并 trim', firstOwnerId(cfg) === '10000', firstOwnerId(cfg));
  check('firstOwnerId 跳过前导空项 / 全空返回空串', firstOwnerId({ auth: { owners: ['', '  ', '777'] } }) === '777'
    && firstOwnerId({ auth: { owners: [' ', null] } }) === '' && firstOwnerId({}) === '');
  check('isOwnerId 数字/字符串比较一致', isOwnerId(cfg, 10000) === true && isOwnerId(cfg, '10000') === true && isOwnerId(cfg, '30000') === true);
  check('isOwnerId 非拥有者/空值 false', isOwnerId(cfg, '999') === false && isOwnerId(cfg, null) === false && isOwnerId(cfg, undefined) === false);
  check('isSuperAdminId 只认 superAdmins', isSuperAdminId(cfg, '40000') === true && isSuperAdminId(cfg, '10000') === false);
  check('缺 auth 段不抛错', ownerIds({}) .length === 0 && isOwnerId({}, '1') === false && isSuperAdminId(null, '1') === false);
}

console.log('\n2. speakerOf：turnSpeaker ?? speaker（7 处回退口径统一）');
{
  const turn = { userId: 'a', groupId: '1' };
  const speaker = { userId: 'b', groupId: null };
  check('turnSpeaker 优先', speakerOf({ turnSpeaker: turn, speaker }) === turn);
  check('无 turnSpeaker 退回 speaker', speakerOf({ speaker }) === speaker);
  check('两者都无返回 null（不返回 undefined）', speakerOf({}) === null && speakerOf(null) === null && speakerOf(undefined) === null);
  check('isGroupSpeaker：groupId 非空才算群', isGroupSpeaker({ groupId: '9' }) === true && isGroupSpeaker({ groupId: null }) === false
    && isGroupSpeaker({ userId: 'u' }) === false && isGroupSpeaker(null) === false);
}

console.log('\n3. checkOwnerPrivate：统一 code（调用方保留各自文案）');
{
  check('ok：拥有者 + 私聊 → ownerId', JSON.stringify(checkOwnerPrivate(cfg, privateEntry)) === JSON.stringify({ ok: true, ownerId: '10000' }), JSON.stringify(checkOwnerPrivate(cfg, privateEntry)));
  check('disabled（仅 checkDisabled=true 时检查）',
    checkOwnerPrivate({ ...cfg, auth: { ...cfg.auth, ownerSettings: false } }, privateEntry, { checkDisabled: true }).code === 'disabled'
      && checkOwnerPrivate({ ...cfg, auth: { ...cfg.auth, ownerSettings: false } }, privateEntry).ok === true);
  check('no-conversation', checkOwnerPrivate(cfg, null).code === 'no-conversation');
  check('no-speaker（空 userId）', checkOwnerPrivate(cfg, { speaker: { userId: '' } }).code === 'no-speaker');
  check('not-owner', checkOwnerPrivate(cfg, { speaker: { userId: '999', groupId: null } }).code === 'not-owner');
  check('not-private（群聊里拥有者也拒）', checkOwnerPrivate(cfg, groupEntry).code === 'not-private');
  check('私聊判定读回合快照（entry.groupId 是旧的群号也不影响）',
    checkOwnerPrivate(cfg, { key: 'private-10000', groupId: '999', turnSpeaker: { userId: '10000', groupId: null } }).ok === true);
}

console.log('\n4. createAuthorityService：工厂方法 + 既有文案逐字保持');
{
  const svc = createAuthorityService({ getConfig: () => cfg });
  check('factory isOwner/isSuperAdmin/owners/firstOwner',
    svc.isOwner('10000') === true && svc.isOwner('1') === false && svc.isSuperAdmin('40000') === true
      && svc.owners().length === 4 && svc.firstOwner() === '10000');
  const originalMessages = {
    disabled: '拥有者设置通道已关闭（设置里的「允许拥有者通过 QQ 改设置」）',
    'no-conversation': '只能在 QQ 会话里改设置',
    'no-speaker': '拿不到当前消息的发言人',
    'not-owner': '只有拥有者能改设置',
    'not-private': '改设置只能在和拥有者的私聊里做，群里一律拒绝',
  };
  const svcDisabled = createAuthorityService({ getConfig: () => ({ ...cfg, auth: { ...cfg.auth, ownerSettings: false } }) });
  check('checkOwnerCaller disabled 文案/错误码与旧 checkCaller 一致',
    svcDisabled.checkOwnerCaller(privateEntry).code === 'disabled'
      && svcDisabled.checkOwnerCaller(privateEntry).error === originalMessages.disabled);
  check('checkOwnerCaller 各错误码文案与旧 checkCaller 一致',
    svc.checkOwnerCaller(null).code === 'no-conversation' && svc.checkOwnerCaller(null).error === originalMessages['no-conversation']
      && svc.checkOwnerCaller({ speaker: null }).code === 'no-speaker' && svc.checkOwnerCaller({ speaker: null }).error === originalMessages['no-speaker']
      && svc.checkOwnerCaller({ speaker: { userId: '999' } }).code === 'not-owner' && svc.checkOwnerCaller({ speaker: { userId: '999' } }).error === originalMessages['not-owner']
      && svc.checkOwnerCaller(groupEntry).code === 'not-private' && svc.checkOwnerCaller(groupEntry).error === originalMessages['not-private']);
  check('checkOwnerCaller ok 返回 ownerId', JSON.stringify(svc.checkOwnerCaller(privateEntry)) === JSON.stringify({ ok: true, ownerId: '10000' }));
  const gate = svc.ownerPrivateGate;
  check('ownerPrivateGate 文案与旧 tools 闸门一致',
    gate(null) === '只能在 QQ 会话里做授权'
      && gate({ speaker: null }) === '拿不到当前消息的发言人'
      && gate({ speaker: { userId: '999', groupId: null } }) === '只有拥有者能授权'
      && gate(groupEntry) === '授权只能在和拥有者的私聊里做'
      && gate(privateEntry) === '');
  // 与旧入口（owner-settings.checkCaller）保持同口径
  check('owner-settings.checkCaller 与 authority 委托后行为一致',
    JSON.stringify(checkCaller(cfg, privateEntry)) === JSON.stringify(svc.checkOwnerCaller(privateEntry))
      && JSON.stringify(checkCaller(cfg, groupEntry)) === JSON.stringify(svc.checkOwnerCaller(groupEntry))
      && checkCaller({ ...cfg, auth: { ...cfg.auth, ownerSettings: false } }, privateEntry).code === 'disabled');
}

console.log('\n5. group-admin 复用 AuthorityService 名单判据');
{
  const admin = createAdmin({ getConfig: () => cfg, callAdapterAction: async () => ({ ok: false }), sendReply: () => true, state: {} });
  check('adminApi.isOwner 认数字/字符串 owner', admin.isOwner(10000) === true && admin.isOwner('10000') === true && admin.isOwner('1') === false);
  check('adminApi.resolveAuthority 的 owner 路由走同一份名单',
    (await admin.resolveAuthority('10000', null)).tier === 'owner'
      && (await admin.resolveAuthority('999', null)).tier === 'guest');
}

console.log('\n' + pass + '/' + (pass + fail) + ' 项通过');
if (fail > 0) { console.log('AuthorityService 自测失败'); process.exit(1); }
console.log('AuthorityService 自测通过');
process.exit(0);
