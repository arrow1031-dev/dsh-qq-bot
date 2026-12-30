/**
 * AuthorityService（P1-4）：拥有者/私聊/回合发言人口径的唯一实现。
 *
 * 合并原先散落在 5+ 个模块的重复判据（REPORT.md §3.4 / structure.md §6.2 第 12 项）：
 *   - `isOwner` / `isSuperAdmin`（原先 group-admin.js、auth-flow.js、tools/index.js、plugin.js 各自读 owners）
 *   - `ownerQq`（auth-flow.js：owners 里第一个非空项）
 *   - `checkCaller`（owner-settings.js：拥有者 + 私聊 + 开关）
 *   - `ownerPrivateGate`（tools/index.js：qqauth / moli 的拥有者私聊闸）
 *   - `entry.turnSpeaker ?? entry.speaker` 的 7 处回退（turn-runtime.js、tools/index.js、sticker.js、
 *     owner-settings.js、auth-flow.js、target.js）
 *
 * 纯函数为主（配置从参数传入，不持有全局状态），工厂 createAuthorityService 只是把
 * getConfig 包进去便于装配。各调用方保留自己的错误文案（只用统一的 code 做判断），
 * 不改动任何既有权限语义。
 */

/** owners 名单归一化成字符串数组（字符串/数字混写都按同一口径比较）。 */
export function ownerIds(cfg) {
  const auth = (cfg !== null && cfg !== undefined && cfg.auth !== null && cfg.auth !== undefined) ? cfg.auth : {};
  return Array.isArray(auth.owners) ? auth.owners.map((id) => String(id)) : [];
}

/** owners 里第一个非空项（授权提示发给谁）；没有返回空串。 */
export function firstOwnerId(cfg) {
  const list = Array.isArray(cfg && cfg.auth && cfg.auth.owners) ? cfg.auth.owners : [];
  for (const item of list) {
    const text = String(item === undefined || item === null ? '' : item).trim();
    if (text !== '') return text;
  }
  return '';
}

/** 是否拥有者（与旧 sameId 同口径：String 比较）。 */
export function isOwnerId(cfg, userId) {
  if (userId === null || userId === undefined) return false;
  const target = String(userId);
  return ownerIds(cfg).some((id) => id === target);
}

/** 是否后台高级管理员。 */
export function isSuperAdminId(cfg, userId) {
  if (userId === null || userId === undefined) return false;
  const list = (cfg && cfg.auth && Array.isArray(cfg.auth.superAdmins)) ? cfg.auth.superAdmins : [];
  const target = String(userId);
  return list.some((item) => String(item) === target);
}

/**
 * 本回合发言人快照：turnSpeaker（回合作用域）优先，其次最近一条入站消息的 speaker。
 * 统一这 7 处回退口径（之前每处都重写一遍，还带一段重复的长注释）。
 */
export function speakerOf(entry) {
  if (entry === null || entry === undefined || typeof entry !== 'object') return null;
  if (entry.turnSpeaker !== undefined && entry.turnSpeaker !== null) return entry.turnSpeaker;
  if (entry.speaker !== undefined && entry.speaker !== null) return entry.speaker;
  return null;
}

/** 发言人是否来自群聊（groupId 非空）。 */
export function isGroupSpeaker(speaker) {
  return speaker !== null && speaker !== undefined && speaker.groupId !== null && speaker.groupId !== undefined;
}

/** resolveAuthority 产出的权限对象：是不是拥有者 / 高级管理员。 */
export function isOwnerAuthority(authority) {
  return authority !== null && authority !== undefined && authority.owner === true;
}
export function isSuperAuthority(authority) {
  return authority !== null && authority !== undefined && authority.tier === 'super';
}
/** 权限对象是否带任一指定权限（owner 隐含全部）。 */
export function authorityHasAnyPerm(authority, perms) {
  if (authority === null || authority === undefined) return false;
  if (authority.owner === true) return true;
  if (!(authority.perms instanceof Set)) return false;
  for (const perm of perms) if (authority.perms.has(perm)) return true;
  return false;
}

