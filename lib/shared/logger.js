/**
 * 统一日志出口：生产代码注入 logger（不直接写 console），测试可换 sink。
 * 默认输出格式与原插件一致：`[dsh-qq-bot] <line>`（console.log / console.error）。
 */
export const DEFAULT_LOG_TAG = '[dsh-qq-bot]';

/**
 * @param {{ tag?: string, sink?: (line: string) => void }} [options]
 * @returns {{ tag: string, log: (line: any) => void, error: (line: any) => void, raw: (line: any) => void, append: (line: any) => void, child: (subTag: string) => any }}
 */
export function createLogger(options) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const tag = (typeof opts.tag === 'string' && opts.tag !== '') ? opts.tag : DEFAULT_LOG_TAG;
  const sink = (typeof opts.sink === 'function') ? opts.sink : null;
  const make = (currentTag) => {
    const write = (line, useError) => {
      const text = (typeof line === 'string') ? line : String(line);
      const formatted = text.startsWith(currentTag) ? text : (currentTag + ' ' + text);
      if (sink !== null) { sink(formatted); return; }
      if (useError === true) console.error(formatted);
      else console.log(formatted);
    };
    return {
      tag: currentTag,
      log: (line) => write(line, false),
      error: (line) => write(line, true),
      raw: (line) => {
        const text = (typeof line === 'string') ? line : String(line);
        if (sink !== null) { sink(text); return; }
        console.log(text);
      },
      /** 与旧代码 `console.log(TAG + line)` 同口径（不自动补空格）。 */
      append: (line) => {
        const text = currentTag + ((typeof line === 'string') ? line : String(line));
        if (sink !== null) { sink(text); return; }
        console.log(text);
      },
      child: (subTag) => make(currentTag + String(subTag === undefined || subTag === null ? '' : subTag)),
    };
  };
  return make(tag);
}
