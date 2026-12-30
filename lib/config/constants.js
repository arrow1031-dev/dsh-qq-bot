// 配置模块公共常量：JSON 模板后缀与 lib 根目录。
// lib/config/* 在子目录里，扫描 *-conf.json / *-set.json 时必须回到 lib 根（与拆分前 HERE 同口径）。
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 默认值模板的后缀：<名字>-conf.json。 */
export const CONF_SUFFIX = '-conf.json';
/** 设置页模板的后缀：<名字>-set.json。 */
export const SET_SUFFIX = '-set.json';

/** lib 根目录（config.js 拆到 lib/config/ 后仍按 lib 根发现核心/工具/阀门 JSON）。 */
export const LIB_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
