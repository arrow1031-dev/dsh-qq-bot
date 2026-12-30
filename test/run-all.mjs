/**
 * 汇总 runner：依次跑完 test/ 下登记的全部套件，单个失败不中断，末尾汇总。
 * 用法：node test/run-all.mjs（package.json 的 test 脚本指向这里）
 *
 * 卫生约定：会起子进程/真实定时器的套件（adapter、plugin、admin、proactive-round）偶尔
 * 会因为机器抖动超时；失败一律**重试一次**，重试通过会显式标注「重试通过」——不静默吞掉，
 * 也不让一次抖动把整条 CI 判红。连续两次失败才算真失败。
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const suites = [
  'test-adapter.mjs', 'test-adapter-reverse.mjs', 'test-adapter-reconnect.mjs', 'test-action-priority.mjs', 'test-tool-output.mjs', 'test-plugin.mjs', 'test-client.mjs',
  'test-admin.mjs', 'test-http.mjs', 'test-config.mjs', 'test-websearch.mjs', 'test-imagegen.mjs', 'test-sticker.mjs', 'test-sticker-gate.mjs', 'test-session-id.mjs', 'test-session-archive.mjs', 'test-compat.mjs', 'test-history.mjs', 'test-proactive.mjs', 'test-proactive-round.mjs', 'test-proactive-wiring.mjs', 'test-owner-settings.mjs',
  'test-totp.mjs', 'test-totp-cli.mjs', 'test-qr.mjs', 'test-flow-auth.mjs', 'test-flow-store.mjs', 'test-flow-commands.mjs', 'test-flow-gate.mjs', 'test-flow-wiring.mjs', 'test-qq-approval.mjs', 'test-qq-send-file.mjs', 'test-interim.mjs',
  'test-security.mjs', 'test-guard-proxy.mjs', 'test-gate-guard.mjs', 'test-chunk.mjs', 'test-bubbles.mjs', 'test-msgid-cache.mjs', 'test-message-codec.mjs', 'test-outbound-placeholders.mjs', 'test-outbound-translator.mjs', 'test-outbox.mjs', 'test-outbound-wiring.mjs', 'test-target.mjs', 'test-qq-bind.mjs', 'test-stream-bridge.mjs', 'test-model-router.mjs',
  'test-adapter-onebot12.mjs', 'test-adapter-acid-uds.mjs', 'test-adapter-milky.mjs', 'test-adapter-satori.mjs', 'test-adapter-qq-official.mjs',
  'test-valve-assembly.mjs', 'test-group-actions.mjs', 'test-qr-consistency.mjs', 'test-flow-resume.mjs', 'test-safety-fixes.mjs',
  // P0-5：覆盖薄弱模块的行为套件（artifact-collect / flow-delivery / inbound-limits / model-pick / routes-glue / mountHttpRoutes / imagemeta / moli）
  'test-artifact-collect.mjs', 'test-flow-delivery.mjs', 'test-inbound-limits.mjs', 'test-model-pick.mjs', 'test-routes-glue.mjs', 'test-gateway-routes.mjs', 'test-imagemeta.mjs', 'test-moli.mjs',
  // P1-3：会话服务与回合队列（SessionService / TurnQueue）
  'test-session-service.mjs', 'test-turn-queue.mjs',
  // P1-4：准入管线 / 命令注册表 / AuthorityService / VisionService / 开放行内占位符
  'test-admission-pipeline.mjs', 'test-authority.mjs', 'test-vision-service.mjs', 'test-inline-placeholders.mjs',
  // P1-2：会话通知服务与 TurnRunner 通知回合
  'test-notice-service.mjs',
  // P2-3：图片提示按需动态注入（agent/pre-step snapshot）
  'test-image-hint-context.mjs',
  // P1-5：拆分后的内部服务/装配模块单测（logger/route-kit/context/host-services/...）
  'test-services-split.mjs',
  // P2-1：ProtocolCapabilities 6 协议能力矩阵与旧函数薄包装等价
  'test-protocol-capabilities.mjs',
  // P2-2：StorageService / AdapterClient / ToolRegistry / HttpRouteRegistry 模块单测
  'test-storage.mjs', 'test-adapter-client.mjs', 'test-tool-registry.mjs', 'test-route-registry.mjs',
  // R4/R5/R6：引用上下文统一 / 配置热更新接线 / 可观测状态 / 组合根基础装配
  'test-reply-context.mjs', 'test-hot-reload.mjs', 'test-observability.mjs', 'test-composition.mjs',
];

// 单套间超时：卡死的套间以前会让整个 CI 一起挂到 workflow 上限，看不出是谁卡住。
const SUITE_TIMEOUT_MS = 180000;

/**
 * 每个套件的断言项数基线（由 /tmp/collect-baseline.mjs 一次性采集）。
 *
 * 为什么需要它：run-all 以前只查「有没有失败」，套件删掉断言（或者在它自己里面跳过一段）时，
 * 自报总数变小、没有 FAIL、退出码 0 —— CI 完全无声。b77809d 删掉 27 条断言就是这么溜过去的。
 *
 * 维护方式：**有意**增删断言时同步改这里的数字；数字变小而你没改过，说明测试被悄悄删了。
 *
 * 三个已知边界（别把它当万能网）：
 *   1. **只防「变少」，不防「从没写」**。某个修复没带回归测试时，这里永远是绿的。
 *      补法是流程：改 lib/ 的 PR 要求同时有 test/ 改动（CI 比对 diff 文件集）。
 *   2. **只比总数，不比身份**。删 3 条真断言 + 加 3 条 `check(x, true)` 净变化为 0，照样通过。
 *   3. **数字取环境下限**。test-plugin / test-admin 在裸克隆里会因缺 @deepseek-ai/dsh-tools
 *      标 [SKIP]、总数变少；基线取裸克隆值，否则开发机永远绿而 CI 永远红。
 *
 * 另外：初版基线采自 b77809d（那批「删掉正文校验链」提交）**之后**，没有逐条复核那 27 条
 * 被删断言里是否混着真断言。如果将来发现某个套件的基线偏低了，从这条备注追查。
 */
