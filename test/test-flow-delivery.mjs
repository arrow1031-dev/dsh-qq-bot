#!/usr/bin/env node
/**
 * 流程产物投递自测：`node test-flow-delivery.mjs`
 *
 * 守的是按 `flow.deliver`（private / group:<群号> / none）打包并上传的行为：
 * armedAt 一次性清算、目标校验（非法目标跳过）、maxBytes 筛选与截断提示、
 * 上传失败与打包失败的可读反馈。
 */
import { createFlowDelivery } from '../lib/gateway/flow-delivery.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

function makeHarness(overrides = {}) {
  const calls = { actions: [], replies: [], listed: [], packed: [] };
  const cfg = { flow: Object.assign({ deliver: 'private', maxFiles: 40, maxBytes: 20971520, skipHidden: true }, overrides.flow || {}) };
  const deps = {
    TAG: '[test] ',
    getConfig: () => cfg,
    callAdapterAction: async (action, params, timeoutMs) => {
      calls.actions.push({ action, params, timeoutMs });
      if (typeof overrides.action === 'function') return overrides.action(action, params);
      return overrides.action === undefined ? { ok: true } : overrides.action;
    },
    describeError: (error) => String(error && error.message ? error.message : error),
    sendReply: (frame, text) => calls.replies.push({ frame, text }),
    ownerQq: () => (overrides.ownerQq === undefined ? '10001' : overrides.ownerQq),
    artifactDirs: (entry) => (typeof overrides.dirs === 'function' ? overrides.dirs(entry) : (overrides.dirs || ['/tmp/fake-dir'])),
    listFreshFiles: async (candidate, sinceMs, maxFiles, skipHidden) => {
      calls.listed.push({ candidate, sinceMs, maxFiles, skipHidden });
      if (typeof overrides.listFreshFiles === 'function') return overrides.listFreshFiles(candidate, sinceMs, maxFiles, skipHidden);
      return overrides.files || [];
    },
    packFlowFiles: async (dir, picked) => {
      calls.packed.push({ dir, picked });
      if (typeof overrides.packFlowFiles === 'function') return overrides.packFlowFiles(dir, picked);
      return overrides.packPath === undefined ? (dir + '/qqbot-artifacts-x.zip') : overrides.packPath;
    },
  };
  return { deps, calls, cfg };
}

const frame = { message_type: 'group', group_id: '123', user_id: '9' };

console.log('1. 未触发过流程：安静返回');
{
  const { deps, calls } = makeHarness();
  const entry = { flowArmedAt: undefined };
  await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
  check('flowArmedAt 为空时不收文件、不打包、不回复', calls.listed.length === 0 && calls.packed.length === 0 && calls.replies.length === 0 && calls.actions.length === 0);
  const entryNull = { flowArmedAt: null };
  await createFlowDelivery(deps).deliverFlowArtifacts(entryNull, frame);
  check('flowArmedAt=null 同样跳过并清成 undefined', calls.listed.length === 0 && entryNull.flowArmedAt === undefined);
}

console.log('2. deliver=none / 无新文件 / 全超预算：只清 armedAt');
{
  {
    const { deps, calls, cfg } = makeHarness({ flow: { deliver: 'none' }, files: [{ path: '/tmp/fake-dir/a.txt', size: 10 }] });
    const entry = { flowArmedAt: 12345 };
    await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
    check('deliver=none 时清空 flowArmedAt 且不列文件', entry.flowArmedAt === undefined && calls.listed.length === 0 && calls.packed.length === 0 && calls.replies.length === 0, JSON.stringify(cfg));
  }
  {
    const { deps, calls } = makeHarness({ files: [] });
    const entry = { flowArmedAt: 222 };
    await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
    check('没有新文件 → 清 armedAt、不打包、不回复', entry.flowArmedAt === undefined && calls.packed.length === 0 && calls.replies.length === 0 && calls.listed.length === 1);
  }
  {
    const { deps, calls } = makeHarness({ files: [{ path: '/tmp/fake-dir/big.bin', size: 5000 }], flow: { maxBytes: 1024 } });
    const entry = { flowArmedAt: 333 };
    await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
    check('全部文件超 maxBytes → 不打包不回复', calls.packed.length === 0 && calls.replies.length === 0 && calls.actions.length === 0);
  }
}

