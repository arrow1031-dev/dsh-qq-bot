#!/usr/bin/env node
/**
 * 单元测试：QQ 官方协议的放行判定与「按钮 + 倒计时」授权通道。
 *
 *   node test/test-qq-approval.mjs
 *
 * 不连 QQ、不联网、不睡觉：出站帧写进一个数组，计时器用注入的假时钟（到点手动 fire）。
 * 「点按钮」= 直接喂一条 sub_type='interaction' 的入站帧，按钮数据从刚发出的卡片里解出来，
 * 所以 nonce 的绑定关系走的是生产同一条路径。
 */
import { DEFAULTS, Config, plainConfig } from '../lib/config.js';
import { createQqApproval } from '../lib/gateway/qq-approval.js';
import { MARKDOWN_STYLE_HINT, officialMarkdownEnabled } from '../lib/gateway/official-markdown.js';
import { createFlowAuth, createFlowGate } from '../lib/valve/security/flow-auth.js';
import { generateSecret } from '../lib/valve/security/totp.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

// ---------------------------------------------------------------- 假适配器 / 假时钟

let sendOk = true;
const sent = [];
const resetSent = () => { sent.length = 0; };
const writeToAdapter = (frame) => { sent.push(frame); return sendOk; };

const timers = [];
const fakeSetTimeout = (fn, ms) => {
  const timer = { fn, ms, cleared: false, unref() { return timer; } };
  timers.push(timer);
  return timer;
};
const fakeClearTimeout = (timer) => { if (timer !== null && timer !== undefined) timer.cleared = true; };
function fireTimers() { for (const timer of timers.splice(0)) if (timer.cleared !== true) timer.fn(); }

/** 从刚发出的卡片里解出 nonce（生产代码生成、这里只读）。 */
function lastNonce() {
  const frame = sent[sent.length - 1];
  const buttons = frame?.keyboard?.content?.rows?.[0]?.buttons;
  if (!Array.isArray(buttons) || buttons.length === 0) return '';
  return JSON.parse(Buffer.from(buttons[0].action.data, 'base64url').toString('utf8')).n;
}
const lastCard = () => sent[sent.length - 1];
function click(nonce, dir, clicker = owner) {
  const data = Buffer.from(JSON.stringify({ t: 'approval', d: dir, n: nonce }), 'utf8').toString('base64url');
  return { sub_type: 'interaction', button_data: data, clicker_id: clicker, text: data };
}

const owner = 'owner-openid-1';
const guest = 'guest-openid-2';

// 真授权状态机 + 真闸门：点「允许一次」之后必须真的能放行一次，不是 mock 出来的。
const secret = generateSecret(20);
let clock = 1700000000000;
const auth = createFlowAuth({
  config: () => ({ enabled: true, totpSecret: secret, grantTtlSeconds: 300, maxAttempts: 5, lockoutMinutes: 15 }),
  now: () => clock,
});
const gate = createFlowGate({ auth, enabled: () => true, gatedTools: () => ['subagent', 'workflow'] });

const baseConfig = () => ({
  protocol: 'qq-official',
  reply: { officialMarkdown: true },
  approval: { enabled: true, seconds: 120 },
  flowAuth: { enabled: true, qqApproval: true, approvalSeconds: 90 },
});

function makeApproval(config = baseConfig(), opts = {}) {
  return createQqApproval({
    getConfig: typeof config === 'function' ? config : () => config,
    flowGate: opts.flowGate === undefined ? gate : opts.flowGate,
    writeToAdapter,
    ownerQq: () => (opts.ownerQq === undefined ? owner : opts.ownerQq),
    isOwner: (qq) => String(qq) === owner,
    log: () => {},
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
  });
}

// ---------------------------------------------------------------- 1. 原生 markdown 判定

