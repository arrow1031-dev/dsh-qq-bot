#!/usr/bin/env node
/**
 * 产物收集与打包自测：`node test-artifact-collect.mjs`
 *
 * 守的是：只收本轮 mtime 之后的新文件、隐藏项与旧产物包不进包、上限与深度生效；
 * 异步打包（zip 优先、tar 回退）真的产出文件；工作目录优先用建会话时记下的路径。
 */
import { promises as fsPromises } from 'node:fs';
import { mkdtemp, rm, writeFile, mkdir, utimes } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createArtifactCollect } from '../lib/gateway/artifact-collect.js';
import { sessionWorkdir } from '../lib/session/workspace.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

const ac = createArtifactCollect({ TAG: '[test] ' });
const dir = await mkdtemp(join(tmpdir(), 'qqbot-artifact-test-'));
try {
  console.log('1. listFreshFiles：按 mtime 收本轮文件');
  const oldTime = new Date(Date.now() - 120000);
  await writeFile(join(dir, 'fresh.txt'), 'new', 'utf8');
  await writeFile(join(dir, 'old.txt'), 'old', 'utf8');
  await utimes(join(dir, 'old.txt'), oldTime, oldTime);
  await writeFile(join(dir, '.secret.txt'), 'hidden', 'utf8');
  await writeFile(join(dir, 'qqbot-artifacts-2026.zip'), 'old-pack', 'utf8');
  await mkdir(join(dir, 'nested'), { recursive: true });
  await writeFile(join(dir, 'nested', 'sub.txt'), 'nested', 'utf8');
  const since = Date.now() - 60000;
  const names = (list) => list.map((f) => f.path.slice(dir.length + 1)).sort();

  const fresh = await ac.listFreshFiles(dir, since, 100, true);
  check('只收本轮新文件，隐藏项与旧产物包跳过', JSON.stringify(names(fresh)) === JSON.stringify(['fresh.txt', 'nested/sub.txt']), JSON.stringify(names(fresh)));
  check('每个条目带绝对路径与 size', fresh.every((f) => f.path.startsWith(dir) && typeof f.size === 'number' && f.size > 0), JSON.stringify(fresh));
  check('旧文件（mtime 早于 since）不进包', names(fresh).includes('old.txt') === false);

  const withHidden = await ac.listFreshFiles(dir, since, 100, false);
  check('skipHidden=false 时隐藏文件也会被列出', names(withHidden).includes('.secret.txt') === true, JSON.stringify(names(withHidden)));
  check('旧产物包始终跳过（即使 skipHidden=false）', names(withHidden).includes('qqbot-artifacts-2026.zip') === false);

  const limited = await ac.listFreshFiles(dir, since, 1, true);
  check('limit 生效：最多返回 1 条', limited.length === 1, String(limited.length));
  const zero = await ac.listFreshFiles(dir, since, 0, true);
  check('limit=0 返回空列表', zero.length === 0, String(zero.length));

  const none = await ac.listFreshFiles(join(dir, 'no-such-dir'), 0, 100, true);
  check('目录不存在 → 返回空列表而不抛错', none.length === 0);
  const emptySince = await ac.listFreshFiles(dir, Date.now() + 600000, 100, true);
  check('since 在未来的文件不收', emptySince.length === 0, String(emptySince.length));

  console.log('\n2. packFlowFiles：异步打包（zip 优先，tar 回退）');
  const hasZip = spawnSync('zip', ['-v'], { stdio: 'ignore' }).status === 0;
  const hasTar = spawnSync('tar', ['--version'], { stdio: 'ignore' }).status === 0;
  const packDir = join(dir, 'pack');
  await mkdir(packDir, { recursive: true });
  await writeFile(join(packDir, 'a.txt'), 'abc', 'utf8');
  const packed = await ac.packFlowFiles(packDir, [{ path: join(packDir, 'a.txt'), size: 3 }]);
  if (hasZip === true) {
    check('有 zip 时优先产出 .zip 并真实存在', packed.endsWith('.zip') && packed.startsWith(packDir) && existsSync(packed) === true, packed);
  } else if (hasTar === true) {
    check('无 zip 时回退 tar.gz 并真实存在', packed.endsWith('.tar.gz') && packed.startsWith(packDir) && existsSync(packed) === true, packed);
  } else {
    check('zip 与 tar 都不可用时返回空串', packed === '', packed);
  }
  const freshAfterPack = await ac.listFreshFiles(packDir, since, 100, false);
  check('新打出的产物包不会被下一轮 listFreshFiles 再收进去', freshAfterPack.every((f) => f.path.includes('qqbot-artifacts-') === false), JSON.stringify(freshAfterPack.map((f) => f.path)));

  console.log('\n3. artifactDirs：优先 flowWorkdir，其次按 sessionId 拼');
  check('有 flowWorkdir 用它', JSON.stringify(ac.artifactDirs({ flowWorkdir: '/tmp/session-dir', sessionId: 'qqbot-group-1' })) === JSON.stringify(['/tmp/session-dir']));
  check('没有 flowWorkdir 退回 sessionWorkdir(sessionId)', JSON.stringify(ac.artifactDirs({ flowWorkdir: null, sessionId: 'qqbot-group-1' })) === JSON.stringify([sessionWorkdir('qqbot-group-1')]));
  check('flowWorkdir=undefined 退回 sessionWorkdir(sessionId)', JSON.stringify(ac.artifactDirs({ flowWorkdir: undefined, sessionId: 'qqbot-group-2' })) === JSON.stringify([sessionWorkdir('qqbot-group-2')]));
  check('flowWorkdir 空串不回落（只按 undefined/null 判）', JSON.stringify(ac.artifactDirs({ flowWorkdir: '', sessionId: 'qqbot-group-3' })) === JSON.stringify(['']));
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
