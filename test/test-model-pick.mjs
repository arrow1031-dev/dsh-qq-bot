#!/usr/bin/env node
/**
 * 模型选择指令自测：`node test-model-pick.mjs`
 *
 * 守的是 /model 指令的文案与行为（show / models / set / 未知动词）：
 * 能写接口就切默认模型；只有只读接口时如实说明并落到本会话偏好文件；都没有就明确报错；
 * 前缀读实时配置。依赖由插件注入，这里用假服务 + 临时偏好文件。
 */
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelPicker } from '../lib/gateway/model-pick.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

const prefsFile = join(tmpdir(), 'qqbot-model-pick-test-' + process.pid + '.json');
try { rmSync(prefsFile, { force: true }); } catch { /* ignore */ }

const saved = [];
const admService = {
  currentSelection: () => ({ provider: 'p1', model: 'm1' }),
  saveSelection: (route) => { saved.push(route); },
  listProviders: () => [{ id: 'p1' }, { id: 'p2' }],
  listModels: async (provider) => [{ id: provider + '-m1' }, { id: provider + '-m2' }],
};
const llmService = {
  listProviders: () => [{ id: 'p1' }, { id: 'p2' }],
  listModels: async (provider) => [{ id: provider + '-m1' }, { id: provider + '-m2' }],
};

function makePicker(serviceOf, options = {}) {
  const logs = [];
  const picker = createModelPicker({
    getService: (id) => serviceOf(id),
    prefsFile,
    getPrefix: options.getPrefix,
    log: (line) => logs.push(line),
  });
  return { picker, logs };
}

try {
  console.log('1. 工厂形状与 show 文案');
  {
    const { picker } = makePicker((id) => (id === 'agentDefaultModel' ? admService : (id === 'llm' ? llmService : undefined)));
    check('导出 modelRouter 与 handleModelCommand', typeof picker.modelRouter === 'object' && typeof picker.handleModelCommand === 'function');
    const out = await picker.handleModelCommand('', 'group-1');
    check('show 显示当前模型', out.includes('模型：p1 / m1'), out);
    check('show 标明接口类型为 agentDefaultModel', out.includes('DSH 原生 agentDefaultModel（可切换）'), out);
    check('show 列出 provider 并给出用法', out.includes('provider：p1, p2') && out.includes('/model set <provider> <model>'), out);
    const show = await picker.handleModelCommand('show', 'group-1');
    check('显式 show 与空参数同义', show === out);
  }

  console.log('2. 只读 / 无接口 / 自定义前缀 / provider 截断');
  {
    const llmOnly = makePicker((id) => (id === 'llm' ? llmService : undefined));
    const out = await llmOnly.picker.handleModelCommand('', 'g');
    check('只有 llm 时标明只读且无当前模型', out.includes('宿主未报告（或当前是只读模式）') && out.includes('DSH llm（只能看不写）'), out);
    const none = makePicker(() => undefined);
    const noneOut = await none.picker.handleModelCommand('', 'g');
    check('没有任何接口时明确说明', noneOut.includes('未检测到可用模型接口'), noneOut);
    const bang = makePicker((id) => (id === 'agentDefaultModel' ? admService : undefined), { getPrefix: () => '!' });
    const bangOut = await bang.picker.handleModelCommand('', 'g');
    check('用法文案跟随实时前缀', bangOut.includes('!model set <provider> <model>'), bangOut);
    const many = makePicker(() => ({
      currentSelection: () => ({ provider: 'p', model: 'm' }),
      saveSelection: () => {},
      listProviders: () => Array.from({ length: 10 }, (_, i) => ({ id: 'p' + i })),
      listModels: async () => [],
    }));
    const manyOut = await many.picker.handleModelCommand('', 'g');
    check('provider 超过 8 个时截断加省略号', manyOut.includes('p0, p1, p2, p3, p4, p5, p6, p7 …'), manyOut);
  }

  console.log('3. models 子命令');
  {
    const { picker } = makePicker((id) => (id === 'agentDefaultModel' ? admService : undefined));
    const usage = await picker.handleModelCommand('models', 'g');
    check('缺 provider 时给用法', usage.includes('/model models <provider>'), usage);
    const list = await picker.handleModelCommand('models p1', 'g');
    check('列出指定 provider 的模型', list.includes('provider p1 的模型：p1-m1, p1-m2'), list);
    const empty = makePicker(() => ({ listProviders: () => [], listModels: async () => [] }));
    const emptyOut = await empty.picker.handleModelCommand('models p1', 'g');
    check('没有可用模型时给可读说明', emptyOut.includes('没有可用模型'), emptyOut);
  }

  console.log('4. set 子命令：可写接口 / 只读落偏好 / 失败');
  {
    const { picker } = makePicker((id) => (id === 'agentDefaultModel' ? admService : undefined));
    const usage = await picker.handleModelCommand('set p1', 'g');
    check('缺参数给用法', usage.includes('/model set <provider> <model>'), usage);
    const ok = await picker.handleModelCommand('set p1 m9', 'group-9');
    check('有 agentDefaultModel 时调用 saveSelection 并报告已切换', ok.includes('已切换默认模型：p1 / m9') && saved.length === 1 && saved[0].provider === 'p1' && saved[0].model === 'm9', JSON.stringify(saved));

    const llmOnly = makePicker((id) => (id === 'llm' ? llmService : undefined));
    const pref = await llmOnly.picker.handleModelCommand('set p2 m8', 'private-7');
    check('只有只读接口时如实说明已记录偏好', pref.includes('已记录本会话偏好：p2 / m8') && pref.includes('没有可写模型接口'), pref);
    const savedPrefs = JSON.parse(readFileSync(prefsFile, 'utf8'));
    check('偏好文件真的写入了该会话', savedPrefs && savedPrefs.overrides && savedPrefs.overrides['private-7'] && savedPrefs.overrides['private-7'].model === 'm8', JSON.stringify(savedPrefs));

    const none = makePicker(() => undefined);
    const failed = await none.picker.handleModelCommand('set p1 m1', '');
    check('无接口且无会话键时明确失败', failed.includes('切换失败：') && failed.includes('没有可写模型接口'), failed);

    const throwing = makePicker(() => ({
      currentSelection: () => null,
      saveSelection: () => { throw new Error('写接口挂了'); },
      listProviders: () => [],
    }));
    const thrown = await throwing.picker.handleModelCommand('set p1 m1', 'g');
    check('saveSelection 抛错时转成可读失败文案', thrown.includes('切换失败：写接口挂了'), thrown);
  }

  console.log('5. 未知动词与模型路由对象');
  {
    const { picker } = makePicker((id) => (id === 'agentDefaultModel' ? admService : undefined));
    const unknown = await picker.handleModelCommand('wat', 'g');
    check('未知动词返回用法', unknown.includes('/model ｜') && unknown.includes('/model models <provider>'), unknown);
    check('modelRouter 暴露检测与选择能力', picker.modelRouter.detect().kind === 'agent-default-model' && picker.modelRouter.currentSelection().model === 'm1');
  }
} finally {
  try { rmSync(prefsFile, { force: true }); } catch { /* ignore */ }
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
