/**
 * StorageService（P2-2）：QQ_msg 根路径的唯一归属与统一文件读写入口。
 *
 * 以前每个模块各自 `join(qqMsgRootSync(), ...)` 并直接 import node:fs：
 * 路径拼法、审计 jsonl 追加、图片缓存目录、清目录越界复核散在 10+ 个文件里，
 * qqMsgRootSync 还被一路透传进 gateway 服务与 tools/defs。
 *
 * 现在统一走这里：
 *   - 根路径解析与模块级缓存（resolveDocumentsDir / qqMsgRootSync）；
 *   - safeSessionId / isInside 安全边界（session/workspace.js 继续 re-export，旧导入不变）；
 *   - subdir(name) / file(...parts) 声明相对路径，不自己拼 QQ_msg；
 *   - readJson / writeJson（临时文件 + rename 原子替换）/ appendJsonl / ensureDir /
 *     removeTree / listDir / stat 等文件操作；
 *   - imageCacheDir(sessionId)（<root>/qq-images/<safeId>）。
 *
 * `createStorage({ rootSync })` 可注入自定义根目录便于单测；`storage` 是绑定默认根的
 * 单例，供没有注入 storage 的旧调用方与单测（只传 qqMsgRootSync）兜底。
 */
import { execFileSync } from 'node:child_process';
import { promises as fsPromises, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';

let qqMsgRootValue = null;

/** 复刻 @deepseek-ai/dsh-api-workspace-controller 的 Documents 解析；失败回退 <home>/Documents。 */
export function resolveDocumentsDir() {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath([Environment+SpecialFolder]::MyDocuments, [Environment+SpecialFolderOption]::DoNotVerify)"],
        { encoding: 'utf8', timeout: 15000, windowsHide: true });
      const dir = out.replace(/[\r\n]+$/, '').trim();
      if (dir !== '') return dir;
    } else if (process.platform === 'darwin') {
      const out = execFileSync('osascript', ['-e', 'POSIX path of (path to documents folder from user domain without folder creation)'],
        { encoding: 'utf8', timeout: 15000 });
      const dir = out.replace(/[\r\n]+$/, '').trim();
      if (dir !== '') return dir;
    } else {
      const out = execFileSync('xdg-user-dir', ['DOCUMENTS'], { encoding: 'utf8', timeout: 10000 });
      const dir = out.replace(/[\r\n]+$/, '').trim();
      if (dir !== '') return dir;
    }
  } catch (error) { /* 平台命令不可用则走回退 */ }
  return join(homedir(), 'Documents');
}

/** QQ_msg 根目录（进程内解析一次即缓存；目录不可建时不阻塞插件）。 */
export function qqMsgRootSync() {
  if (qqMsgRootValue !== null) return qqMsgRootValue;
  const root = join(resolveDocumentsDir(), 'deepseek-harness', 'QQ_msg');
  try { mkdirSync(root, { recursive: true }); } catch { /* 目录不可建时不阻塞插件 */ }
  qqMsgRootValue = root;
  return root;
}

const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * 会话 id → 安全文件名。
 * 协议帧里的 group_id / user_id 是外部输入，直接拼路径会越界
 * （`join(root, 'qqbot-group-/../../../evil')` 会跑出 QQ_msg），而本插件拿会话 id 当工作区、
 * 当识图临时目录，回合结束还会递归删除那个临时目录——所以这里必须收口。
 */
export function safeSessionId(sessionId) {
  const raw = String(sessionId === undefined || sessionId === null ? '' : sessionId);
  // '.' / '..' / 含 '..' 的写法能通过字符白名单，但拼进路径就是上级目录——
  // 而识图临时目录在回合结束会被递归删除。今天靠调用方都带 'qqbot-' 前缀挡着，
  // 这里自己收口，不依赖下一个调用方记得加前缀。
  if (SESSION_ID_RE.test(raw) && raw !== '.' && raw !== '..' && raw.includes('..') !== true) return raw;
  return 'sess-' + createHash('sha1').update(raw).digest('hex').slice(0, 12);
}

