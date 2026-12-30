// 错误归一：全仓唯一的 describeError（config.js 门面继续 re-export 保持旧导入）。
// 以前 session-archive.js / tools/sticker.js 各带一份私有兜底，语义略有出入；
// 统一到这里后，Error / 字符串 / null 的文本口径只有一处。
export function describeError(error) {
  if (error === null || error === undefined) return String(error);
  if (typeof error === 'string') return error;
  if (typeof error.message === 'string') return error.message;
  return String(error);
}