console.log('1. 原生 markdown 只对官方协议生效，默认开');
check('qq-official + 未写开关 → 开', officialMarkdownEnabled({ protocol: 'qq-official', reply: {} }) === true);
check('显式写 false → 关', officialMarkdownEnabled({ protocol: 'qq-official', reply: { officialMarkdown: false } }) === false);
check('onebot11 → 关（开关残留也不外溢）', officialMarkdownEnabled({ protocol: 'onebot11', reply: { officialMarkdown: true } }) === false);
check('satori / milky 同理', officialMarkdownEnabled({ protocol: 'satori', reply: {} }) === false
  && officialMarkdownEnabled({ protocol: 'milky', reply: {} }) === false);
check('配置缺失不炸', officialMarkdownEnabled(null) === false && officialMarkdownEnabled({ protocol: 'qq-official' }) === false);
check('提示词明确解除「纯文本」约束并给出可用语法', MARKDOWN_STYLE_HINT.includes('纯文本')
  && MARKDOWN_STYLE_HINT.includes('加粗') && MARKDOWN_STYLE_HINT.includes('代码块'));

// ---------------------------------------------------------------- 2. 协议硬挡板

console.log('\n2. 卡片通道按协议硬挡（开关残留也不会发到不认 keyboard 的适配器）');
{
  const official = makeApproval();
  check('官方协议：两条通道都开', official.protocolIsOfficial() === true
    && official.flowCardEnabled() === true && official.dshCardEnabled() === true);

  const onebotCfg = { ...baseConfig(), protocol: 'onebot11' };
  const onebot = makeApproval(onebotCfg);
  resetSent();
  check('onebot：flowCardEnabled 为假', onebot.flowCardEnabled() === false);
  check('onebot：dshCardEnabled 为假', onebot.dshCardEnabled() === false);
  check('onebot：offer 直接拒绝', JSON.stringify(onebot.offer({ qq: owner, toolName: 'workflow' })) === '{"ok":false,"reason":"disabled"}');
  check('onebot：parkDsh 不接管（交回网页弹窗）', onebot.parkDsh({ toolName: 'bash' }) === null);
  check('onebot：一张卡都没发出去', sent.length === 0);
}

// ---------------------------------------------------------------- 3. B 通道：流程授权卡

console.log('\n3. B 通道：流程授权被拦 → 私聊按钮卡 → 点允许签发一次性 grant');
{
  const approval = makeApproval();
  resetSent();

  check('flowAuth 关着时不出卡', makeApproval({ ...baseConfig(), flowAuth: { ...baseConfig().flowAuth, enabled: false } })
    .offer({ qq: owner, toolName: 'workflow' }).ok === false);
  check('qqApproval=false 时不出卡', makeApproval({ ...baseConfig(), flowAuth: { ...baseConfig().flowAuth, qqApproval: false } })
    .offer({ qq: owner, toolName: 'workflow' }).ok === false);
  check('缺 qq / 工具名 → bad-input', approval.offer({ qq: '', toolName: 'workflow' }).reason === 'bad-input'
    && approval.offer({ qq: owner, toolName: '' }).reason === 'bad-input');

  sendOk = false;
  check('适配器拒收 → send-rejected（闸门回落原生文案）', approval.offer({ qq: owner, toolName: 'workflow' }).reason === 'send-rejected');
  sendOk = true;

  const offered = approval.offer({ qq: owner, toolName: 'workflow' });
  check('出卡成功并返回有效期', offered.ok === true && offered.seconds === 90, JSON.stringify(offered));
  const card = lastCard();
  check('卡片只发主人私聊', card.type === 'send' && card.message_type === 'private' && card.target_id === owner, JSON.stringify(card?.target_id));
  check('卡片同时带 markdown 与纯文本兜底', typeof card.markdown === 'string' && card.markdown.includes('流程授权')
    && typeof card.text === 'string' && card.text.includes('流程授权'));
  check('卡片带两个按钮（允许一次 / 拒绝）', Array.isArray(card.keyboard?.content?.rows?.[0]?.buttons)
    && card.keyboard.content.rows[0].buttons.length === 2);
  check('按钮数据里带 nonce 且不是明文工具名', typeof lastNonce() === 'string' && lastNonce().length >= 8);

  const nonce = lastNonce();
  check('别人的点击不算数（消费掉、不签授权）', approval.handleInteraction(click(nonce, 'allow', guest)) === true
    && gate.check(owner, 'workflow').allow === false);
  check('本人点拒绝 → 不签授权', approval.handleInteraction(click(nonce, 'deny')) === true
    && gate.check(owner, 'workflow').allow === false);

  const again = approval.offer({ qq: owner, toolName: 'workflow' });
  check('再次出卡（上一张已被拒绝/结掉）', again.ok === true);
  const n2 = lastNonce();
  check('本人点允许 → 消费掉按钮帧', approval.handleInteraction(click(n2, 'allow')) === true);
  const first = gate.check(owner, 'workflow');
  check('点允许后闸门真的放行一次', first.allow === true);
  check('授权一次性：第二次又被拦', gate.check(owner, 'workflow').allow === false);
  check('点完给主人回一条确认（带工具名）', String(lastCard().text).includes('已授权一次') && String(lastCard().text).includes('workflow'));

  check('不是审批卡的按钮不消费（交给业务侧）', (() => {
    const other = Buffer.from(JSON.stringify({ t: 'menu', d: 'x' }), 'utf8').toString('base64url');
    return approval.handleInteraction({ sub_type: 'interaction', button_data: other, clicker_id: owner }) === false;
  })());
  check('过期/未知 nonce 仍消费掉（别让 base64 变成对话内容）', approval.handleInteraction(click('deadbeefdeadbeef', 'allow')) === true);
  check('非 interaction 帧不碰', approval.handleInteraction({ sub_type: 'normal', text: 'hi' }) === false);
}

