// 默认值（*-conf.json）与所有者目录（*-set.json）的自动发现。
// 只搬不改：路径仍相对 lib 根（constants.LIB_ROOT），加载期护栏在 schema.js 统一执行。
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CONF_SUFFIX, SET_SUFFIX, LIB_ROOT } from './constants.js';

export { CONF_SUFFIX, SET_SUFFIX };

const HERE = LIB_ROOT;

function listJsonFiles(dir, suffix) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch (error) { return []; }
  const out = [];
  for (const entry of entries) {
    if (entry.isFile() !== true) continue;
    if (entry.name.endsWith(suffix) !== true) continue;
    out.push(join(dir, entry.name));
  }
  return out.sort();
}

function readDefaultsFile(fullPath, label) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
  } catch (error) {
    throw new Error('默认配置 JSON 读取/解析失败：' + label + '（' + String(error && error.message ? error.message : error) + '）');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('默认配置 JSON 必须是对象：' + label);
  }
  const group = typeof parsed.group === 'string' ? parsed.group.trim() : '';
  if (group === '') {
    throw new Error('默认配置 JSON 缺少 group 字段（要写配置树里的键，如 webSearch）：' + label);
  }
  const defaults = parsed.defaults;
  if (defaults === null || typeof defaults !== 'object' || Array.isArray(defaults)) {
    throw new Error('默认配置 JSON 的 defaults 必须是对象：' + label);
  }
  return { group, defaults, file: label };
}

/** 遍历 tools/*.json 与 valve/<阀门>/*.json，按文件里声明的 group 组装成默认值表。 */
function discoverDefaults() {
  const targets = [];
  // 核心配置文件放在 lib 根：使用内部组名 __core__，最终会展开到顶层而不形成 DEFAULTS.__core__。
  for (const full of listJsonFiles(HERE, CONF_SUFFIX)) {
    targets.push([full, full.slice(HERE.length + 1).split('\\').join('/')]);
  }
  for (const full of listJsonFiles(join(HERE, 'tools'), CONF_SUFFIX)) {
    targets.push([full, full.slice(HERE.length + 1).split('\\').join('/')]);
  }
  let valveEntries = [];
  try { valveEntries = readdirSync(join(HERE, 'valve'), { withFileTypes: true }); } catch (error) { valveEntries = []; }
  valveEntries.sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
  for (const entry of valveEntries) {
    if (entry.isDirectory() !== true) continue;
    for (const full of listJsonFiles(join(HERE, 'valve', entry.name), CONF_SUFFIX)) {
      targets.push([full, full.slice(HERE.length + 1).split('\\').join('/')]);
    }
  }
  const byGroup = new Map();
  const sources = [];
  for (const [full, label] of targets) {
    const found = readDefaultsFile(full, label);
    const previous = byGroup.get(found.group);
    if (previous !== undefined) {
      throw new Error('默认配置组重复：' + found.group + ' 同时出现在 ' + previous.file + ' 与 ' + label);
    }
    byGroup.set(found.group, found);
    sources.push(Object.freeze({ group: found.group, file: label }));
  }
  return { byGroup, sources };
}


export function eachOwnerDir() {
  const dirs = [HERE, join(HERE, 'tools')];
  let valveEntries = [];
  try { valveEntries = readdirSync(join(HERE, 'valve'), { withFileTypes: true }); } catch (error) { valveEntries = []; }
  valveEntries.sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
  for (const entry of valveEntries) {
    if (entry.isDirectory() === true) dirs.push(join(HERE, 'valve', entry.name));
  }
  return dirs;
}

export function listOwnerFiles(suffix) {
  const targets = [];
  for (const dir of eachOwnerDir()) {
    for (const full of listJsonFiles(dir, suffix)) {
      targets.push([full, full.slice(HERE.length + 1).split('\\').join('/')]);
    }
  }
  return targets;
}


export { listJsonFiles, readDefaultsFile, discoverDefaults };
