// 配置模块门面（拆分后只做 re-export，旧 import 路径与全部导出保持不变）。
// 具体实现：lib/config/{constants,discover,templates,schema,merge}.js；
// 加载期护栏（group 重复、未知 group、JSON↔schema 叶子双向一致、设置页路径/标签页校验）仍在 import 时执行。
export {
  CONF_SUFFIX, SET_SUFFIX,
  SETTINGS_SOURCES, SETTINGS_FIELDS, DEFAULTS_SOURCES,
  CORE_DEFAULT_FIELDS, Config, DEFAULTS, SETTINGS_TABS, SETTINGS_SEARCH_ORDER,
  plainConfig, mergeConfig, staleConfigPaths, describeError,
} from './config/index.js';