const SUITE_BASELINE = Object.freeze({
  'test-action-priority.mjs': 10,
  'test-admission-pipeline.mjs': 35,   // P1-4 新增
  'test-artifact-collect.mjs': 15,   // P0-5 新增
  'test-adapter-acid-uds.mjs': 30,
  'test-adapter-client.mjs': 42,      // P2-2 新增
  'test-adapter-milky.mjs': 83,
  'test-adapter-onebot12.mjs': 30,
  'test-adapter-qq-official.mjs': 128,
  'test-adapter-reconnect.mjs': 11,
  'test-adapter-reverse.mjs': 19,
  'test-adapter-satori.mjs': 70,
  'test-adapter.mjs': 24,
  'test-authority.mjs': 26,            // P1-4 新增
  // 本机实测 40；裸克隆会把 5 条标 [SKIP]，那部分由『自报总数 + 跳过数』的判据抵掉。
  'test-admin.mjs': 40,
  'test-bubbles.mjs': 16,
  'test-chunk.mjs': 15,
  'test-client.mjs': 197,
  'test-compat.mjs': 18,
  'test-composition.mjs': 20,         // R6 新增
  'test-config.mjs': 56,
  'test-flow-auth.mjs': 43,
  'test-flow-commands.mjs': 49,
  'test-flow-delivery.mjs': 27,      // P0-5 新增
  'test-flow-gate.mjs': 16,
  'test-flow-resume.mjs': 68,   // R1/R2：补 persona/style provider 热更新与 order 不撞号断言
  'test-flow-store.mjs': 17,
  'test-flow-wiring.mjs': 23,
  'test-gate-guard.mjs': 32,
  'test-gateway-routes.mjs': 33,     // P0-5 新增
  'test-group-actions.mjs': 35,
  'test-guard-proxy.mjs': 53,
  'test-history.mjs': 25,
  'test-hot-reload.mjs': 19,          // R5 新增
  'test-http.mjs': 31,
  'test-imagegen.mjs': 38,
  'test-imagemeta.mjs': 16,          // P0-5 新增
  'test-inbound-limits.mjs': 21,     // P0-5 新增
  'test-inline-placeholders.mjs': 58, // P1-4 新增（裸克隆 53：5 条工具断言需 dsh-tools）
  'test-interim.mjs': 14,
  'test-message-codec.mjs': 43,
  'test-model-pick.mjs': 20,         // P0-5 新增
  'test-model-router.mjs': 23,
  'test-notice-service.mjs': 62,     // P1-2 新增；+2：通知回合结算清理图片缓存
  'test-moli.mjs': 24,               // P0-5 新增
  'test-msgid-cache.mjs': 13,
  'test-outbound-placeholders.mjs': 145,
  'test-outbound-translator.mjs': 192,
  'test-outbox.mjs': 67,
  'test-outbound-wiring.mjs': 27,
  'test-observability.mjs': 21,       // R5 新增
  'test-owner-settings.mjs': 60,
  // 本机实测 172；裸克隆 26 条 SKIP 由上面的跳过数抵掉。
  'test-plugin.mjs': 191,
  'test-protocol-capabilities.mjs': 43, // P2-1 新增
  'test-proactive-round.mjs': 62,
  'test-proactive-wiring.mjs': 44,    // R6 后 30；+5 主动发言图提示/锚点；+9 qq_history 范围拉图/image_limit/配置化上限
  'test-proactive.mjs': 76,
  'test-qq-approval.mjs': 57,
  'test-qq-send-file.mjs': 42,
  'test-qq-bind.mjs': 20,
  'test-reply-context.mjs': 55,       // R4 新增；引用块纯构造/pre-step 注入 + 被回复图片隐藏提示
  'test-image-hint-context.mjs': 43, // P2-3 新增；+1：引用上下文无 pre-step 时的回退
  'test-qr-consistency.mjs': 10,
  'test-qr.mjs': 18,
  'test-routes-glue.mjs': 15,        // P0-5 新增
  'test-route-registry.mjs': 51,     // P2-2 新增
  'test-safety-fixes.mjs': 29,
  'test-security.mjs': 67,
  'test-session-archive.mjs': 57,
  'test-session-service.mjs': 62,
  'test-session-id.mjs': 5,
  'test-services-split.mjs': 53,      // P1-5 新增
  'test-sticker-gate.mjs': 25,
  'test-sticker.mjs': 101,
  'test-storage.mjs': 40,            // P2-2 新增
  'test-stream-bridge.mjs': 20,
  'test-target.mjs': 42,
  'test-tool-output.mjs': 8,
  'test-tool-registry.mjs': 32,      // P2-2 新增
  'test-totp-cli.mjs': 14,
  'test-totp.mjs': 43,
  'test-turn-queue.mjs': 36,
  'test-valve-assembly.mjs': 27,
  'test-vision-service.mjs': 18,     // P1-4 新增；+2：历史图片缓存写入与结算删除
  'test-websearch.mjs': 88,
});