console.log('3. private 投递（默认）：参数、上传动作与成功回执');
{
  const { deps, calls, cfg } = makeHarness({ files: [{ path: '/tmp/fake-dir/a.txt', size: 10 }] });
  const entry = { flowArmedAt: 12345 };
  await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
  check('列表参数：sinceMs=armedAt、maxFiles/maxBytes/skipHidden 来自配置', calls.listed.length === 1 && calls.listed[0].sinceMs === 12345 && calls.listed[0].maxFiles === 40 && calls.listed[0].skipHidden === true, JSON.stringify(calls.listed));
  check('上传动作走 upload_private_file，目标=ownerQq', calls.actions.length === 1 && calls.actions[0].action === 'upload_private_file' && calls.actions[0].params.user_id === 10001 && calls.actions[0].params.file === '/tmp/fake-dir/qqbot-artifacts-x.zip' && calls.actions[0].params.name === 'qqbot-artifacts-x.zip', JSON.stringify(calls.actions));
  check('上传超时给 120s', calls.actions[0] && calls.actions[0].timeoutMs === 120000);
  check('成功回执带文件名、数量与字节数', calls.replies.length === 1 && calls.replies[0].frame === frame && calls.replies[0].text.includes('产物已打包：qqbot-artifacts-x.zip（1 个文件，10 字节）'), calls.replies[0] && calls.replies[0].text);
  check('成功回执不带截断提示', calls.replies[0] && calls.replies[0].text.includes('超出上限') === false);
  check('flowArmedAt 用后即清', entry.flowArmedAt === undefined);
  check('配置值未被写回篡改', cfg.flow.deliver === 'private');
}

console.log('4. deliver=group:<群号>');
{
  const { deps, calls } = makeHarness({ flow: { deliver: 'group: 20002 ' }, files: [{ path: '/tmp/fake-dir/a.txt', size: 3 }] });
  const entry = { flowArmedAt: 1 };
  await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
  check('群里投递走 upload_group_file 且群号去空白转数字', calls.actions.length === 1 && calls.actions[0].action === 'upload_group_file' && calls.actions[0].params.group_id === 20002, JSON.stringify(calls.actions));
  check('群投递参数不带 user_id', calls.actions[0] && calls.actions[0].params.user_id === undefined);
}

console.log('5. 非法投递目标：不调上传动作');
{
  for (const [label, overrides] of [
    ['private 无 owner（ownerQq 空串）', { ownerQq: '' }],
    ['group 目标非数字', { flow: { deliver: 'group:abc' } }],
    ['group 目标为空', { flow: { deliver: 'group:   ' } }],
  ]) {
    const { deps, calls } = makeHarness(Object.assign({ files: [{ path: '/tmp/fake-dir/a.txt', size: 3 }] }, overrides));
    const entry = { flowArmedAt: 1 };
    await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
    check('非法目标跳过投递：' + label, calls.actions.length === 0 && calls.replies.length === 0 && calls.packed.length === 1, JSON.stringify(calls.actions));
  }
  const { deps, calls } = makeHarness({ ownerQq: '' });
  const entry = { flowArmedAt: 1 };
  await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
  check('owner 为空时也更早因无文件跳过（不打包）', calls.packed.length === 0 && entry.flowArmedAt === undefined);
}

