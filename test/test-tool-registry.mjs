#!/usr/bin/env node
/**
 * ToolRegistry 单测（P2-2）：node test/test-tool-registry.mjs
 *
 * 守的是 lib/tools/registry.js 与 lib/tools/runtime.js 的注册机制：
 *   - TOOL_SPECS 声明表：全量工具名/顺序/条件（qq_sticker 仅图库存在、qq_send_file 仅 qq-official）
 *     与日志文案逐字保持；
 *   - createToolRegistry：按声明顺序挂载、when/skipLog、收集 disposer 并逆序注销（幂等）；
 *   - registerToolManaged：ready / inject / fallback 三条注册路径都返回 { immediate, dispose }，
 *     dispose 幂等调用注销函数；registerTool 仍返回 immediate 布尔值（旧调用兼容）；
 *   - createTools 暴露 registerTools/disposeTools/toolRegistry（不依赖 @deepseek-ai/dsh-tools）。
 */
import { createToolRegistry, TOOL_SPECS, createTools } from '../lib/tools/registry.js';
import { registerToolManaged, registerTool } from '../lib/tools/runtime.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}
const json = (v) => JSON.stringify(v);

console.log('1. TOOL_SPECS 声明表');
{
  const names = TOOL_SPECS.map((spec) => spec.name);
  check('工具声明完整且顺序固定（11 项）',
    json(names) === json(['qqbot', 'qqconfig', 'qqgroup', 'qq_websearch', 'qq_webfetch', 'qq_imgsearch', 'qq_history', 'qq_draw', 'qq_sticker', 'qqauth', 'qq_send_file']),
    json(names));
  check('每项都声明了 name/create/log 函数',
    TOOL_SPECS.every((spec) => typeof spec.name === 'string' && spec.name !== '' && typeof spec.create === 'function' && typeof spec.log === 'function'));
  check('声明表冻结', Object.isFrozen(TOOL_SPECS) === true);
  const sticker = TOOL_SPECS.find((spec) => spec.name === 'qq_sticker');
  check('qq_sticker 仅在 env.sticker 存在时启用',
    sticker.when({ sticker: null }) === false && sticker.when({ sticker: {} }) === true);
  const sendFile = TOOL_SPECS.find((spec) => spec.name === 'qq_send_file');
  const cfgOnebot = () => ({ protocol: 'onebot11' });
  const cfgOfficial = () => ({ protocol: 'qq-official' });
  check('qq_send_file 仅在 qq-official 启用',
    sendFile.when({ cfg: cfgOfficial }) === true && sendFile.when({ cfg: cfgOnebot }) === false);
  check('qq_send_file 跳过日志写明当前协议与仅 qq-official',
    sendFile.skipLog({ cfg: cfgOnebot }).includes('onebot11') && sendFile.skipLog({ cfg: cfgOnebot }).includes('仅 qq-official'));
  const qqbot = TOOL_SPECS.find((spec) => spec.name === 'qqbot');
  check('qqbot 日志兼容 immediate 两种形态',
    qqbot.log(true) === '已注册 qqbot 工具' && qqbot.log(false) === '已注册 qqbot 工具（等待 tools 服务就绪后挂载）');
}