// ---------------------------------------------------------------- 4. A 通道：dsh 审批

console.log('\n4. A 通道：dsh 审批瀑布 → 私聊按钮卡 → 回 allowed-once / rejected / cancelled');
{
  const approval = makeApproval();
  resetSent();

  check('approval.enabled=false → 不接管', makeApproval({ ...baseConfig(), approval: { ...baseConfig().approval, enabled: false } })
    .parkDsh({ toolName: 'bash' }) === null);
  check('没有主人 → 不接管', makeApproval(baseConfig(), { ownerQq: '' }).parkDsh({ toolName: 'bash' }) === null);
  sendOk = false;
  check('卡发不出去 → 不接管（网页弹窗照旧，绝不卡死）', approval.parkDsh({ toolName: 'bash' }) === null);
  sendOk = true;
  check('已取消的请求 → 不接管', approval.parkDsh({ toolName: 'bash', signal: { aborted: true } }) === null);

  const request = {
    toolName: 'bash',
    reason: '需要越权执行',
    callId: 'call-1',
    agent: {
      session: {
        snapshotEvents: () => [{ type: 'tool/call', data: { callId: 'call-1', arguments: JSON.stringify({ command: 'rm -rf /tmp/only-test' }) } }],
      },
    },
  };
  const pending = approval.parkDsh(request);
  check('接管并返回 Promise', pending instanceof Promise);
  check('卡片里带上被审批的命令原文', String(lastCard().markdown).includes('rm -rf /tmp/only-test')
    && String(lastCard().markdown).includes('需要越权执行'));
  const nonce = lastNonce();
  check('本人点允许 → allowed-once', (() => { approval.handleInteraction(click(nonce, 'allow')); })() === undefined);
  const outcome = await pending;
  check('瀑布拿到 allowed-once', outcome === 'allowed-once', String(outcome));

  const pendingDeny = approval.parkDsh({ toolName: 'bash' });
  approval.handleInteraction(click(lastNonce(), 'deny'));
  check('本人点拒绝 → rejected', (await pendingDeny) === 'rejected');

  const pendingTimeout = approval.parkDsh({ toolName: 'bash' });
  fireTimers();
  check('超时 → cancelled（fail-closed）', (await pendingTimeout) === 'cancelled');

  const controller = new AbortController();
  const pendingAbort = approval.parkDsh({ toolName: 'bash', signal: controller.signal });
  controller.abort();
  check('请求被取消（signal abort）→ cancelled', (await pendingAbort) === 'cancelled');
  check('abort 之后点旧卡无效', approval.handleInteraction(click(lastNonce(), 'allow')) === true);
}

