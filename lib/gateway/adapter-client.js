/**
 * AdapterClient（P2-2）：插件侧与协议适配器进程通信的唯一封装。
 *
 * 以前内部模块各自拿着 callAdapterAction / writeToAdapter 闭包并手写动作名字符串
 * （'get_msg' / 'get_login_info' / 'upload_private_file' ...，散在 7 个文件 11 处）。
 * 现在：
 *   - 写帧：sendFrame(frame)（同步「已接受」）、sendFrameAsync(frame, timeoutMs)（大帧等写完）；
 *   - 动作：call(action, params, timeoutMs) 泛用入口 + 语义化方法
 *     getMessage / getLoginInfo / getGroupMessageHistory / getFriendMessageHistory /
 *     getGroupMemberInfo / sendPrivateMessage / sendGroupMessage / deleteMessage /
 *     uploadPrivateFile / uploadGroupFile / uploadFile；
 *   - 入站帧订阅：onFrame(handler) 返回取消订阅函数，dispatchFrame(frame) 分发给订阅者。
 *
 * 帧契约与超时/回执语义保持原样：动作仍是 OneBot 风格 action 帧（{type:'action', action, params, echo}），
 * 由适配器翻译成各协议；具体协议差异不进插件。写帧/动作超时默认值沿用 adapter-supervision
 * （writeAsync 8000ms；call 12000ms，由调用方显式传的 timeoutMs 覆盖）。
 *
 * 单测/旧工厂只注入 callAdapterAction 等裸函数时，resolveAdapterClient 会按原样包成 client，
 * 协议线动作名不变，既有断言继续成立。
 */

/** 语义动作名 → 适配器线协议动作名（唯一一份映射）。 */
export const ADAPTER_ACTIONS = Object.freeze({
  getMessage: 'get_msg',
  getLoginInfo: 'get_login_info',
  getGroupMessageHistory: 'get_group_msg_history',
  getFriendMessageHistory: 'get_friend_msg_history',
  getGroupMemberInfo: 'get_group_member_info',
  sendPrivateMessage: 'send_private_msg',
  sendGroupMessage: 'send_group_msg',
  deleteMessage: 'delete_msg',
  uploadPrivateFile: 'upload_private_file',
  uploadGroupFile: 'upload_group_file',
});

/**
 * @param {{
 *   write?: (frame: any) => boolean,
 *   writeToAdapter?: (frame: any) => boolean,
 *   writeAsync?: (frame: any, timeoutMs?: number) => Promise<boolean> | boolean,
 *   writeToAdapterAsync?: (frame: any, timeoutMs?: number) => Promise<boolean> | boolean,
 *   call?: (action: string, params: any, timeoutMs?: number) => Promise<any>,
 *   callAdapterAction?: (action: string, params: any, timeoutMs?: number) => Promise<any>,
 * }} [deps]
 */