console.log('6. maxBytes 筛选与截断提示');
{
  const files = [
    { path: '/tmp/fake-dir/a.txt', size: 600 },
    { path: '/tmp/fake-dir/b.txt', size: 600 },
    { path: '/tmp/fake-dir/c.txt', size: 100 },
  ];
  const { deps, calls } = makeHarness({ files, flow: { maxBytes: 1024 } });
  const entry = { flowArmedAt: 1 };
  await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
  check('超过 maxBytes 的文件被跳过，保留装得下的组合', calls.packed.length === 1 && calls.packed[0].picked.length === 2 && calls.packed[0].picked[0].path.endsWith('a.txt') && calls.packed[0].picked[1].path.endsWith('c.txt'), JSON.stringify(calls.packed[0] && calls.packed[0].picked.map((f) => f.path)));
  check('截断提示写明只打包了 2/3 个', calls.replies.length === 1 && calls.replies[0].text.includes('只打包了 2/3 个') && calls.replies[0].text.includes('700 字节'), calls.replies[0] && calls.replies[0].text);
}

console.log('7. 配置：maxFiles / skipHidden 透传');
{
  const { deps, calls } = makeHarness({ flow: { maxFiles: 5, skipHidden: false }, files: [] });
  const entry = { flowArmedAt: 9 };
  await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
  check('maxFiles / skipHidden 来自配置', calls.listed.length === 1 && calls.listed[0].maxFiles === 5 && calls.listed[0].skipHidden === false, JSON.stringify(calls.listed));
}

console.log('8. 多个候选目录：第一个有文件就停');
{
  const { deps, calls } = makeHarness({
    dirs: ['/tmp/d1', '/tmp/d2'],
    listFreshFiles: async (candidate) => (candidate === '/tmp/d2' ? [{ path: '/tmp/d2/a.txt', size: 1 }] : []),
  });
  const entry = { flowArmedAt: 1 };
  await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
  check('依次试候选目录，在 d2 命中', calls.listed.length === 2 && calls.listed[0].candidate === '/tmp/d1' && calls.listed[1].candidate === '/tmp/d2');
  check('打包目录就是命中的 d2', calls.packed.length === 1 && calls.packed[0].dir === '/tmp/d2');
}

console.log('9. 失败路径：打包失败 / 上传失败 / 上传抛错');
{
  {
    const { deps, calls } = makeHarness({ files: [{ path: '/tmp/fake-dir/a.txt', size: 1 }], packPath: '' });
    const entry = { flowArmedAt: 1 };
    await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
    check('打包失败（空路径）→ 不上传不回复', calls.actions.length === 0 && calls.replies.length === 0);
  }
  {
    const { deps, calls } = makeHarness({ files: [{ path: '/tmp/fake-dir/a.txt', size: 1 }], action: { ok: false, error: '协议端不支持' } });
    const entry = { flowArmedAt: 1 };
    await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
    check('上传失败 → 回执带错误原因与包路径', calls.replies.length === 1 && calls.replies[0].text.includes('产物已打包但上传失败') && calls.replies[0].text.includes('协议端不支持') && calls.replies[0].text.includes('/tmp/fake-dir/qqbot-artifacts-x.zip'), calls.replies[0] && calls.replies[0].text);
  }
  {
    const { deps, calls } = makeHarness({ files: [{ path: '/tmp/fake-dir/a.txt', size: 1 }], action: { ok: false, status: 'accepted' } });
    const entry = { flowArmedAt: 1 };
    await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
    check('失败且无 error 时回退用 status', calls.replies.length === 1 && calls.replies[0].text.includes('accepted'), calls.replies[0] && calls.replies[0].text);
  }
  {
    const { deps, calls } = makeHarness({ files: [{ path: '/tmp/fake-dir/a.txt', size: 1 }], action: () => { throw new Error('boom'); } });
    const entry = { flowArmedAt: 1 };
    await createFlowDelivery(deps).deliverFlowArtifacts(entry, frame);
    check('上传抛错 → 用 describeError 转成可读回执', calls.replies.length === 1 && calls.replies[0].text.includes('boom'), calls.replies[0] && calls.replies[0].text);
  }
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
