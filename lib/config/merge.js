// 配置合并/还原工具：volatile 引用还原、深合并、schema 废弃键清理。
import { Config } from './schema.js';
import { describeError } from '../shared/errors.js';

// cordis 的配置引用标记（cosmokit 的共享 symbol），用于把 volatile 字段还原成普通值。
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');
const isVolatileRef = (value) => typeof value === 'object' && value !== null && VOLATILE_WRITE in value;

/** 把（可能含 volatile 引用的）已解析配置还原成普通对象。 */
export function plainConfig(value) {
  if (isVolatileRef(value)) return plainConfig(value.get());
  if (Array.isArray(value)) return value.map(plainConfig);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = plainConfig(value[key]);
    return out;
  }
  return value;
}

/** 只递归合并普通对象；数组/标量直接覆盖 */
export function mergeConfig(base, override) {
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  if (override === null || typeof override !== 'object' || Array.isArray(override)) return override === undefined ? out : override;
  for (const key of Object.keys(override)) {
    const value = override[key];
    if (value === undefined) continue;
    const current = out[key];
    if (current !== null && typeof current === 'object' && !Array.isArray(current)
      && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = mergeConfig(current, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * 找出 patch 层里 schema 不认识的键（版本升级删掉的旧字段就长这样）。
 *
 * 只报最浅的一层：整段不认识的子树报一次就够，删掉父键下面自然全没了。
 * 数组、以及没有 dict 的 schema 节点都算叶子——里面的内容由用户决定，不检查。
 *
 * 返回「路径数组」而不是点号字符串：配置键名本身可能带点（如 'a.b'），
 * 用点号拼路径再拆回来会删错键——字面键 'a.b' 会被当成 a 下面的 b。
 *
 * @param {Record<string, any>} raw patch 层里的显式配置
 * @param {object} [schema] 默认用本插件的 Config
 * @returns {string[][]} 每个元素是一条键路径，例如 ['proactive', 'judgeProvider']
 */
export function staleConfigPaths(raw, schema) {
  const root = schema === undefined || schema === null ? Config : schema;
  const out = [];
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return out;
  // !!js 表达式（DSH 配置里允许的 js-yaml 标签）解析出来是类实例，不是配置子树。
  // 不跳过的话 cleanup 会把它当成「未知子键」整段删掉，用户的表达式被静默换回默认值。
  const isOpaque = (value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return true;
    if (Object.getOwnPropertySymbols(value).length > 0) return true;
    return Object.prototype.hasOwnProperty.call(value, '__jsExpr');
  };
  const walk = (value, node, trail) => {
    // 未知键：哪怕值是 null 也算残留（以前 null/undefined 直接 return，这类脏键永远清不掉）。
    if (node === undefined || node === null) { out.push(trail); return; }
    if (value === null || value === undefined) return;
    if (isOpaque(value) === true) return;
    if (node.dict === undefined || node.dict === null) return;
    if (typeof value !== 'object' || Array.isArray(value)) return;
    for (const key of Object.keys(value)) {
      // DSH 把 !!js 表达式存成 { __jsExpr: ... } 这种带下划线前缀的包装键，不是配置子键。
      if (key.startsWith('__') === true) continue;
      const child = Object.prototype.hasOwnProperty.call(node.dict, key) ? node.dict[key] : undefined;
      walk(value[key], child, trail.concat(key));
    }
  };
  walk(raw, root, []);
  return out;
}



export { describeError };
