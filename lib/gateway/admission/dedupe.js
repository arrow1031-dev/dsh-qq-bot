/**
 * 准入 stage 1：入站去重（消息幂等）。
 * 去重放在最前面：重投消息先被计入 skipped + duplicates，不进后续准入。
 */
export function createDedupeStage(deps) {
  const { getState } = deps;
  return async function dedupeStage(_rt, input) {
    const frame = input.frame;
    const frameId = (frame.message_id === undefined || frame.message_id === null) ? '' : String(frame.message_id).trim();
    if (frameId !== '' && getState().msgIds.hit(frameId) === true) {
      getState().stats.skipped += 1;
      getState().stats.duplicates += 1;
      return 'skip';
    }
    return 'continue';
  };
}
