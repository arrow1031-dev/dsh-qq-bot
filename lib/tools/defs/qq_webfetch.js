// 工具定义（从 lib/tools/index.js 的 registerTools 按工具拆出，只搬不改）。
import { renderQuota, renderSlot, ensureGuardProxy, clipFetchedText, classifyMoliFailure } from '../runtime.js';

export function createQqWebfetchTool(env) {
  const { defineTool, TAG, cfg, entryForAgent, net, meFindMoli, meMoliFetchText, describeError, ownerPrivateGate } = env;
  const log = (typeof env.log === 'function') ? env.log : (line) => console.log(TAG + ' ' + line);
  return defineTool({
      name: 'qq_webfetch',
      description: '抓取指定网页的原文/渲染文本（http/https，仅公网；出网代理由插件统一策略决定）。'
        + '聊天里有人丢链接（尤其只发一条 URL）、或搜索摘要不够回答时，主动抓正文读完再回，别只复述标题。'
        + '配置 moli.enabled 时改用 Moli 无头浏览器渲染抓取（可抓 SPA/JS 渲染页，需已安装并启用 dsh-moli 插件）。',
      parameters: {
        url: { type: 'string', description: '要抓取的网页地址（http/https，仅公网）' },
        max_chars: { type: 'number', description: '最多返回字符数（默认 40000）' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        const url = (args !== null && args !== undefined && typeof args.url === 'string') ? args.url.trim() : '';
        if (url === '') return { ok: false, error: 'qq_webfetch 需要 url（要抓取的网页地址）' };
        const wsCfg = (cfg().webSearch !== null && cfg().webSearch !== undefined) ? cfg().webSearch : {};
        const moliCfg = (cfg().moli !== null && cfg().moli !== undefined) ? cfg().moli : {};
        let cap = 40000;
        if (args !== null && args !== undefined) {
          const n = Math.floor(Number(args.max_chars));
          if (Number.isFinite(n) && n > 0) cap = n;
        }
        // Moli 是无头浏览器：它会跟随 3xx、加载子资源、跑页面里的 JS fetch。
        // 放行判据分两档：
        //   1. 拥有者私聊：一直可用（主人自己的机器，不需要额外条件）；
        //   2. QQ 会话里的访客（群聊 / 别人的私聊）：可用，但**必须挂着内网校验代理**——
        //      没有 guardProxy 就没有第二道闸，那种情况下继续只给拥有者。
        // 非 QQ 会话（Web UI / 任务板 / 子代理）仍然不放行：渲染是几十 MB 一次的重操作，
        // 模型循环里反复调用比群成员手动触发的风险大得多。
        const moliEntry = entryForAgent(exec !== null && exec !== undefined ? exec.agent : null);
        const moliOwnerPrivate = ownerPrivateGate(moliEntry) === '';
        // 访客要同时满足两个独立开关：允许访客渲染（allowGuest）+ 内网防护开着（guardProxy）。
        // 前者是"给不给用"，后者是"用的时候有没有第二道闸"，两者互不替代。
        const moliGuestOk = moliEntry !== null && moliEntry !== undefined
          && moliCfg.allowGuest !== false && moliCfg.guardProxy !== false;
        const moliAllowed = moliCfg.enabled === true && (moliOwnerPrivate === true || moliGuestOk === true);
        if (moliCfg.enabled === true && moliAllowed !== true) {
          let why = '非 QQ 会话';
          if (moliEntry !== null && moliEntry !== undefined) {
            why = moliCfg.allowGuest === false ? '「允许访客渲染」已关' : '访客渲染但内网防护已关';
          }
          log('moli 渲染本次未放行（' + why + '），退回普通抓取');
        }
        if (moliAllowed === true) {
          // 参数面复刻 dsh-moli 1.1.20：exePath / proxy / defaultTimeoutMs / maxChars / insecureTls，
          // 没配的项按它自己的默认值走（代理留空则透传 webSearch.proxy）。
          const quota = renderQuota(moliEntry === null || moliEntry === undefined ? 'console' : moliEntry.key, moliCfg.rateLimitPerMin);
          if (quota.ok !== true) {
            const limit = Number(moliCfg.rateLimitPerMin);
            return { ok: false, url, rateLimited: true, error: 'moli 渲染太频繁：本会话每分钟最多 ' + String(limit) + ' 次，请 ' + String(quota.waitSec) + ' 秒后再试（普通抓取不受限）' };
          }
          const moliExePath = (typeof moliCfg.exePath === 'string') ? moliCfg.exePath.trim() : '';
          if (meFindMoli(moliExePath) === undefined) {
            return { ok: false, url, moliUnavailable: true, error: 'Moli 引擎未找到（标准位置与 PATH 里都没有 moli 可执行文件）：先用 dsh-moli 装好引擎，再点设置页卡片的「检测」；引擎装在别处的话，在卡片「高级设置」里填引擎路径' };
          }
          const moliProxy = (typeof moliCfg.proxy === 'string') ? moliCfg.proxy.trim() : '';
          // moli 的「上游代理」是覆盖/透传语义（用户显式配置，不归网络阀门管）：
          // 自己的 moli.proxy 优先，留空则透传 webSearch.proxy。普通抓取路径完全不碰这个值。
          const moliUpstream = moliProxy !== '' ? moliProxy : ((typeof wsCfg.proxy === 'string') ? wsCfg.proxy.trim() : '');
          // 全局并发闸：跨会话的上限。超了直接回忙，不排队——
          // 排队会把等待时间算进 moli 自己的 -t 里，反而更容易超时。
          const releaseRender = renderSlot(moliCfg.maxConcurrentRenders);
          if (releaseRender === null) {
            const capRun = Number(moliCfg.maxConcurrentRenders);
            return { ok: false, url, busy: true, error: 'moli 渲染正忙：全局同时最多 ' + String(capRun) + ' 个在跑（可在卡片「高级设置」里调这个上限），请过几秒再试；普通抓取不受这条限制' };
          }
          try {
            // 内网防护：默认把 moli 的全部流量收进本地校验代理（用户配的代理作为它的上游）。
            let guardPort = 0;
            if (moliCfg.guardProxy !== false) {
              try {
                guardPort = await ensureGuardProxy(moliUpstream, (line) => log(line));
              } catch (error) {
                return { ok: false, url, error: '内网防护代理启动失败：' + describeError(error) + '（可在设置页卡片「高级设置」里关掉内网防护）' };
              }
            }
            try {
              const got = await meMoliFetchText(url, {
                proxy: moliUpstream,
                guardPort: guardPort,
                timeoutMs: moliCfg.defaultTimeoutMs,
                maxChars: moliCfg.maxChars,
                exePath: moliExePath,
                insecureTls: moliCfg.insecureTls === true,
              });
              const text = clipFetchedText(String(got ?? ''), cap);
              // 空输出不再当成功：moli 拿到 200 却渲染不出内容时，多半是页面要登录/纯壳，
              // 也可能上游代理已经断了——两种情况都不该让模型以为"页面就是空的"。
              if (text === '') return classifyMoliFailure(url, { exitCode: null, stdout: '', stderr: '渲染结果为空' });
              return { ok: true, url, via: 'moli 渲染', text };
            } catch (error) {
              return classifyMoliFailure(url, error);
            }
          } finally {
            releaseRender();
          }
        }
        try {
          // 意图：走代理（阀门决定用哪个；没配代理时阀门自己直连）。
          // 只认阀门的「接口一：网络流量管控」——工具不持有代理串，只说意图。
          const egress = (net !== null && net !== undefined && net.traffic !== null && net.traffic !== undefined)
            ? net.traffic : null;
          if (egress === null || typeof egress.fetchText !== 'function') {
            return { ok: false, url, error: '网络阀门未装配：qq_webfetch 需要 valves.network 注入才能抓取' };
          }
          const got = await egress.fetchText(url, { useProxy: true, timeoutMs: 15000 });
          const text = clipFetchedText(typeof got.text === 'string' ? got.text : '', cap);
          return { ok: got.status >= 200 && got.status < 300, url, status: got.status, via: 'http', text: text === '' ? '（抓取到空响应体）' : text };
        } catch (error) {
          return { ok: false, url, error: '抓取失败：' + describeError(error) };
        }
      },
  });
}
