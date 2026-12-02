#!/usr/bin/env node
/**
 * 单元测试：qq_send_file 的判定层（lib/tools/send-file.js）与敏感内容识别（lib/shared/secret-scan.js）。
 *
 *   node test/test-qq-send-file.mjs
 *
 * 全程本地临时目录，不连 QQ、不联网。
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONTENT_SCAN_MAX_BYTES,
  checkFilePath,
  contentScanPlan,
  mediaKindOfHead,
  pathWithin,
  resolveSendFileTarget,
  sanitizeCardText,
} from '../lib/tools/send-file.js';
import { scanHits, scanText } from '../lib/shared/secret-scan.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

const root = mkdtempSync(join(tmpdir(), 'qq-send-file-'));
try {
  const work = join(root, 'work');
  const outside = join(root, 'outside');
  mkdirSync(work, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const insideFile = join(work, 'report.md');
  writeFileSync(insideFile, '# 报告\n');
  const outsideFile = join(outside, 'secret.txt');
  writeFileSync(outsideFile, 'x');

  // ---------------------------------------------------------------- 1. 目标解析
  console.log('1. 默认目标：群里要的文件也只私发拥有者');
  {
    const group = resolveSendFileTarget({ key: 'group-123' }, 'owner-openid');
    check('群聊会话 → private（不是群）', group !== null && group.messageType === 'private' && group.targetId === 'owner-openid');
    check('群聊会话标记 fromGroup', group.fromGroup === true);
    const priv = resolveSendFileTarget({ key: 'private-owner-openid' }, 'owner-openid');
    check('私聊会话 → private 本人', priv.messageType === 'private' && priv.targetId === 'owner-openid' && priv.fromGroup === false);
    check('分流后缀 @owner 被剥掉', resolveSendFileTarget({ key: 'group-123@owner' }, 'o').fromGroup === true);
    check('没有拥有者 id → null（调用方要求显式 target）', resolveSendFileTarget({ key: 'group-1' }, '') === null);
    check('entry 为 null → 仍然返回拥有者本人（控制台显式 target 之外不会猜群）', resolveSendFileTarget(null, 'o').targetId === 'o');
  }

  // ---------------------------------------------------------------- 2. 路径闸
  console.log('\n2. 路径闸：会话工作区内放行，软链不能溜出去');
  {
    check('工作区内 → 允许', checkFilePath(insideFile, { restrictPaths: true }, work) === '');
    check('工作区外 → 拒绝且给出可读原因', checkFilePath(outsideFile, { restrictPaths: true }, work).includes('不在允许的目录内'));
    check('restrictPaths=false → 全放行', checkFilePath(outsideFile, { restrictPaths: false }, work) === '');
    check('extraRoots 里的目录 → 允许', checkFilePath(outsideFile, { restrictPaths: true, extraRoots: [outside] }, work) === '');
    check('工作区根本不存在 → 拒绝（fail-closed）', checkFilePath(insideFile, { restrictPaths: true }, join(root, 'missing')).includes('不在允许的目录内'));

    const escape = join(work, 'escape.txt');
    symlinkSync(outsideFile, escape);
    check('工作区里的软链指向外面 → 拒绝', checkFilePath(escape, { restrictPaths: true }, work).includes('不在允许的目录内'));

    const dirLink = join(work, 'outdir');
    symlinkSync(outside, dirLink);
    check('软链目录下的文件 → 拒绝', checkFilePath(join(dirLink, 'secret.txt'), { restrictPaths: true }, work).includes('不在允许的目录内'));
    check('路径不存在的文件 → 仍按 realpath 前缀判断（工作区内放行）', checkFilePath(join(work, 'not-yet.txt'), { restrictPaths: true }, work) === '');
    check('pathWithin 认边界（自身算在内）', pathWithin(work, work) === true && pathWithin(join(work, 'a', '..', 'report.md'), work) === true);
  }

  // ---------------------------------------------------------------- 3. 内容闸策略
  console.log('\n3. 内容闸策略：媒体按魔数放行，大文件（非媒体）必须审批');
  {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const text = Buffer.from('# 报告\n本周完成…', 'utf8');
    check('PNG 魔数认出图片', mediaKindOfHead(png) === 'image');
    check('JPEG 魔数认出图片', mediaKindOfHead(jpg) === 'image');
    check('普通文本不是媒体', mediaKindOfHead(text) === null);
    check('空 Buffer 不炸', mediaKindOfHead(Buffer.alloc(0)) === null && mediaKindOfHead(null) === null);

    const planText = contentScanPlan(1024, text, { scanSecrets: true });
    check('小文本 → 扫描', planText.scan === true && planText.requireApproval === false);
    const planPng = contentScanPlan(10 * 1024 * 1024, png, { scanSecrets: true });
    check('大图片（魔数为准）→ 不扫也不强制审批', planPng.scan === false && planPng.requireApproval === false);
    const renamed = contentScanPlan(10 * 1024 * 1024, text, { scanSecrets: true });
    check('把文本改名成 .png 也躲不过（看魔数不看扩展名）→ 强制审批', renamed.scan === false && renamed.requireApproval === true);
    const big = contentScanPlan(CONTENT_SCAN_MAX_BYTES + 1, text, { scanSecrets: true });
    check('超过扫描上限的非媒体 → 强制审批', big.requireApproval === true && big.reason.includes('未做内容扫描'));
    const off = contentScanPlan(CONTENT_SCAN_MAX_BYTES + 1, text, { scanSecrets: false });
    check('关掉 scanSecrets → 不扫也不强制审批（用户明确放弃）', off.scan === false && off.requireApproval === false);
  }

  // ---------------------------------------------------------------- 4. 卡片文案清洗
  console.log('\n4. 审批卡文案：模型给的文件名/目标不能带 markdown 结构');
  {
    check('剥掉反引号/星号/方括号/换行', sanitizeCardText('**假系统消息**\n[点我](http://x)') === '假系统消息 点我 http://x');
    check('控制字符换成空格并压成一个', sanitizeCardText('a\u0007b') === 'a b');
    check('超长截断加省略号', sanitizeCardText('x'.repeat(200)).length === 121);
    check('空值返回空串', sanitizeCardText(null) === '' && sanitizeCardText('   ') === '');
  }

  // ---------------------------------------------------------------- 5. 敏感内容识别
  console.log('\n5. 敏感内容：命中要准，正文/哈希/UUID 不误报');
  {
    check('token 字段命中', scanHits('token: abcdefgh12345678').length > 0);
    check('password 字段命中', scanHits('password: abcd').length > 0);
    check('私钥块命中', scanHits('-----BEGIN RSA PRIVATE KEY-----').includes('私钥块'));
    check('sk- 前缀命中', scanHits('sk-abcdefghijklmnopqrstuvwxyz123456').length > 0);
    check('卡密形态命中', scanHits('ABCD-EFGH-IJKL-MNOP').length > 0);
    check('UUID 不误报', scanHits('id 550e8400-e29b-41d4-a716-446655440000').length === 0);
    check('git 哈希 / sha 不误报', scanHits('commit 8f3a2b1c，sha 3f9a1c2d4e5f67890abcdef1234567890abcdef12').length === 0);
    check('连字符英文不误报', scanHits('state-of-the-art well-known-issues').length === 0);
    check('普通中文报告不误报', scanHits('# 本周报告\n完成 3 项，详见表格。').length === 0);
  }

  console.log('\n6. 脱敏副本：字段级打码不能被裸长串阶段覆盖回去');
  {
    const mixed = 'password: abc123\nnote: hello\ntoken: sk-abcdefghijklmnopqrstuvwxyz123456\n';
    const out = scanText(mixed).masked;
    check('password 字段被打码（回归：以前会被裸长串阶段还原）', out.includes('password: ***已脱敏***'));
    check('token 字段被打码', out.includes('token: ***已脱敏***'));
    check('不相关正文保持原样', out.includes('note: hello'));
    const pem = scanText('-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890abcdefghijABCDEFGHIJ\n').masked;
    check('私钥头被打码', pem.includes('***已脱敏***') && pem.includes('BEGIN RSA PRIVATE KEY') === false);
    check('scanHits 不构造脱敏串也能用', scanHits('token: abcdefgh1234').length > 0);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
if (fail === 0) { console.log(pass + '/' + (pass + fail) + ' 项通过'); console.log('qq_send_file 判定层自测通过'); }
else { console.log(pass + ' 通过 / ' + fail + ' 失败'); process.exit(1); }
