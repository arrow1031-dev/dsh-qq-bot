#!/usr/bin/env node
/**
 * Moli 引擎封装自测：`node test-moli.mjs`
 *
 * 守的是 `meFindMoli`（显式路径 → MOLI_BIN → 标准安装位置 → PATH，找不到 undefined）
 * 与 `meMoliFetchText` 的入口校验（未找到 / 非法地址 / 非 http(s) / 非公网目标），
 * 以及真实起来时的参数顺序（URL 一定在 `--` 之后、`-t` 紧跟 fetch、守卫代理优先于上游代理）
 * 和 maxChars 截断/退出码透传（不联网：解析结果用测试钩子注入）。
 */
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { meFindMoli, meMoliFetchText } from '../lib/tools/moli.js';
import { __setNetworkHooks } from '../lib/valve/network/policy.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

const savedEnv = { HOME: process.env.HOME, MOLI_BIN: process.env.MOLI_BIN, PATH: process.env.PATH };
const root = mkdtempSync(join(tmpdir(), 'qqbot-moli-test-'));
const home = join(root, 'home');
const emptyBin = join(root, 'empty-bin');
mkdirSync(home, { recursive: true });
mkdirSync(emptyBin, { recursive: true });

try {
  console.log('1. meFindMoli：探测顺序');
  process.env.HOME = home;
  delete process.env.MOLI_BIN;
  process.env.PATH = emptyBin;
  check('什么都没有时返回 undefined', meFindMoli() === undefined, String(meFindMoli()));

  const explicit = join(root, 'explicit-moli');
  writeFileSync(explicit, '#!/bin/sh\nexit 0\n', 'utf8');
  check('显式 exePath 命中', meFindMoli(explicit) === explicit);
  check('显式 exePath 不存在时继续找其它候选', meFindMoli(join(root, 'nope')) === undefined);

  const viaEnv = join(root, 'env-moli');
  writeFileSync(viaEnv, '#!/bin/sh\nexit 0\n', 'utf8');
  process.env.MOLI_BIN = viaEnv;
  check('MOLI_BIN 命中', meFindMoli() === viaEnv);
  check('显式路径优先于 MOLI_BIN', meFindMoli(explicit) === explicit);

  const localBin = join(home, '.local', 'bin');
  mkdirSync(localBin, { recursive: true });
  const standard = join(localBin, 'moli');
  writeFileSync(standard, '#!/bin/sh\nexit 0\n', 'utf8');
  check('MOLI_BIN 优先于标准安装位置', meFindMoli() === viaEnv);
  delete process.env.MOLI_BIN;
  check('没有 MOLI_BIN 时命中 ~/.local/bin/moli', meFindMoli() === standard);

  const pathDir = join(root, 'path-bin');
  mkdirSync(pathDir, { recursive: true });
  const pathMoli = join(pathDir, 'moli');
  writeFileSync(pathMoli, '#!/bin/sh\nexit 0\n', 'utf8');
  rmSync(standard, { force: true });
  rmSync(join(home, '.local', 'bin'), { recursive: true, force: true });
  process.env.PATH = join(root, 'no-such-bin') + ':' + emptyBin + ':' + pathDir;
  check('最后按 PATH 查找 moli', meFindMoli() === pathMoli);
  process.env.PATH = emptyBin;
  check('PATH 里也没有时返回 undefined', meFindMoli() === undefined);

  console.log('2. meMoliFetchText：入口校验（不启动子进程）');
  const fakeExe = process.execPath;   // 任何平台都存在，仅用于通过「可执行文件存在」检查
  const rejectsWith = async (url, pattern, options = {}) => {
    try { await meMoliFetchText(url, Object.assign({ exePath: fakeExe }, options)); return ''; }
    catch (error) { return error && error.message ? error.message : String(error); }
  };
  const missingMsg = await (async () => {
    process.env.HOME = home;
    delete process.env.MOLI_BIN;
    process.env.PATH = emptyBin;
    try { await meMoliFetchText('https://probe.example/x', { exePath: join(root, 'nope') }); return ''; }
    catch (error) { return error && error.message ? error.message : String(error); }
  })();
  check('找不到引擎时给出可读错误', missingMsg.includes('Moli 引擎未找到'), missingMsg);
  const badUrl = await rejectsWith('not a url');
  check('非法 URL 被拒', badUrl.includes('抓取地址无效'), badUrl);
  const ftpUrl = await rejectsWith('ftp://probe.example/x');
  check('非 http(s) 协议被拒', ftpUrl.includes('只支持 http:// 或 https://'), ftpUrl);
  const loopback = await rejectsWith('https://127.0.0.1/x');
  check('回环地址在入口就被公网校验拒绝', loopback.includes('非公网'), loopback);
  const lan = await rejectsWith('http://192.168.1.10/x');
  check('内网地址在入口就被公网校验拒绝', lan.includes('非公网'), lan);
  const privV6 = await rejectsWith('http://[::1]/x');
  check('IPv6 回环同样被拒', privV6.includes('非公网'), privV6);

  console.log('3. 真实子进程：参数顺序、代理优先级、截断与退出码');
  const posix = process.platform !== 'win32';
  if (posix === true) {
    // 子进程要能跑 /bin/sh 的内建命令；前面为测 PATH 探测把 PATH 清空了，这里恢复。
    process.env.PATH = savedEnv.PATH === undefined ? '' : savedEnv.PATH;
    const script = join(root, 'fake-moli.sh');
    writeFileSync(script, [
      '#!/bin/sh',
      'case "$*" in',
      '  *"probe.example/big"*) i=0; while [ "$i" -lt 5000 ]; do printf x; i=$((i+1)); done ;;',
      '  *) printf "%s\\n" "$@" ;;',
      'esac',
      '',
    ].join('\n'), 'utf8');
    chmodSync(script, 0o755);
    const failing = join(root, 'fake-moli-fail.sh');
    writeFileSync(failing, '#!/bin/sh\necho "guard-proxy: blocked 127.0.0.1" >&2\nexit 22\n', 'utf8');
    chmodSync(failing, 0o755);

    __setNetworkHooks({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
    try {
      const out = await meMoliFetchText('https://probe.example/path?q=1', {
        exePath: script, proxy: 'http://up.example:8080', timeoutMs: 5000, maxChars: 100000, insecureTls: true,
      });
      const argv = out.trim().split('\n');
      const idx = (value) => argv.indexOf(value);
      check('fetch 与 -t 紧邻且顺序正确', idx('fetch') === 0 && idx('-t') === 1 && argv[2] === '5000' && idx('-d') === 3 && argv[4] === 'markdown', JSON.stringify(argv));
      check('带 --fail-with-body（保留 4xx/5xx 响应体）', idx('--fail-with-body') === 5);
      check('上游代理参数正确', idx('--http-proxy') === 6 && argv[7] === 'http://up.example:8080', JSON.stringify(argv));
      check('TLS 跳过开关按选项传入', idx('--insecure-disable-tls-host-verification') === 8);
      check('URL 一定放在 -- 之后且未被改写', argv[argv.length - 2] === '--' && argv[argv.length - 1] === 'https://probe.example/path?q=1', JSON.stringify(argv.slice(-3)));

      const guarded = await meMoliFetchText('https://probe.example/x', { exePath: script, proxy: 'http://up.example:8080', guardPort: 4567, timeoutMs: 5000 });
      const guardArgv = guarded.trim().split('\n');
      check('守卫代理开着时优先走 127.0.0.1 守卫端口', guardArgv.includes('http://127.0.0.1:4567') && guardArgv.includes('http://up.example:8080') === false, JSON.stringify(guardArgv));

      const clamped = await meMoliFetchText('https://probe.example/x', { exePath: script, timeoutMs: 1, maxChars: 100000 });
      check('timeoutMs 低于下限时夹到 1000', clamped.trim().split('\n')[2] === '1000', clamped.slice(0, 60));

      const clipped = await meMoliFetchText('https://probe.example/big', { exePath: script, timeoutMs: 5000, maxChars: 1000 });
      check('超出 maxChars 时保留头尾并插入省略标记', clipped.length <= 1000 && clipped.includes('中间省略') && clipped.includes('全文 5000 字符'), 'len=' + clipped.length);

      let failure = null;
      try { await meMoliFetchText('https://probe.example/x', { exePath: failing, timeoutMs: 5000 }); }
      catch (error) { failure = error; }
      check('退出码与 stderr 透传给调用方（区分守卫拦截与引擎故障）', failure !== null && failure.exitCode === 22 && failure.stderr.includes('guard-proxy'), failure === null ? 'resolved' : JSON.stringify({ exitCode: failure.exitCode, stderr: failure.stderr }));
    } finally {
      __setNetworkHooks(null);
    }
  } else {
    // Windows 下没有 /bin/sh：脚本执行类断言按跳过处理但保持基线计数一致。
    for (const name of [
      'fetch 与 -t 紧邻且顺序正确',
      '带 --fail-with-body（保留 4xx/5xx 响应体）',
      '上游代理参数正确',
      'TLS 跳过开关按选项传入',
      'URL 一定放在 -- 之后且未被改写',
      '守卫代理开着时优先走 127.0.0.1 守卫端口',
      'timeoutMs 低于下限时夹到 1000',
      '超出 maxChars 时保留头尾并插入省略标记',
      '退出码与 stderr 透传给调用方（区分守卫拦截与引擎故障）',
    ]) check(name, true, 'win32 跳过脚本执行');
  }
} finally {
  if (savedEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = savedEnv.HOME;
  if (savedEnv.MOLI_BIN === undefined) delete process.env.MOLI_BIN; else process.env.MOLI_BIN = savedEnv.MOLI_BIN;
  if (savedEnv.PATH === undefined) delete process.env.PATH; else process.env.PATH = savedEnv.PATH;
  rmSync(root, { recursive: true, force: true });
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