/**
 * 裸克隆（缺 @deepseek-ai/dsh-tools）时，依赖宿主服务的断言会被标 [SKIP]、不计入通过。
 * 这里只列**受影响的套件**及其在该环境下的实测总数；其它套件两套数字相同，无需登记。
 *
 * 为什么单独一张表而不是「总数 + 跳过数」：`skip()` 一次调用守一整段，
 * test-plugin 的 6 次 skip() 对应 26 条 check —— 跳过数不能当额度用（见下面的判据注释）。
 */
const SUITE_BASELINE_SKIPPED = Object.freeze({
  'test-admin.mjs': 35,
  // 纯函数新套件（message-codec/outbound-placeholders/outbound-translator/target）不依赖 dsh-tools，
  // 裸克隆不会跳过断言；两套环境总数相同，同步登记以保持双表一致。
  'test-message-codec.mjs': 43,
  'test-outbound-placeholders.mjs': 145,
  'test-outbound-translator.mjs': 192,
  'test-outbox.mjs': 67,
  'test-outbound-wiring.mjs': 17,
  'test-target.mjs': 42,
  // 裸克隆里 test-plugin 少 26 条（缺 @deepseek-ai/dsh-tools 时 6 次 skip() 一共跳过 26 条 check）。
  // 本机 190 是**另一张表**，本机跑永远查不出这张表过期 —— CI 上才第一次暴露（164 vs 146）。
  'test-plugin.mjs': 165,
  // P0-5：test-imagegen 第 8 节的 qq_imgsearch 工具级行为断言需要 @deepseek-ai/dsh-tools，
  // 裸克隆里 7 条标 [SKIP]，本机 38 条全跑。
  'test-imagegen.mjs': 31,
  // P1-4 新套件：authority/admission/vision 是纯函数，两套环境相同；inline-placeholders
  // 的 4 条工具断言需要 @deepseek-ai/dsh-tools，裸克隆里标 [SKIP]（本机 47 / 裸克隆 43）。
  'test-authority.mjs': 26,
  'test-admission-pipeline.mjs': 35,
  'test-vision-service.mjs': 16,
  'test-inline-placeholders.mjs': 53,
  // P2-3 新套件是纯函数 + 假 agent，不依赖 dsh-tools，两套环境总数相同，同步登记。
  'test-image-hint-context.mjs': 43,
  // P2-2 新套件（storage / adapter-client / tool-registry / route-registry）全部是纯逻辑，
  // 不依赖 @deepseek-ai/dsh-tools，两套环境断言数相同，同步登记双表。
  'test-storage.mjs': 40,
  'test-adapter-client.mjs': 42,
  'test-tool-registry.mjs': 32,
  'test-route-registry.mjs': 51,
  // R4/R5/R6 新增套件同样是纯函数/假依赖，不依赖 @deepseek-ai/dsh-tools，双表数字相同。
  'test-reply-context.mjs': 55,
  'test-hot-reload.mjs': 19,
  'test-observability.mjs': 21,
  'test-composition.mjs': 20,
});

