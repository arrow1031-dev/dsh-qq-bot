// config 门面：保持 lib/config.js 的全部既有导出（旧 import 路径不变）。
export { CONF_SUFFIX, SET_SUFFIX } from './constants.js';
export {
  DEFAULTS, CORE_DEFAULT_FIELDS, Config, SETTINGS_TABS, SETTINGS_SEARCH_ORDER,
  SETTINGS_SOURCES, SETTINGS_FIELDS, DEFAULTS_SOURCES,
} from './schema.js';
export { plainConfig, mergeConfig, staleConfigPaths, describeError } from './merge.js';
