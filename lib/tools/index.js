// 工具模块门面（P1-5 拆分后只做 re-export，旧导出/旧 import 路径保持不变）。
// 具体实现：runtime.js（公共前置）、registry.js（createTools 编排）、defs/*.js（各工具定义）。
export { createTools } from './registry.js';
export { resolveDrawTarget, buildStickerSendFrames, sanitizeToolValue, resolveSendImagePath } from './runtime.js';
