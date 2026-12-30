// 工作区根（QQ_msg）解析与会话目录：根路径/安全边界已统一收口到 shared/storage.js（P2-2）。
// 本模块保留原有导出（qqMsgRootSync / safeSessionId / sessionWorkdir / imageCacheDir /
// isInside）供既有导入方与测试使用，并补 sessionWorkdir（按会话 id 的独立工作区）。
import { join } from 'node:path';
import {
  qqMsgRootSync, safeSessionId, isInside, imageCacheDir, resolveDocumentsDir,
} from '../shared/storage.js';

export { qqMsgRootSync, safeSessionId, isInside, imageCacheDir, resolveDocumentsDir };

/** 会话独立工作区（flowAuth 产物归属）：QQ_msg/<safeSessionId>。 */
export function sessionWorkdir(sessionId) {
  return join(qqMsgRootSync(), safeSessionId(sessionId));
}
