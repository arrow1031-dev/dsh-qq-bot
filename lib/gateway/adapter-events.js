/**
 * 适配器入站帧事件处理：hello/listening/status/message/action_result/notice/send_result/log/error。
 * 从 gateway/plugin.js 的 onAdapterFrame 抽出（只搬不改）；消息帧交 acceptMessage，回执交 outbox。
 */

/**
 * @param {{ runtime: any, state: any, getApproval: () => any, getAcceptMessage: () => (frame: any) => Promise<any>, getOutbox?: () => any, outbox?: any }} deps
 * @returns {(frame: any) => void}
 */
export function createAdapterFrameHandler(deps) {
  const d = (deps !== null && typeof deps === 'object') ? deps : {};
  const runtime = d.runtime;
  const state = d.state;
  const getApproval = d.getApproval;
  const getAcceptMessage = d.getAcceptMessage;
  const getOutbox = typeof d.getOutbox === 'function' ? d.getOutbox : () => d.outbox;
  const log = runtime.log;
  const logError = runtime.error;

  return function onAdapterFrame(frame) {
    if (frame === null || typeof frame !== 'object') return;
    if (runtime.config().logAdapterFrames) log('<- ' + JSON.stringify(frame));

    if (frame.type === 'hello') {
      state.adapterPid = frame.pid ?? null;
      log('适配器就绪（pid ' + String(frame.pid) + '，' + String(frame.mode) + ' 模式）');
    } else if (frame.type === 'listening') {
      state.listenPort = frame.port ?? null;
      log('反向 WS 监听中：' + String(frame.host) + ':' + String(frame.port));
    } else if (frame.type === 'status') {
      state.connected = frame.connected === true;
      if (state.connected === true) state.restarts = 0; // 连上了就把退避清零，下次抖动重新从 baseMs 起
      state.statusReason = typeof frame.reason === 'string' ? frame.reason : '';
      log('OneBot ' + (state.connected ? '已连接' : '未连接')
        + (state.statusReason === '' ? '' : '（' + state.statusReason + '）'));
    } else if (frame.type === 'message') {
      state.stats.inbound += 1;
      // 授权卡按钮点击：认领掉就别再当成用户消息开会话，否则模型会收到一串 base64、白烧一个回合。
      const approval = typeof getApproval === 'function' ? getApproval() : null;
      if (frame.sub_type === 'interaction' && approval !== null) {
        try {
          if (approval.handleInteraction(frame) === true) return;
        } catch (error) {
          logError('处理授权卡点击失败：' + runtime.describeError(error));
        }
      }
      // 入口必须自己兜底：acceptMessage 里的 await（建会话、查群成员、下鉴权）
      // 只要抛一次就会变成 unhandled rejection，Node 24 会直接退进程（B1 同款坑）。
      void getAcceptMessage()(frame).catch((error) => {
        state.stats.errors += 1;
        logError('处理消息失败：' + runtime.describeError(error));
      });
    } else if (frame.type === 'action_result') {
      state.stats.actions += 1;
      const waiter = state.pending.get(frame.echo);
      if (waiter !== undefined) { state.pending.delete(frame.echo); waiter(frame); }
    } else if (frame.type === 'notice') {
      state.stats.notices += 1;
    } else if (frame.type === 'send_result') {
      // 按 echo 回收 outbox 的在途回执（适配器冻结零改动：stdio 本来就把 echo 原样回传）。
      const outbox = getOutbox();
      if (outbox !== null && outbox !== undefined && typeof outbox.handleFrame === 'function') outbox.handleFrame(frame);
      if (frame.ok === true) state.stats.chunks += 1;
      else { state.stats.errors += 1; logError('发送失败：' + String(frame.error)); }
    } else if (frame.type === 'log') {
      runtime.logger.raw(runtime.logger.tag + '/adapter ' + String(frame.text));
    } else if (frame.type === 'error') {
      runtime.logger.raw(runtime.logger.tag + '/adapter ' + String(frame.text));
    }
  };
}
