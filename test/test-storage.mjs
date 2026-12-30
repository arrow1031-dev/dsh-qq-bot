#!/usr/bin/env node
/**
 * StorageService 单测（P2-2）：node test/test-storage.mjs
 *
 * 守的是 lib/shared/storage.js：
 *   - QQ_msg 根路径 / subdir / file / locate 的路径语义与越界拒绝；
 *   - readJson / writeJson（原子替换，不留 tmp）/ appendJsonl / ensureDir / listDir / stat /
 *     removeTree（withinRoot 拒绝越界）/ removeFile / imageCacheDir；
 *   - session/workspace.js 旧导出（qqMsgRootSync / safeSessionId / sessionWorkdir / imageCacheDir /
 *     isInside）继续成立，与 storage 同一份实现。
 */
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createStorage, qqMsgRootSync, safeSessionId, isInside, imageCacheDir,
  storage, storageSubdir, storageFile, storageRoot,
  readJson as readStoreJson, writeJson as writeStoreJson, appendJsonl as appendStoreJsonl, removeTree as removeStoreTree,
} from '../lib/shared/storage.js';
import {
  qqMsgRootSync as workspaceRoot, safeSessionId as workspaceSafeSessionId,
  sessionWorkdir, imageCacheDir as workspaceImageCacheDir, isInside as workspaceIsInside,
} from '../lib/session/workspace.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

const tmp = mkdtempSync(join(tmpdir(), 'qq-storage-'));
const root = join(tmp, 'QQ_msg');
const storageApi = createStorage({ rootSync: () => root });

console.log('1. root / locate / subdir / file');
{
  check('root() 返回注入的根目录', storageApi.root() === root && storageApi.rootSync() === root);
  check('locate：相对路径挂到根下', storageApi.locate('a/b.json') === join(root, 'a/b.json'), storageApi.locate('a/b.json'));
  check('locate：绝对路径原样归一', storageApi.locate(join(tmp, 'elsewhere/x.json')) === resolve(tmp, 'elsewhere/x.json'));
  check('locate：空值返回根目录', storageApi.locate('') === root);
  check('subdir：取根下子目录', storageApi.subdir('qq-images') === join(root, 'qq-images'));
  check('subdir：../ 越界抛错', (() => { try { storageApi.subdir('../evil'); return false; } catch { return true; } })());
  check('file：拼多段路径', storageApi.file('flows', 'a.json') === join(root, 'flows', 'a.json'));
}

console.log('\n2. ensureDir / writeFile / readFile');
{
  const dir = storageApi.locate('nested/dir');
  const ensured = await storageApi.ensureDir(dir);
  check('ensureDir 建目录并返回绝对路径', ensured === dir && existsSync(dir));
  const written = await storageApi.writeFile('deep/a.txt', 'hello', 'utf8');
  check('writeFile 自动建父目录并返回路径', written === join(root, 'deep/a.txt') && existsSync(written));
  check('readFile 读出写入内容', (await storageApi.readFile('deep/a.txt', 'utf8')) === 'hello');
  const buf = await storageApi.writeFile('bin.dat', Buffer.from([1, 2, 3]));
  check('writeFile 支持 Buffer 且返回路径', buf === join(root, 'bin.dat') && (await storageApi.readFile('bin.dat')).toString('hex') === '010203');
}

console.log('\n3. readJson / writeJson（原子替换）');
{
  check('readJson：文件不存在返回默认 null', (await storageApi.readJson('nope.json')) === null);
  check('readJson：可传自定义 fallback', (await storageApi.readJson('nope.json', { ok: false })).ok === false);
  const target = await storageApi.writeJson('cfg/prefs.json', { provider: 'p', model: 'm' });
  check('writeJson 写入并返回绝对路径', target === join(root, 'cfg/prefs.json') && existsSync(join(root, 'cfg/prefs.json')));
  const readBack = await storageApi.readJson('cfg/prefs.json');
  check('writeJson → readJson 往返一致', readBack.provider === 'p' && readBack.model === 'm');
  const raw = readFileSync(join(root, 'cfg/prefs.json'), 'utf8');
  check('writeJson 默认带缩进并以换行结尾', raw.includes('\n  "provider"') && raw.endsWith('\n'));
  await storageApi.writeJson('cfg/compact.json', { a: 1 }, { pretty: false });
  check('writeJson pretty=false 输出单行 JSON', readFileSync(join(root, 'cfg/compact.json'), 'utf8') === '{"a":1}\n');
  const leftovers = (await storageApi.listDir('cfg')).filter((name) => name.includes('.tmp-'));
  check('writeJson 原子替换后不残留 .tmp 文件', leftovers.length === 0, JSON.stringify(leftovers));
  await storageApi.writeFile('cfg/broken.json', '{not json', 'utf8');
  check('readJson：坏 JSON 返回 fallback 而不抛', (await storageApi.readJson('cfg/broken.json', 'bad')) === 'bad');
}

