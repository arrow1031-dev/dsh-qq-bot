// 工具定义（从 lib/tools/index.js 的 registerTools 按工具拆出，只搬不改）。

export function createQqImgsearchTool(env) {
  const { defineTool, cfg, entryForAgent, net, runImageSearch, uploadToHost, imgSearchSoutubotFile, imgSearchTraceMoeFile, meIsAllowedImageFile, describeError } = env;
  return defineTool({
      name: 'qq_imgsearch',
      description: '图片反搜（Reverse Image Search）：给定公网图片 URL 或本地图片文件，返回来源列表（url/title/snippet）。'
        + '有人发图并问「这是谁」「出自哪」「什么梗」，或图里的内容认不出来时，主动反搜再答；聊天里贴的公网图片 URL 直接传 url。'
        + '本地文件会先上传图床（zixiaoyun/scdn/uguu 加权随机）拿公网 URL 再反搜；上传失败回退文件直传 TraceMoe。'
        + '引擎：TraceMoe/IQDB（直连）+ Yandex/Tineye/Copyseeker/SauceNAO（代理）。'
        + 'kind=comic 时优先 Soutubot（搜图Bot酱，本子/漫画局部）+ SauceNAO，通用引擎兜底。'
        + '全部请求走出网统一策略（代理由插件决定，留空直连、非空走 http 代理）。',
      parameters: {
        url: { type: 'string', description: '公网图片 URL（http/https，仅公网地址；与 file 二选一）' },
        file: { type: 'string', description: '本地图片文件路径（限 qq-images 目录内；与 url 二选一）' },
        max_results: { type: 'number', description: '最多返回结果数（1-10，默认 5）' },
        kind: { type: 'string', description: '搜索模式：auto（默认，通用引擎排序）/ comic（漫画/本子截图，优先 Soutubot+SauceNAO）' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        const imageUrl = (args !== null && args !== undefined && typeof args.url === 'string') ? args.url.trim() : '';
        const filePath = (args !== null && args !== undefined && typeof args.file === 'string') ? args.file.trim() : '';
        // 本地文件只允许「当前会话自己落盘的图」+ 共用的生成图目录（见 meIsAllowedImageFile）。
        const callerEntry = entryForAgent(exec !== null && exec !== undefined ? exec.agent : null);
        const callerSessionId = (callerEntry !== null && callerEntry !== undefined && callerEntry.sessionId) ? callerEntry.sessionId : '';
        if (imageUrl === '' && filePath === '') return { ok: false, error: 'qq_imgsearch 需要 url（公网图片地址）或 file（本地图片路径）' };
        const imgCfg = (cfg().imgSearch !== null && cfg().imgSearch !== undefined) ? cfg().imgSearch : {};
        if (imgCfg.enabled === false) return { ok: false, error: 'imgSearch 已关闭（设置页可开启）' };
        // 设置页那个「每次最多几条」以前是装饰：这里写死从 5 起算。
        let cap = Number.isFinite(Number(imgCfg.maxResults)) ? Math.max(1, Math.min(10, Math.floor(Number(imgCfg.maxResults)))) : 5;
        if (args !== null && args !== undefined) {
          const n = Math.floor(Number(args.max_results));
          if (Number.isFinite(n)) cap = Math.max(1, Math.min(10, n));
        }
        try {
          const opts = {
            saucenaoKey: cfg().imgSearch && typeof cfg().imgSearch.saucenaoKey === 'string' ? cfg().imgSearch.saucenaoKey.trim() : '',
            weightedShuffle: cfg().imgSearch && cfg().imgSearch.weightedShuffle === true,
            kind: typeof args.kind === 'string' ? args.kind.trim() : '',
            net,   // 引擎可用性要问阀门（有没有配代理），不给工具自己判断
          };
          let sources;
          let via = '';
          if (opts.kind === 'comic' && imageUrl === '' && filePath !== '') {
            // 漫画模式 + 本地文件：soutubot 直接传文件（不上图床），失败/无结果回退 TraceMoe 文件直传。
            const allowed1 = meIsAllowedImageFile(filePath, callerSessionId);
            if (allowed1 === '') return { ok: false, error: 'file 仅允许本会话在 qq-images 下的图片（或共用的 gen 目录），拒绝：' + filePath };
            try {
              sources = await imgSearchSoutubotFile(allowed1, cap);
              via = 'soutubot 直传文件';
            } catch (error) {
              via = 'soutubot 直传失败（' + (error instanceof Error ? error.message : String(error)) + '），回退 TraceMoe 文件直传';
            }
            if (!Array.isArray(sources) || sources.length === 0) sources = await imgSearchTraceMoeFile(allowed1, cap);
          } else if (imageUrl !== '') {
            sources = await runImageSearch(imageUrl, cap, opts);
          } else {
            const allowed2 = meIsAllowedImageFile(filePath, callerSessionId);
            if (allowed2 === '') return { ok: false, error: 'file 仅允许本会话在 qq-images 下的图片（或共用的 gen 目录），拒绝：' + filePath };
            let uploaded = null;
            let uploadError = '';
            try { uploaded = await uploadToHost(allowed2); } catch (error) { uploadError = error instanceof Error ? error.message : String(error); }
            if (uploaded !== null) {
              via = '图床(' + uploaded.host + ') ' + uploaded.url;
              sources = await runImageSearch(uploaded.url, cap, opts);
            } else {
              via = '图床上传失败，回退文件直传 TraceMoe（' + uploadError + '）';
              // 这个分支在 allowed2 的作用域里：必须用它（allowed1 只存在于上面的漫画分支）。
              sources = await imgSearchTraceMoeFile(allowed2, cap);
            }
          }
          if (sources.length === 0) return { ok: true, count: 0, sources: [], via, text: '（未找到匹配来源）' };
          const text = sources.map((s, i) => (i + 1) + '. ' + (s.title ? s.title : s.url)
            + '\n   ' + s.url + (s.snippet ? '\n   ' + s.snippet : '')).join('\n');
          return { ok: true, count: sources.length, sources, via, text };
        } catch (error) {
          return { ok: false, error: describeError(error) };
        }
      },
  });
}