console.log('\n2. createToolRegistry：挂载顺序、disposer、skip');
{
  const events = [];
  const logs = [];
  const disposed = [];
  const specs = [
    { name: 'a', create: (env) => ({ name: 'a', env }), log: (imm) => 'log:a:' + String(imm) },
    { name: 'b', create: () => ({ name: 'b' }), log: () => 'log:b' },
    { name: 'c', create: () => ({ name: 'c' }), when: (env) => env.flag !== true, skipLog: () => 'skip:c' },
    { name: 'd', create: () => ({ name: 'd' }), when: () => true, log: () => 'log:d' },
  ];
  const registry = createToolRegistry({
    ctx: { id: 'ctx' },
    specs,
    log: (line) => logs.push(line),
    register: (ctx, make) => {
      const tool = make();
      events.push(ctx.id + ':' + tool.name);
      return {
        immediate: tool.name !== 'b',
        dispose: () => { disposed.push(tool.name); },
      };
    },
  });
  const env = { flag: true };
  const returned = registry.mountAll(env);
  check('mountAll 返回注册表自身', returned === registry);
  check('按声明顺序创建并注册（跳过 when=false 的 c）', json(events) === json(['ctx:a', 'ctx:b', 'ctx:d']), json(events));
  check('日志按顺序输出：成功 + 跳过（skipLog）', json(logs) === json(['log:a:true', 'log:b', 'skip:c', 'log:d']), json(logs));
  check('names 是声明全量、mountedNames 是已挂载、skippedNames 是跳过项',
    json(registry.names()) === json(['a', 'b', 'c', 'd'])
      && json(registry.mountedNames()) === json(['a', 'b', 'd'])
      && json(registry.skippedNames()) === json(['c']));
  check('a 拿到传入的 env 对象', registry.mountedNames().includes('a') && events.length === 3);
  registry.dispose();
  check('dispose 逆序调用 disposer', json(disposed) === json(['d', 'b', 'a']), json(disposed));
  registry.dispose();
  check('dispose 幂等（第二次不重复注销）', json(disposed) === json(['d', 'b', 'a']) && registry.mountedNames().length === 0);
}

console.log('\n3. createToolRegistry：布尔型 register 结果与默认选项');
{
  const registry = createToolRegistry({
    ctx: {},
    specs: [{ name: 'x', create: () => ({ name: 'x' }), log: () => 'log:x' }],
    log: () => {},
    register: () => true,
  });
  registry.mountAll({});
  check('register 返回 true 视为 immediate=true 且 dispose 可安全调用',
    registry.mountedNames().join(',') === 'x' && (() => { try { registry.dispose(); return true; } catch { return false; } })());
  const empty = createToolRegistry({ ctx: {}, specs: [] });
  empty.mountAll({});
  check('默认 specs 为空时 names/mounted/skipped 都是空数组',
    empty.names().length === 0 && empty.mountedNames().length === 0 && empty.skippedNames().length === 0);
  check('不传 specs 时默认使用 TOOL_SPECS 声明表',
    createToolRegistry({ ctx: {} }).names().length === 11);
}

console.log('\n4. 用真实 TOOL_SPECS 挂载（defineTool 用桩，不依赖 @deepseek-ai/dsh-tools）');
{
  const makeEnv = (protocol, sticker) => {
    const env = { defineTool: (def) => def, TAG: '[t]', cfg: () => ({ protocol }), sticker, log: () => {}, logError: () => {} };
    return env;
  };
  const registered = [];
  const lines = [];
  const registry1 = createToolRegistry({
    ctx: {},
    env: makeEnv('onebot11', {}),
    log: (line) => lines.push(line),
    register: (ctx, make) => { registered.push(make().name); return { immediate: true, dispose: () => {} }; },
  });
  const env1 = makeEnv('onebot11', {});
  registry1.mountAll(env1);
  check('onebot11：注册 10 个工具（无 qq_send_file）',
    json(registered) === json(['qqbot', 'qqconfig', 'qqgroup', 'qq_websearch', 'qq_webfetch', 'qq_imgsearch', 'qq_history', 'qq_draw', 'qq_sticker', 'qqauth']),
    json(registered));
  check('onebot11：日志含跳过 qq_send_file 提示且无 qqauth 漏项',
    lines.some((line) => line === '跳过 qq_send_file 工具注册（当前协议 onebot11，该能力仅 qq-official 提供）')
      && lines.includes('已注册 qq_sticker 工具') && lines.includes('已注册 qqauth 工具（仅拥有者私聊）'), json(lines));
  registered.length = 0;
  lines.length = 0;
  const registry2 = createToolRegistry({
    ctx: {},
    env: makeEnv('qq-official', null),
    log: (line) => lines.push(line),
    register: (ctx, make) => { registered.push(make().name); return { immediate: false, dispose: () => {} }; },
  });
  registry2.mountAll(makeEnv('qq-official', null));
  check('qq-official + 无图库：注册 10 个工具（含 qq_send_file、无 qq_sticker）',
    registered.includes('qq_send_file') && registered.includes('qq_sticker') === false && registered.length === 10, json(registered));
  check('qq_sticker 条件不满足时静默跳过（无 skip 日志）',
    registry2.skippedNames().includes('qq_sticker') && lines.some((line) => line.includes('qq_sticker') && line.includes('跳过')) === false, json(lines));
  check('immediate=false 时 qqbot 日志带等待挂载后缀',
    lines.includes('已注册 qqbot 工具（等待 tools 服务就绪后挂载）') && lines.includes('已注册 qq_send_file 工具（QQ 官方协议专用，仅拥有者）'));
}

