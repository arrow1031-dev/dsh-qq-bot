#!/usr/bin/env node
/**
 * 入站限制自测：`node test-inbound-limits.mjs`
 *
 * 守的是限流/队列/长度读配置的口径（非法值回退、热更新即时生效）、
 * 滑动窗口计费与限流提示去重（同一个群 60 秒内最多一句，不刷屏）。
 */
import { createInboundLimits } from '../lib/gateway/inbound-limits.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

console.log('1. 配置读取：默认值、合法值与非法值回退');
{
  let cfg = {};
  const limits = createInboundLimits({ getConfig: () => cfg, sendReply: () => {} });
  check('缺 limits 段 → 默认 20/5/4000', limits.inboundPerMinute() === 20 && limits.inboundQueueMax() === 5 && limits.inboundMaxChars() === 4000);
  cfg = { limits: null };
  check('limits=null → 默认值', limits.inboundPerMinute() === 20 && limits.inboundQueueMax() === 5 && limits.inboundMaxChars() === 4000);
  cfg = { limits: { perMinute: 3, queueMax: 2, maxChars: 500 } };
  check('合法值原样生效', limits.inboundPerMinute() === 3 && limits.inboundQueueMax() === 2 && limits.inboundMaxChars() === 500);
  cfg = { limits: { perMinute: 0, queueMax: 'abc', maxChars: 50 } };
  check('非法值回退（perMinute<1 / queueMax 非数 / maxChars<100）', limits.inboundPerMinute() === 20 && limits.inboundQueueMax() === 5 && limits.inboundMaxChars() === 4000, [limits.inboundPerMinute(), limits.inboundQueueMax(), limits.inboundMaxChars()].join('/'));
  cfg = { limits: { perMinute: 2.9, queueMax: 4.8, maxChars: 100.9 } };
  check('小数向下取整', limits.inboundPerMinute() === 2 && limits.inboundQueueMax() === 4 && limits.inboundMaxChars() === 100);
  cfg = { limits: { perMinute: 5 } };
  check('热更新立即生效（无需重建实例）', limits.inboundPerMinute() === 5 && limits.inboundQueueMax() === 5);
}

console.log('2. 滑动窗口：取名额与超限');
{
  let cfg = { limits: { perMinute: 2 } };
  const limits = createInboundLimits({ getConfig: () => cfg, sendReply: () => {} });
  check('窗口内前两次放行', limits.takeTurnSlot('g1:u1') === true && limits.takeTurnSlot('g1:u1') === true);
  check('第三次超限拒绝', limits.takeTurnSlot('g1:u1') === false);
  check('不同 key 独立计费', limits.takeTurnSlot('g1:u2') === true);
  cfg = { limits: { perMinute: 3 } };
  check('调高上限后已计费的窗口还能再取', limits.takeTurnSlot('g1:u1') === true);
  cfg = { limits: { perMinute: 2 } };
  check('调回上限后立刻受限', limits.takeTurnSlot('g1:u1') === false);
}

console.log('3. 滑动窗口过期（伪造时钟）');
{
  const realNow = Date.now;
  let now = 1000000;
  Date.now = () => now;
  try {
    const cfg = { limits: { perMinute: 1 } };
    const limits = createInboundLimits({ getConfig: () => cfg, sendReply: () => {} });
    check('第 1 次放行', limits.takeTurnSlot('g2:u1') === true);
    check('60 秒内第 2 次拒绝', limits.takeTurnSlot('g2:u1') === false);
    now = 1059999;
    check('59.999 秒时仍拒绝', limits.takeTurnSlot('g2:u1') === false);
    now = 1060000;
    check('满 60 秒后重新放行', limits.takeTurnSlot('g2:u1') === true);
  } finally { Date.now = realNow; }
}

console.log('4. 限流提示去重：按会话 60 秒最多一条，文案带当前上限');
{
  const realNow = Date.now;
  let now = 2000000;
  Date.now = () => now;
  const sent = [];
  try {
    let cfg = { limits: { perMinute: 7 } };
    const limits = createInboundLimits({ getConfig: () => cfg, sendReply: (frame, text) => sent.push({ frame, text }) });
    const groupFrame = { message_type: 'group', group_id: '123', user_id: '9' };
    limits.notifyThrottled(groupFrame, true);
    limits.notifyThrottled(groupFrame, true);
    check('同群 60 秒内只回一条', sent.length === 1, 'sent=' + sent.length);
    check('提示文案含当前每分钟上限', sent[0] && sent[0].text.includes('7') && sent[0].text.includes('发得太快了'), sent[0] && sent[0].text);
    check('回复用的就是触发帧', sent[0] && sent[0].frame === groupFrame);
    limits.notifyThrottled({ message_type: 'group', group_id: '456', user_id: '9' }, true);
    check('不同群独立提醒', sent.length === 2);
    limits.notifyThrottled({ message_type: 'private', user_id: '9' }, false);
    check('私聊键与群键互不干扰', sent.length === 3);
    cfg = { limits: { perMinute: 9 } };
    now = 2060000;
    limits.notifyThrottled(groupFrame, true);
    check('超过 60 秒后再次提醒且读到新上限', sent.length === 4 && sent[3].text.includes('9'), sent[3] && sent[3].text);
  } finally { Date.now = realNow; }
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