export function createAdapterClient(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const writeFn = (typeof d.write === 'function') ? d.write
    : (typeof d.writeToAdapter === 'function' ? d.writeToAdapter : null);
  const writeAsyncFn = (typeof d.writeAsync === 'function') ? d.writeAsync
    : (typeof d.writeToAdapterAsync === 'function' ? d.writeToAdapterAsync : null);
  const callFn = (typeof d.call === 'function') ? d.call
    : (typeof d.callAdapterAction === 'function' ? d.callAdapterAction : null);
  /** @type {Set<(frame: any) => void>} */
  const frameHandlers = new Set();

  /**
   * 写一帧（不等待真正写出）；true = 已被接受。
   * sendFrame(frame, { async: true, timeoutMs }) 等价于 sendFrameAsync(frame, timeoutMs)（返回 Promise）。
   */
  function sendFrame(frame, options) {
    if (options !== null && typeof options === 'object' && options.async === true) {
      return sendFrameAsync(frame, options.timeoutMs === undefined ? 8000 : options.timeoutMs);
    }
    if (writeFn === null) return false;
    try { return writeFn(frame) === true; } catch { return false; }
  }

  /** 异步写一帧（大帧等写完 / 背压超时按已接受）。 */
  function sendFrameAsync(frame, timeoutMs = 8000) {
    if (writeAsyncFn === null) return Promise.resolve(false);
    try { return Promise.resolve(writeAsyncFn(frame, timeoutMs)).then((ok) => ok === true, () => false); }
    catch { return Promise.resolve(false); }
  }

  /** 泛用动作调用：超时/失败语义完全沿用底层 callAdapterAction。 */
  function call(action, params, timeoutMs) {
    if (callFn === null) return Promise.resolve({ ok: false, error: '适配器动作通道未配置（缺少 callAdapterAction）' });
    return Promise.resolve().then(() => callFn(action, params, timeoutMs));
  }

  function actionOf(name) {
    return ADAPTER_ACTIONS[name];
  }

  function getMessage(params, timeoutMs = 8000) { return call(actionOf('getMessage'), params, timeoutMs); }
  function getLoginInfo(params = {}, timeoutMs = 8000) { return call(actionOf('getLoginInfo'), params === null || params === undefined ? {} : params, timeoutMs); }
  function getGroupMessageHistory(params, timeoutMs = 8000) { return call(actionOf('getGroupMessageHistory'), params, timeoutMs); }
  /** 别名：getGroupHistory（语义同 getGroupMessageHistory）。 */
  function getGroupHistory(params, timeoutMs = 8000) { return getGroupMessageHistory(params, timeoutMs); }
  function getFriendMessageHistory(params, timeoutMs = 8000) { return call(actionOf('getFriendMessageHistory'), params, timeoutMs); }
  /** kind = 'group' | 'private'（history-auth 的 buildHistoryRequest 产出）。 */
  function getMessageHistory(kind, params, timeoutMs = 8000) {
    return kind === 'private' ? getFriendMessageHistory(params, timeoutMs) : getGroupMessageHistory(params, timeoutMs);
  }
  function getGroupMemberInfo(params, timeoutMs) { return call(actionOf('getGroupMemberInfo'), params, timeoutMs); }
  function sendPrivateMessage(params, timeoutMs = 8000) { return call(actionOf('sendPrivateMessage'), params, timeoutMs); }
  function sendGroupMessage(params, timeoutMs = 8000) { return call(actionOf('sendGroupMessage'), params, timeoutMs); }
  function deleteMessage(params, timeoutMs = 8000) { return call(actionOf('deleteMessage'), params, timeoutMs); }
  function uploadPrivateFile(params, timeoutMs = 120000) { return call(actionOf('uploadPrivateFile'), params, timeoutMs); }
  function uploadGroupFile(params, timeoutMs = 120000) { return call(actionOf('uploadGroupFile'), params, timeoutMs); }
  /** 按目标类型上传（kind = 'group' | 'private'）。 */
  function uploadFile(kind, params, timeoutMs = 120000) {
    return kind === 'group' ? uploadGroupFile(params, timeoutMs) : uploadPrivateFile(params, timeoutMs);
  }

  /** 订阅入站帧（由 dispatchFrame 驱动）；返回取消订阅函数。 */
  function onFrame(handler) {
    if (typeof handler !== 'function') return () => {};
    frameHandlers.add(handler);
    return () => { frameHandlers.delete(handler); };
  }

  /** 把一帧分发给全部订阅者；单个订阅者抛错不影响其它订阅者。返回命中的订阅者数量。 */
  function dispatchFrame(frame) {
    let count = 0;
    for (const handler of [...frameHandlers]) {
      count += 1;
      try { handler(frame); } catch { /* 帧处理错误由上层统计/记日志 */ }
    }
    return count;
  }

  function handlerCount() {
    return frameHandlers.size;
  }

  return Object.freeze({
    sendFrame, sendFrameAsync, call,
    getMessage, getLoginInfo, getGroupMessageHistory, getGroupHistory, getFriendMessageHistory, getMessageHistory,
    getGroupMemberInfo, sendPrivateMessage, sendGroupMessage, deleteMessage,
    uploadPrivateFile, uploadGroupFile, uploadFile,
    onFrame, dispatchFrame, handlerCount,
    /** 旧方法名别名（语义同 sendFrame / sendFrameAsync）。 */
    write: sendFrame, writeAsync: sendFrameAsync,
    hasActionChannel: callFn !== null,
  });
}

/**
 * 从模块 deps 里取 AdapterClient：优先注入好的 adapter，否则用旧的裸函数
 * （callAdapterAction / writeToAdapter / writeToAdapterAsync）包一个。
 * @param {any} deps
 */
export function resolveAdapterClient(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const provided = d.adapter;
  if (provided !== null && provided !== undefined && typeof provided === 'object'
    && typeof provided.getMessage === 'function' && typeof provided.call === 'function') {
    return provided;
  }
  return createAdapterClient({
    call: d.callAdapterAction,
    write: d.writeToAdapter,
    writeAsync: d.writeToAdapterAsync,
  });
}