/** 套件自报的「N 通过 / M 失败」：捕获输出解析，用来交叉校验退出码。 */
// 套件自报有两套写法，都得认：
//   A) `N 通过 / M 失败`（多数套件）
//   B) `P/T 项通过`（另一批，T 是总数，失败数 = T - P）
const SELF_REPORT_A = /(\d+)\s*通过\s*\/\s*(\d+)\s*失败/;
const SELF_REPORT_B = /(\d+)\s*\/\s*(\d+)\s*项通过/;
//   C) `P/T checks passed`（三个适配器套件，共 202 项）——漏认它，这 202 项就对 CI 失明：
//      把 test-adapter 的 process.exit(1) 删掉后套件打印 23/24 + FAILED 却 exit 0，汇总照样 PASS。
const SELF_REPORT_C = /(\d+)\s*\/\s*(\d+)\s*checks passed/i;

function runSuite(file) {
  return new Promise((resolve) => {
    // 输出改成透传 + 同时抓一份文本：只看退出码是有盲区的——
    // 套件忘了 process.exit / 忘了 process.exitCode 时，断言全挂退出码仍是 0，
    // 汇总照样记 PASS（历史上就有套件这样漏了整片回归）。
    // 所以这里额外解析套件自己打的「N 通过 / M 失败」，两者一起判。
    const child = spawn(process.execPath, [join(root, 'test', file)], { cwd: root });
    let captured = '';
    const tee = (stream, sink) => {
      stream.on('data', (chunk) => {
        const text = String(chunk);
        if (captured.length < 8 * 1024 * 1024) captured += text;
        sink.write(chunk);
      });
    };
    tee(child.stdout, process.stdout);
    tee(child.stderr, process.stderr);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch (error) { /* 已退出 */ } }, SUITE_TIMEOUT_MS);
    child.on('exit', (code) => {
      clearTimeout(timer);
      // 取最后一次匹配（中途小结也可能打这几句，结尾那条才是最终结论）
      let selfFail = null;
      let selfTotal = null;
      const allA = captured.match(/\d+\s*通过\s*\/\s*\d+\s*失败/g);
      const allB = captured.match(/\d+\s*\/\s*\d+\s*项通过/g);
      const allC = captured.match(/\d+\s*\/\s*\d+\s*checks passed/gi);
      if (allA !== null && allA.length > 0) {
        const m = SELF_REPORT_A.exec(allA[allA.length - 1]);
        if (m !== null) { selfFail = Number(m[2]); selfTotal = Number(m[1]) + Number(m[2]); }
      } else if (allB !== null && allB.length > 0) {
        const m = SELF_REPORT_B.exec(allB[allB.length - 1]);
        if (m !== null) { selfFail = Number(m[2]) - Number(m[1]); selfTotal = Number(m[2]); }
      } else if (allC !== null && allC.length > 0) {
        const m = SELF_REPORT_C.exec(allC[allC.length - 1]);
        if (m !== null) { selfFail = Number(m[2]) - Number(m[1]); selfTotal = Number(m[2]); }
      }
      // 自报失败数 > 0 也判失败：这是对「退出码忘了设」的兜底。
      const selfReportedFailure = selfFail !== null && selfFail > 0;
      // 三项套件根本没打汇总行时，selfFail 为 null —— 以前这种「沉默套件」直接放行。
      // 现在要求每个套件都必须自报一次，否则视为不可验证（宁可真红，不要假绿）。
      const silent = selfTotal === null;
      // 项数基线：套件自报的总数低于历史值，说明有断言被删/被注释掉了。
      // 以前 run-all 只查「有没有失败」，b77809d 删了 27 条断言在 CI 里完全无声。
      //
      // **两套基线，按环境选** —— 不能靠「总数 + 跳过数」抵额度。
      //
      // 为什么不能用跳过数抵：`skip()` 是**一次调用守一整段**。test-plugin 有 6 次 skip() 调用，
      // 但被跳过的是 26 条 check（本机 172 → 裸克隆 146）。所以「另有 6 项跳过」+ 146 = 152 仍然
      // 对不上 172 —— 拿它当额度会直接把 CI 判红（而且提示文案会说「有断言被删了」，误导 reviewer）。
      //
      // 也不能像上一版那样「基线取裸克隆下限」：本机跳过 0，下限当基线等于把额度放大，
      // 实测在 test-proactive-round 上真删 3 条断言仍判 PASS。
      //
      // 所以：本机用自己的基线，裸克隆（缺 @deepseek-ai/dsh-tools）用 SKIPPED 那套。
      // 环境判定用「套件自报里有没有跳过」——只有那两个套件在裸克隆里会打「另有 N 项跳过」。
      const hasSkips = /（另有\s*\d+\s*项跳过/.test(captured);
      const baseline = (hasSkips === true ? SUITE_BASELINE_SKIPPED[file] : SUITE_BASELINE[file]);
      // 基线比对改成**精确相等**：以前只判 selfTotal < baseline，于是「末尾多印一行 999 通过」就能
      // 把总数虚增上去、shrunk 恒为 0，删掉的断言完全无声（第三轮审查实测出的逃逸通道）。
      // 精确相等同时堵住虚增与缩水；有意增删断言时按文档同步改 SUITE_BASELINE 即可。
      const delta = (baseline !== undefined && selfTotal !== null) ? (selfTotal - baseline) : 0;
      const shrunk = delta < 0 ? -delta : 0;
      const inflated = delta > 0 ? delta : 0;
      resolve({
        file,
        ok: code === 0 && timedOut !== true && selfReportedFailure !== true && silent !== true && shrunk === 0 && inflated === 0,
        code: code ?? -1,
        timedOut,
        selfFail,
        selfTotal,
        silent,
        shrunk,
        inflated,
        baselineUsed: baseline,
      });
    });
    child.on('error', (err) => { clearTimeout(timer); resolve({ file, ok: false, code: -1, err: String(err) }); });
  });
}