/**
 * 拥有者 + 私聊的唯一判据（不含各自文案）。
 *
 * codes：disabled（ownerSettings=false，仅 ownerSettings 场景传入时）/ no-conversation /
 * no-speaker / not-owner / not-private。调用方按 code 映射成自己的既有文案。
 *
 * @param {any} cfg
 * @param {any} entry
 * @param {{ checkDisabled?: boolean }} [options]
 * @returns {{ ok: boolean, ownerId?: string, code?: string }}
 */
export function checkOwnerPrivate(cfg, entry, options) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  if (opts.checkDisabled === true) {
    const auth = (cfg !== null && cfg !== undefined && cfg.auth !== null && cfg.auth !== undefined) ? cfg.auth : {};
    if (auth.ownerSettings === false) return { ok: false, code: 'disabled' };
  }
  if (entry === null || entry === undefined) return { ok: false, code: 'no-conversation' };
  const who = speakerOf(entry);
  const speaker = (who !== null && who !== undefined) ? who.userId : undefined;
  if (speaker === undefined || speaker === null || String(speaker) === '') {
    return { ok: false, code: 'no-speaker' };
  }
  if (isOwnerId(cfg, speaker) !== true) return { ok: false, code: 'not-owner' };
  if (isGroupSpeaker(who)) return { ok: false, code: 'not-private' };
  return { ok: true, ownerId: String(speaker) };
}

/**
 * 工厂形态（composition root 注入 getConfig 即可）：
 * createAuthorityService({ getConfig }) -> { isOwner, isSuperAdmin, owners, firstOwner, speakerOf,
 * isGroupSpeaker, checkOwnerPrivate, checkOwnerCaller, ownerPrivateGate }
 */
export function createAuthorityService(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const getConfig = typeof d.getConfig === 'function' ? d.getConfig : () => ({});
  const cfgOf = () => getConfig();

  const isOwner = (userId) => isOwnerId(cfgOf(), userId);
  const isSuperAdmin = (userId) => isSuperAdminId(cfgOf(), userId);
  const owners = () => ownerIds(cfgOf());
  const firstOwner = () => firstOwnerId(cfgOf());
  const speaker = (entry) => speakerOf(entry);
  const isGroup = (sp) => isGroupSpeaker(sp);

  /** owner-settings 的调用方闸门（保留原 checkCaller 的 code 与错误文案契约）。 */
  function checkOwnerCaller(entry) {
    const verdict = checkOwnerPrivate(cfgOf(), entry, { checkDisabled: true });
    if (verdict.ok === true) return { ok: true, ownerId: verdict.ownerId };
    const messages = {
      disabled: '拥有者设置通道已关闭（设置里的「允许拥有者通过 QQ 改设置」）',
      'no-conversation': '只能在 QQ 会话里改设置',
      'no-speaker': '拿不到当前消息的发言人',
      'not-owner': '只有拥有者能改设置',
      'not-private': '改设置只能在和拥有者的私聊里做，群里一律拒绝',
    };
    return { ok: false, code: verdict.code, error: messages[verdict.code] || '拒绝访问' };
  }

  /** qqauth / moli 的「拥有者 + 私聊」工具闸（保留原 ownerPrivateGate 的文案）。 */
  function ownerPrivateGate(entry) {
    const verdict = checkOwnerPrivate(cfgOf(), entry, { checkDisabled: false });
    if (verdict.ok === true) return '';
    const messages = {
      'no-conversation': '只能在 QQ 会话里做授权',
      'no-speaker': '拿不到当前消息的发言人',
      'not-owner': '只有拥有者能授权',
      'not-private': '授权只能在和拥有者的私聊里做',
    };
    return messages[verdict.code] || '当前会话不允许';
  }

  return Object.freeze({
    isOwner, isSuperAdmin, owners, firstOwner, speakerOf: speaker, isGroupSpeaker: isGroup,
    checkOwnerPrivate: (entry, options) => checkOwnerPrivate(cfgOf(), entry, options),
    checkOwnerCaller, ownerPrivateGate,
  });
}
