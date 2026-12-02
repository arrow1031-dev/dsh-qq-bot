// 文件发送（qq_send_file）的判定层：目标、允许根、路径边界、内容闸策略、卡片文案清洗。
//
// 这层单独成文件的原因：它决定「什么能发出去」，必须能脱离 DSH 进程单测
// （test/test-qq-send-file.mjs）。改这里的任何一条判据前先看 docs/SECURITY.md 的
// 「文件发送」一节 —— 那里写清了四道闸与已知边界。

import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

/** 内容闸的扫描上限：超过这个大小的**非媒体**文件不扫内容，直接要求审批（fail-closed）。 */
export const CONTENT_SCAN_MAX_BYTES = 2 * 1024 * 1024;

const startsWith = (buf, bytes) => buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b);

/** 按魔数认媒体：改个扩展名不算，模型把密钥文件改名成 .png 也躲不开内容闸。 */
export function mediaKindOfHead(head) {
  const buf = Buffer.isBuffer(head) ? head : Buffer.alloc(0);
  if (buf.length === 0) return null;
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image'; // PNG
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'image'; // JPEG
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38])) return 'image'; // GIF8
  if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF') {
    const kind = buf.slice(8, 12).toString('latin1');
    if (kind === 'WEBP') return 'image';
    if (kind === 'WAVE') return 'audio';
    if (kind === 'AVI ') return 'video';
  }
  if (buf.length >= 12 && buf.slice(4, 8).toString('latin1') === 'ftyp') return 'video'; // MP4/MOV
  if (startsWith(buf, [0x42, 0x4d])) return 'image'; // BMP
  if (startsWith(buf, [0x49, 0x44, 0x33])) return 'audio'; // ID3
  if (startsWith(buf, [0xff, 0xfb]) || startsWith(buf, [0xff, 0xf3])) return 'audio'; // MP3 帧
  if (startsWith(buf, [0x4f, 0x67, 0x67, 0x53])) return 'audio'; // OGG
  if (buf.slice(0, 5).toString('latin1') === '#!AMR') return 'audio';
  if (startsWith(buf, [0x1a, 0x45, 0xdf, 0xa3])) return 'video'; // MKV/WebM
  return null;
}

/**
 * 内容闸策略：要不要读内容、要不要强制审批。
 * - 关掉 scanSecrets → 不扫也不强制审批（用户明确放弃这层）
 * - 魔数认得出是媒体 → 不扫（二进制，见 SECURITY.md 的已知边界）
 * - 非媒体且超过扫描上限 → 不扫但**必须审批**（宁可多问一次，也不让「大文件」变成绕过口）
 * - 其余 → 扫描，命中就审批
 * @param {number} size
 * @param {Buffer} head 文件头（至少 16 字节，拿不到给空 Buffer）
 * @param {{ scanSecrets?: boolean }} conf
 * @returns {{ scan: boolean, requireApproval: boolean, reason: string }}
 */
export function contentScanPlan(size, head, conf) {
  if (conf !== null && typeof conf === 'object' && conf.scanSecrets === false) {
    return { scan: false, requireApproval: false, reason: '' };
  }
  if (mediaKindOfHead(head) !== null) return { scan: false, requireApproval: false, reason: '' };
  if (Number(size) > CONTENT_SCAN_MAX_BYTES) {
    return { scan: false, requireApproval: true, reason: '文件超过 ' + String(CONTENT_SCAN_MAX_BYTES) + ' 字节，未做内容扫描' };
  }
  return { scan: true, requireApproval: false, reason: '' };
}

/**
 * 默认发送目标：**群里要的文件也只私发拥有者**（群里只留一句摘要）。
 * 显式 target 由调用方处理；这里只覆盖「没传 target」的默认。
 * @param {{ key?: string }|null} entry
 * @param {string} ownerId 拥有者 id（调用者已通过拥有者校验）
 * @returns {{ messageType: 'private', targetId: string, fromGroup: boolean }|null}
 */
export function resolveSendFileTarget(entry, ownerId) {
  const owner = String(ownerId === undefined || ownerId === null ? '' : ownerId);
  if (owner === '') return null;
  const key = String(entry === null || entry === undefined ? '' : entry.key).replace(/@[a-z]+$/i, '');
  return { messageType: 'private', targetId: owner, fromGroup: key.startsWith('group-') };
}

/** 卡片文案清洗：文件名/目标 id 是模型给的，不能让它往审批卡里写 markdown 结构。 */
export function sanitizeCardText(value, maxBytes = 120) {
  const raw = String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\u0060*_>\[\]()~|\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (raw === '') return '';
  return raw.length <= maxBytes ? raw : raw.slice(0, maxBytes) + '…';
}

/** realpath 解析：目标不存在时，解析最近一个存在的祖先再把尾巴拼回去（防软链绕过）。 */
export function realishPath(target) {
  const abs = resolve(String(target));
  try { return realpathSync(abs); }
  catch {
    const parts = abs.split('/').filter(Boolean);
    for (let i = parts.length; i > 0; i -= 1) {
      const prefix = '/' + parts.slice(0, i).join('/');
      try { return join(realpathSync(prefix), ...parts.slice(i)); }
      catch { continue; }
    }
    return abs;
  }
}

/** 目标是否落在某个允许根之内（两侧都先 realpath）。 */
export function pathWithin(file, root) {
  let realRoot;
  try { realRoot = realpathSync(String(root)); } catch { return false; }
  const rel = relative(realRoot, realishPath(file));
  return rel === '' || (rel.startsWith('..') !== true && isAbsolute(rel) !== true);
}

/**
 * 路径闸：返回空串 = 允许；否则返回可直接给模型看的中文原因。
 * @param {string} absPath
 * @param {{ restrictPaths?: boolean, extraRoots?: string[] }} conf
 * @param {string} sessionRoot 本次会话工作区（真实目录）
 */
export function checkFilePath(absPath, conf, sessionRoot) {
  if (conf !== null && typeof conf === 'object' && conf.restrictPaths === false) return '';
  const roots = [];
  const session = String(sessionRoot === undefined || sessionRoot === null ? '' : sessionRoot);
  if (session !== '') roots.push(session);
  const extra = Array.isArray(conf?.extraRoots) ? conf.extraRoots.map((v) => String(v)).filter((v) => v !== '') : [];
  for (const one of extra) roots.push(one);
  if (roots.some((root) => pathWithin(absPath, root)) === true) return '';
  return '文件不在允许的目录内：' + String(absPath)
    + '（允许：' + (roots.length === 0 ? '（无可用的会话工作区）' : roots.join(' / '))
    + '；可在设置页 → 能力 → 额外允许的目录里加）';
}