// 清单与目录双向核对：新增/改名 test 文件忘了登记会「永远不跑且全绿」（清单写死就是这个后果）。
const onDisk = readdirSync(join(root, 'test')).filter((f) => /^test-.*\.mjs$/.test(f)).sort();
const missingOnDisk = suites.filter((f) => onDisk.includes(f) !== true);
const notRegistered = onDisk.filter((f) => suites.includes(f) !== true);
const drift = missingOnDisk.length > 0 || notRegistered.length > 0;

// ───── 机制自身的两条约定（F3 的 DC-1：以前无守护，改坏了全套仍绿）─────
// ① 基线判据必须真的会判红 —— 把 shrunk 恒置 0 就等于把整个基线机制废掉，而没有任何测试会转红。
// ② 诊断出口只能暴露 state —— 回加 getSessionApi 会给出 getEntry 这种**会建会话**的写入口。
const selfSrc = readFileSync(join(root, 'test', 'run-all.mjs'), 'utf8');
const pluginSrc = readFileSync(join(root, 'lib', 'gateway', 'plugin.js'), 'utf8');
const conventionProblems = [];
if (selfSrc.indexOf('shrunk === 0 && inflated === 0') < 0) conventionProblems.push('基线判据里没有 shrunk === 0 && inflated === 0（机制被废掉了）');
// 两张基线表必须同时维护：只改 SUITE_BASELINE 而漏掉 SUITE_BASELINE_SKIPPED 时，
// 本机永远查不出（本机用另一张表），要到 CI 才暴露（这次就是 164 vs 146）。
// 这里锁住「两张表的差值恒等于已知的跳过条数」。
{
  const sourceLines = selfSrc.split('\n');
  const findInTable = (fromIndex, name) => {
    for (let i = fromIndex; i < sourceLines.length; i += 1) {
      const m = sourceLines[i].match(new RegExp("'" + name + "':\\s*(\\d+)"));
      if (m !== null) return Number(m[1]);
      if (sourceLines[i].trim() === '});') break;
    }
    return -1;
  };
  const fullAt = sourceLines.findIndex((l) => l.includes('const SUITE_BASELINE = Object.freeze('));
  const skipAt = sourceLines.findIndex((l) => l.includes('const SUITE_BASELINE_SKIPPED'));
  const pluginFull = fullAt < 0 ? -1 : findInTable(fullAt, 'test-plugin.mjs');
  const pluginSkipped = skipAt < 0 ? -1 : findInTable(skipAt, 'test-plugin.mjs');
  if (pluginFull > 0 && pluginSkipped > 0) {
    const knownSkip = 26;   // 裸克隆里 6 次 skip() 一共跳过 26 条 check
    if (pluginFull - pluginSkipped !== knownSkip) {
      conventionProblems.push('两张基线表不同步：test-plugin 本机 ' + pluginFull + ' / 裸克隆 ' + pluginSkipped
        + '，差值应为 ' + knownSkip + '（改了一边忘了另一边？）');
    }
  }
}
// 重试不得掩盖结构性失败 —— 删掉这段判断就等于重新打开「首跑缩水、次跑正常即 PASS」的通道。
if (selfSrc.indexOf('const structural = first.shrunk > 0 || first.inflated > 0 || first.silent === true') < 0) {
  conventionProblems.push('结构性失败的重试豁免不见了（首跑缩水 + 次跑正常会被判 PASS）');
}
if (selfSrc.indexOf('SUITE_BASELINE_SKIPPED') < 0) conventionProblems.push('缺少裸克隆专用基线 SUITE_BASELINE_SKIPPED');
// 诊断出口现在走 WeakMap 侧信道（`DIAGNOSTICS.set(ctx, { state })`），**不再靠 apply 的返回值**。
// 原因是 cordis 把 apply 的返回值当 effect 校验：普通对象会 `throw new TypeError("Invalid effect")`，
// 插件在生产装不上（而单测直接调 apply 不经 fiber.effect，于是全套绿、生产红）。
if (pluginSrc.indexOf('DIAGNOSTICS.set(ctx') < 0) conventionProblems.push('诊断出口不见了（应该 DIAGNOSTICS.set(ctx, …)）');
// apply 末尾不得出现 `return {…}` —— 那正是踩雷的写法。
if (/\n  return \{[^;]*\};\n\}/.test(pluginSrc) === true) conventionProblems.push('apply 又返回了普通对象（cordis 会抛 Invalid effect）');
// 侧信道里只能放 state：曾经给过 getConfig / getSessionApi，两个都不是只读的
// （getSessionApi().getEntry() 会建会话）。
const diagSetAt = pluginSrc.lastIndexOf('DIAGNOSTICS.set(ctx');
const diagStmt = diagSetAt < 0 ? '' : pluginSrc.slice(diagSetAt, diagSetAt + 120);
if (diagStmt.indexOf('getConfig') >= 0 || diagStmt.indexOf('getSessionApi') >= 0) conventionProblems.push('诊断出口里又出现了 getConfig / getSessionApi（不是只读）');
const conventionsOk = conventionProblems.length === 0;
if (drift === true) {
  console.log('清单与目录不一致：');
  if (missingOnDisk.length > 0) console.log('  清单里有但目录没有：' + missingOnDisk.join(', '));
  if (notRegistered.length > 0) console.log('  目录里有但清单没登记：' + notRegistered.join(', '));
}