// ---------------------------------------------------------------- 5. 卡片顶替与清理

console.log('\n5. 同一主人只留一张卡：新卡顶掉旧卡时旧 Promise 必须结掉');
{
  const approval = makeApproval();
  resetSent();
  const first = approval.parkDsh({ toolName: 'bash' });
  const firstNonce = lastNonce();
  const second = approval.parkDsh({ toolName: 'bash' });
  check('旧卡被顶掉 → 旧 Promise 立刻 cancelled（不悬着）', (await first) === 'cancelled');
  check('点旧卡的按钮不再生效', approval.handleInteraction(click(firstNonce, 'allow')) === true);
  check('新卡仍然可用', (() => { approval.handleInteraction(click(lastNonce(), 'allow')); })() === undefined);
  check('新卡结果为 allowed-once', (await second) === 'allowed-once');
  check('超时后卡片被清掉，点它也不炸', (() => {
    const third = approval.parkDsh({ toolName: 'bash' });
    fireTimers();
    return approval.handleInteraction(click(lastNonce(), 'allow')) === true;
  })());
}

// ---------------------------------------------------------------- 6. 默认值与设置页契约

console.log('\n6. 新增配置项：默认值走 JSON 单源，设置页按协议分流');
{
  const cfg = plainConfig(new Config({}));
  check('reply.officialMarkdown 默认开', cfg.reply.officialMarkdown === true);
  check('approval 默认开、120 秒', cfg.approval.enabled === true && cfg.approval.seconds === 120);
  check('flowAuth.qqApproval 默认开、90 秒', cfg.flowAuth.qqApproval === true && cfg.flowAuth.approvalSeconds === 90);
  check('DEFAULTS 与 schema 一致（JSON 单源）', DEFAULTS.approval.enabled === cfg.approval.enabled
    && DEFAULTS.approval.seconds === cfg.approval.seconds
    && DEFAULTS.flowAuth.qqApproval === cfg.flowAuth.qqApproval
    && DEFAULTS.flowAuth.approvalSeconds === cfg.flowAuth.approvalSeconds);

  const { SETTINGS_FIELDS } = await import('../lib/config.js');
  const byPath = (group, key) => SETTINGS_FIELDS.find((f) => Array.isArray(f.path) && f.path[0] === group && f.path[1] === key);
  const officialOnly = (field) => field?.when?.protocol === 'qq-official';
  const notOfficial = (field) => field?.when?.protocol?.$ne === 'qq-official';
  check('回复：officialMarkdown 只在官方协议显示', officialOnly(byPath('reply', 'officialMarkdown')));
  check('审批：enabled / seconds 只在官方协议显示', officialOnly(byPath('approval', 'enabled')) && officialOnly(byPath('approval', 'seconds')));
  check('流程授权：qqApproval / approvalSeconds 只在官方协议显示',
    officialOnly(byPath('flowAuth', 'qqApproval')) && officialOnly(byPath('flowAuth', 'approvalSeconds')));
  check('TOTP 那套只在非官方协议显示', notOfficial(byPath('flowAuth', 'totpSecret'))
    && notOfficial(byPath('flowAuth', 'grantTtlSeconds')) && notOfficial(byPath('flowAuth', 'recoveryHashes')));
  check('flowAuth.enabled 两种协议都显示（不隐藏总开关）', byPath('flowAuth', 'enabled')?.when === undefined);
}

console.log('');
if (fail === 0) { console.log(pass + '/' + (pass + fail) + ' 项通过'); console.log('QQ 审批卡自测通过'); }
else { console.log(pass + ' 通过 / ' + fail + ' 失败'); process.exit(1); }