/** target 是否落在 base 之内（删除、写入前复核，防越界）。 */
export function isInside(base, target) {
  const root = resolve(String(base));
  const full = resolve(String(target));
  return full === root || full.startsWith(root + sep);
}

/** 识图临时目录（回合结束会递归删除它，路径必须受限）。 */
export function imageCacheDir(sessionId) {
  return join(qqMsgRootSync(), 'qq-images', safeSessionId(sessionId));
}

/**
 * @typedef {object} Storage
 * @property {() => string} root
 * @property {() => string} rootSync root 的别名（与 qqMsgRootSync 同一口径）
 * @property {(file?: string) => string} locate 绝对路径原样归一回；相对路径挂到 QQ_msg 根下
 * @property {(name: string) => string} subdir 取 QQ_msg 下的子目录（越界抛错）
 * @property {(...parts: string[]) => string} file 拼 QQ_msg 下的路径（不自动建目录）
 * @property {(dir: string) => Promise<string>} ensureDir
 * @property {(file: string, encoding?: string) => Promise<any>} readFile
 * @property {(file: string, data: any, encoding?: string) => Promise<string>} writeFile
 * @property {(file: string, fallback?: any) => Promise<any>} readJson
 * @property {(file: string, value: any, options?: { pretty?: boolean }) => Promise<string>} writeJson
 * @property {(file: string, value: any) => Promise<boolean>} appendJsonl
 * @property {(dir: string, options?: any) => Promise<any[]>} listDir
 * @property {(file: string) => Promise<any>} stat
 * @property {(target: string, options?: { withinRoot?: boolean, recursive?: boolean, force?: boolean }) => Promise<boolean>} removeTree
 * @property {(file: string) => Promise<boolean>} removeFile
 * @property {(sessionId: string) => string} imageCacheDir
 * @property {() => string} qqImagesDir
 * @property {(base: string, target: string) => boolean} isInside
 */

/**
 * 构造 Storage 实例。
 * @param {{ rootSync?: () => string, log?: (line: string) => void }} [options]
 * @returns {Storage}
 */