const results = [];
for (const s of suites) {
  const first = await runSuite(s);
  if (first.ok === true) { results.push(first); continue; }
  // 结构性失败不重试：断言被删（shrunk）/ 总数虚增（inflated）/ 套件根本没自报（silent）
  // 都不是机器抖动，重试只会把证据洗掉 —— 实测「首跑少 3 项、次跑正常」会被判成 PASS。
  const structural = first.shrunk > 0 || first.inflated > 0 || first.silent === true;
  if (structural === true) {
    console.log('[hard-fail] ' + s + ' structural failure ('
      + (first.shrunk > 0 ? 'assertions-shrunk-by-' + String(first.shrunk) : '')
      + (first.inflated > 0 ? 'assertions-inflated-by-' + String(first.inflated) : '')
      + (first.silent === true ? 'no-self-report' : '')
      + '), retry skipped (retry cannot resurrect deleted assertions)');
    results.push(first);
    continue;
  }
  console.log('[warn] ' + s + ' first attempt failed (code=' + String(first.code) + (first.timedOut === true ? ', timed out' : '') + '), retrying once...');
  const retry = await runSuite(s);
  results.push(retry.ok === true ? Object.assign({}, retry, { retried: true }) : first);
}

console.log('\n===== 汇总 =====');
let okCount = 0;
for (const r of results) {
  console.log((r.ok ? "  [PASS] " : "  [FAIL] ") + r.file
    + (r.retried === true ? "（重试通过）" : "")
    + (r.timedOut === true ? "（超时 " + String(SUITE_TIMEOUT_MS / 1000) + "s 被杀）" : "")
    + (r.code === -1 ? "（无法启动" + (r.err ? "：" + r.err : "") + "）" : "")
    // 自报相关的两种失败原因要打出来，否则只看到一个 FAIL 不知道该改哪里。
    + (r.silent === true ? "（套件没有自报汇总行，判为不可验证）" : "")
    // 打印**实际使用的那张表**：裸克隆用 SUITE_BASELINE_SKIPPED、本机用 SUITE_BASELINE。
    // 以前一律打本机表，CI 上会显示「基线 190」而实际比的是 146，排障时被引到错的地方。
    + (r.shrunk !== undefined && r.shrunk > 0
      ? "（自报项数比基线少 " + String(r.shrunk) + " 项：有断言被删了？基线 " + String(r.baselineUsed) + "）"
      : "")
    + (r.inflated !== undefined && r.inflated > 0
      ? "（自报项数比基线多 " + String(r.inflated) + " 项：有断言被增了？基线 " + String(r.baselineUsed) + "）"
      : "")
    + (r.selfFail !== null && r.selfFail !== undefined && r.selfFail > 0
      ? "（自报失败 " + String(r.selfFail) + " 项）" : ""));
  if (r.ok) okCount += 1;
}
console.log(okCount + '/' + results.length + ' 套件通过');
if (drift === true) console.log('⚠️ 套件清单与 test/ 目录不一致（见上），可能有套件没跑到');
if (conventionsOk !== true) for (const p of conventionProblems) console.log('⚠️ ' + p);
process.exit(okCount === results.length && drift !== true && conventionsOk === true ? 0 : 1);