console.log('\n4. appendJsonl');
{
  const ok1 = await storageApi.appendJsonl('logs/audit.jsonl', { n: 1 });
  const ok2 = await storageApi.appendJsonl('logs/audit.jsonl', 'raw-line');
  const text = await storageApi.readFile('logs/audit.jsonl', 'utf8');
  check('appendJsonl 追加对象与字符串行', ok1 === true && ok2 === true && text === '{"n":1}\nraw-line\n', JSON.stringify(text));
  const absTarget = join(tmp, 'abs-audit.jsonl');
  const okAbs = await storageApi.appendJsonl(absTarget, { a: true });
  check('appendJsonl 接受绝对路径', okAbs === true && readFileSync(absTarget, 'utf8') === '{"a":true}\n');
  await storageApi.writeFile('blocker', 'file', 'utf8');
  const failed = await storageApi.appendJsonl('blocker/child.jsonl', { x: 1 });
  check('appendJsonl 写不进去返回 false 而不抛', failed === false);
}

console.log('\n5. listDir / stat / removeFile / removeTree');
{
  check('listDir：目录不存在返回空数组', (await storageApi.listDir('missing-dir')).length === 0);
  const names = (await storageApi.listDir('cfg')).sort();
  check('listDir 返回目录项', names.includes('prefs.json') && names.includes('compact.json'), JSON.stringify(names));
  const withTypes = await storageApi.listDir('cfg', { withFileTypes: true });
  check('listDir 支持 withFileTypes', withTypes.length > 0 && withTypes.every((ent) => typeof ent.isFile === 'function'));
  check('stat：缺失文件返回 null', (await storageApi.stat('no-such-file')) === null);
  const st = await storageApi.stat('deep/a.txt');
  check('stat：存在文件返回 fs.Stats', st !== null && st.isFile() === true && st.size === 5);
  const removedFile = await storageApi.removeFile('deep/a.txt');
  check('removeFile 删除文件', removedFile === true && existsSync(join(root, 'deep/a.txt')) === false);
  check('removeFile 删不存在的文件也返回 true（force 语义）', (await storageApi.removeFile('deep/ghost.txt')) === true);

  const victim = join(root, 'cached');
  mkdirSync(join(victim, 'sub'), { recursive: true });
  writeFileSync(join(victim, 'sub', 'x.txt'), 'x');
  const removed = await storageApi.removeTree(victim);
  check('removeTree 递归删除目录', removed === true && existsSync(victim) === false);
  const outside = join(tmp, 'outside');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'keep.txt'), 'keep');
  const refused = await storageApi.removeTree(outside, { withinRoot: true });
  check('removeTree withinRoot：越出根目录拒绝删除', refused === false && existsSync(join(outside, 'keep.txt')));
  const insideDir = join(root, 'inside-dir');
  mkdirSync(insideDir, { recursive: true });
  const allowed = await storageApi.removeTree(insideDir, { withinRoot: true });
  check('removeTree withinRoot：根目录内正常删除', allowed === true && existsSync(insideDir) === false);
}

console.log('\n6. imageCacheDir / qqImagesDir');
{
  check('imageCacheDir 落在 <root>/qq-images/<safeSessionId>',
    storageApi.imageCacheDir('qqbot-group-1') === join(root, 'qq-images', 'qqbot-group-1')
      && storageApi.imageCacheDir('qqbot-group-1') === join(storageApi.qqImagesDir(), 'qqbot-group-1'));
  const evil = storageApi.imageCacheDir('../../etc');
  check('imageCacheDir 对越界 sessionId 做 safeSessionId 净化',
    isInside(storageApi.qqImagesDir(), evil) === true && evil.includes('..') === false && evil.includes('sess-'),
    evil);
}

console.log('\n7. 默认单例与 session/workspace.js 旧导出兼容');
{
  check('默认 storage.root() 与 qqMsgRootSync() 同一根',
    storage.root() === qqMsgRootSync() && storageRoot() === qqMsgRootSync() && typeof storageSubdir === 'function' && typeof storageFile === 'function');
  check('workspace.js 旧导出仍可用且是同一实现',
    workspaceRoot === qqMsgRootSync && workspaceSafeSessionId === safeSessionId
      && workspaceImageCacheDir === imageCacheDir && workspaceIsInside === isInside);
  check('sessionWorkdir 使用同一 safeSessionId + 根',
    sessionWorkdir('qqbot-group-2') === join(qqMsgRootSync(), safeSessionId('qqbot-group-2')));
  check('isInside 边界：自身/子路径为真、兄弟前缀为假',
    isInside(root, root) === true && isInside(root, join(root, 'a/b')) === true
      && isInside(root, join(tmp, 'QQ_msg-evil/x')) === false);
  const probeDir = 'tmp-storage-self-test-' + String(process.pid) + '-' + String(Date.now());
  await writeStoreJson(probeDir + '/probe.json', { ok: true });
  const probeRead = await readStoreJson(probeDir + '/probe.json');
  check('默认单例便捷导出：writeJson/readJson 往返（落在默认 QQ_msg 根下）', probeRead !== null && probeRead.ok === true);
  const appended = await appendStoreJsonl(probeDir + '/probe.jsonl', { line: 1 });
  const removed = await removeStoreTree(storage.file(probeDir), { withinRoot: true });
  check('默认单例便捷导出：appendJsonl / removeTree 可用且清理干净',
    appended === true && removed === true && existsSync(storage.file(probeDir)) === false);
}

rmSync(tmp, { recursive: true, force: true });
console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