export function createStorage(options) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const rootSync = (typeof opts.rootSync === 'function') ? opts.rootSync : qqMsgRootSync;
  const log = (typeof opts.log === 'function') ? opts.log : () => {};

  function root() {
    return String(rootSync());
  }

  /** 绝对路径原样（归一化）；相对路径挂到 QQ_msg 根下。 */
  function locate(file) {
    const raw = String(file === undefined || file === null ? '' : file);
    if (raw === '') return root();
    return isAbsolute(raw) ? resolve(raw) : join(root(), raw);
  }

  /** QQ_msg 下的子目录：越出根目录直接拒绝（不靠调用方记得检查）。 */
  function subdir(name) {
    const rel = String(name === undefined || name === null ? '' : name).replace(/^[\\/]+/, '');
    const full = resolve(root(), rel);
    if (isInside(root(), full) !== true) throw new Error('存储子目录越界：' + rel);
    return full;
  }

  function file(...parts) {
    return join(root(), ...parts.map((part) => String(part)));
  }

  async function ensureDir(dir) {
    const target = locate(dir);
    await fsPromises.mkdir(target, { recursive: true });
    return target;
  }

  async function readFile(filePath, encoding) {
    return encoding === undefined ? fsPromises.readFile(locate(filePath)) : fsPromises.readFile(locate(filePath), encoding);
  }

  async function writeFile(filePath, data, encoding) {
    const target = locate(filePath);
    await fsPromises.mkdir(dirname(target), { recursive: true });
    if (encoding === undefined) await fsPromises.writeFile(target, data);
    else await fsPromises.writeFile(target, data, encoding);
    return target;
  }

  async function readJson(filePath, fallback = null) {
    try {
      const raw = await fsPromises.readFile(locate(filePath), 'utf8');
      if (raw.trim() === '') return fallback;
      return JSON.parse(raw);
    } catch { return fallback; }
  }

  /** 写 JSON：先写同目录临时文件再 rename，避免写一半留下坏文件。 */
  async function writeJson(filePath, value, writeOptions) {
    const pretty = !(writeOptions !== null && typeof writeOptions === 'object' && writeOptions.pretty === false);
    const target = locate(filePath);
    const text = JSON.stringify(value, null, pretty ? 2 : 0) + '\n';
    await fsPromises.mkdir(dirname(target), { recursive: true });
    const tmp = target + '.tmp-' + String(process.pid) + '-' + Math.random().toString(36).slice(2, 8);
    try {
      await fsPromises.writeFile(tmp, text, 'utf8');
      await fsPromises.rename(tmp, target);
    } catch (error) {
      try { await fsPromises.rm(tmp, { force: true }); } catch { /* 清理失败不掩盖原错 */ }
      throw error;
    }
    return target;
  }

  /** 追加一行 jsonl（value 为字符串时原样追加）；失败只记日志、返回 false，不抛。 */
  async function appendJsonl(filePath, value) {
    const target = locate(filePath);
    const line = (typeof value === 'string') ? value : JSON.stringify(value);
    try {
      await fsPromises.mkdir(dirname(target), { recursive: true });
      await fsPromises.appendFile(target, line + '\n', 'utf8');
      return true;
    } catch (error) {
      log('审计/日志追加失败（忽略）：' + String(error && error.message ? error.message : error));
      return false;
    }
  }

  async function listDir(dir, listOptions) {
    try {
      return listOptions === undefined
        ? await fsPromises.readdir(locate(dir))
        : await fsPromises.readdir(locate(dir), listOptions);
    } catch { return []; }
  }

  async function stat(filePath) {
    try { return await fsPromises.stat(locate(filePath)); } catch { return null; }
  }

  /** 递归删除（默认 force + recursive）；withinRoot=true 时越出 QQ_msg 根直接拒绝。 */
  async function removeTree(target, removeOptions) {
    const ro = (removeOptions !== null && typeof removeOptions === 'object') ? removeOptions : {};
    const abs = locate(target);
    if (ro.withinRoot === true && isInside(root(), abs) !== true) return false;
    await fsPromises.rm(abs, { recursive: ro.recursive !== false, force: ro.force !== false });
    return true;
  }

  async function removeFile(filePath) {
    try {
      await fsPromises.rm(locate(filePath), { force: true });
      return true;
    } catch { return false; }
  }

  function imageCacheDirOf(sessionId) {
    return join(root(), 'qq-images', safeSessionId(sessionId));
  }

  function qqImagesDir() {
    return join(root(), 'qq-images');
  }

  return Object.freeze({
    root, rootSync: root, locate, subdir, file, ensureDir, readFile, writeFile, readJson, writeJson,
    appendJsonl, listDir, stat, removeTree, removeFile, imageCacheDir: imageCacheDirOf,
    qqImagesDir, isInside,
  });
}

/** 绑定默认根（qqMsgRootSync）的 Storage 单例。 */
export const storage = createStorage();

export const storageRoot = () => storage.root();
export const storageSubdir = (name) => storage.subdir(name);
export const storageFile = (...parts) => storage.file(...parts);
export const subdir = (name) => storage.subdir(name);
export const ensureDir = (dir) => storage.ensureDir(dir);
export const readJson = (filePath, fallback) => storage.readJson(filePath, fallback);
export const writeJson = (filePath, value, writeOptions) => storage.writeJson(filePath, value, writeOptions);
export const appendJsonl = (filePath, value) => storage.appendJsonl(filePath, value);
export const removeTree = (target, removeOptions) => storage.removeTree(target, removeOptions);
export const ensureStorageDir = (dir) => storage.ensureDir(dir);
export const readStorageJson = (filePath, fallback) => storage.readJson(filePath, fallback);
export const writeStorageJson = (filePath, value, writeOptions) => storage.writeJson(filePath, value, writeOptions);
export const appendStorageJsonl = (filePath, value) => storage.appendJsonl(filePath, value);
export const writeStorageFile = (filePath, data, encoding) => storage.writeFile(filePath, data, encoding);
export const readStorageFile = (filePath, encoding) => storage.readFile(filePath, encoding);
export const removeStorageTree = (target, removeOptions) => storage.removeTree(target, removeOptions);
export const storageImageCacheDir = (sessionId) => storage.imageCacheDir(sessionId);