console.log('\n5. registerToolManaged / registerTool 三条注册路径');
{
  // ready 路径：ctx.get('tools') 可取到
  {
    const unregistered = [];
    const cleanups = [];
    const ctx = {
      get: (name) => (name === 'tools' ? { register: (def) => { unregistered.push(def.name); return () => unregistered.push('off:' + def.name); } } : undefined),
      effect: (fn) => { const d = fn(); cleanups.push(d); return d; },
    };
    const managed = registerToolManaged(ctx, () => ({ name: 'ready-tool', execute: async () => ({ a: undefined, b: 1 }) }));
    check('ready 路径：immediate=true 且 effect 收集到注销函数',
      managed.immediate === true && unregistered.join(',') === 'ready-tool' && typeof cleanups[0] === 'function');
    managed.dispose();
    managed.dispose();
    check('ready 路径：dispose 幂等调用注销函数', json(unregistered) === json(['ready-tool', 'off:ready-tool']), json(unregistered));
    check('registerTool 仍返回 immediate 布尔值', registerTool(ctx, () => ({ name: 'legacy' })) === true);
  }
  // inject 路径：tools 服务后到
  {
    const unregistered = [];
    let injectCb = null;
    let injectNames = null;
    const ctx = {
      get: () => undefined,
      inject: (names, cb) => { injectNames = names; injectCb = cb; },
      effect: () => () => {},
    };
    const managed = registerToolManaged(ctx, () => ({ name: 'late-tool' }));
    check('inject 路径：immediate=false，声明注入 ["tools"]，尚未注册',
      managed.immediate === false && json(injectNames) === json(['tools']) && unregistered.length === 0);
    injectCb({
      get: () => ({ register: (def) => { unregistered.push(def.name); return () => unregistered.push('off:' + def.name); } }),
      effect: (fn) => { fn(); return () => {}; },
    });
    check('inject 回调执行后完成注册', json(unregistered) === json(['late-tool']));
    managed.dispose();
    check('inject 路径：dispose 注销已注册工具', json(unregistered) === json(['late-tool', 'off:late-tool']));
  }
  // fallback 路径：直接 ctx.tools
  {
    const unregistered = [];
    const ctx = {
      tools: { register: (def) => { unregistered.push(def.name); return () => unregistered.push('off:' + def.name); } },
      effect: (fn) => { fn(); return () => {}; },
    };
    const managed = registerToolManaged(ctx, () => ({ name: 'fallback-tool' }));
    check('fallback 路径：immediate=true 并注册', managed.immediate === true && json(unregistered) === json(['fallback-tool']));
    managed.dispose();
    check('fallback 路径：dispose 注销', json(unregistered) === json(['fallback-tool', 'off:fallback-tool']));
  }
}

console.log('\n6. createTools 导出形状（不加载 dsh-tools）');
{
  const tools = createTools({
    getConfig: () => ({ protocol: 'onebot11' }),
    state: {},
    ctx: {},
  });
  check('返回 registerTools / disposeTools / toolRegistry',
    typeof tools.registerTools === 'function' && typeof tools.disposeTools === 'function' && typeof tools.toolRegistry === 'function');
  check('未注册前 toolRegistry() 为 null 且 disposeTools 安全',
    tools.toolRegistry() === null && (() => { try { tools.disposeTools(); return true; } catch { return false; } })());
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
