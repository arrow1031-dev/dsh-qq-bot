// 工具定义（从 lib/tools/index.js 的 registerTools 按工具拆出，只搬不改）。
import { classifySearchError, SEARCH_KIND_LABELS } from '../websearch.js';
import { isTrustedSearchCaller } from '../runtime.js';

export function createQqWebsearchTool(env) {
  const { defineTool, cfg, ctx, entryForAgent, runWebSearch, describeError, log } = env;
  return defineTool({
      name: 'qq_websearch',
      description: '联网搜索：按关键词搜索网页，返回带摘录的来源列表（url/title/snippet）。'
        + '后端按设置里的「搜索后端优先级」依次尝试（DeepSeek Search API / 智谱 GLM / 免 Key 多引擎等），失败自动降级。'
        + '拿不准的事实就先搜再答，别凭记忆编：人物/物品身份、时事、版本号、价格、评分、番剧/作品信息、专有名词都算；'
        + '用户问「真的吗」「查一下」「现在呢」时更该搜。调用前把问题提炼成简洁关键词，结果不够就换词多搜几次。'
        + '抓取指定网页请用 qq_webfetch（本工具只负责搜索）。',
      parameters: {
        query: { type: 'string', description: '搜索关键词（提炼后的短语）' },
        per_query: { type: 'number', description: '单条查询最多保留几条来源（1-50，默认取设置里的「每查询返回条数」）' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        const query = (args !== null && args !== undefined && typeof args.query === 'string') ? args.query.trim() : '';
        if (query === '') return { ok: false, error: 'qq_websearch 需要 query 关键词' };
        const perQuery = Number(args !== null && args !== undefined ? args.per_query : NaN);
        // 取消信号透传：用户点「停止」时不该继续把一整串后端跑到超时。
        const signal = (exec !== null && exec !== undefined && exec.signal !== undefined) ? exec.signal : undefined;
        // 偶发的传输/解码失败重试一次，仍失败再返回错误给模型。
        // 「余额不足」不重试：再打一次还是同一份 key、同一个 402，只会白等 500ms。
        let lastError = '';
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            // \`trustedTavily\`：拥有者本人（或私聊场景）才允许动用主人配的 Tavily key。
            // 群里的访客调用同一个工具，但拿不到付费额度（见 websearch.js 的 meFreeBackendSearch）。
            const searchCtx = Object.assign({}, ctx,
              { trustedTavily: isTrustedSearchCaller(exec, entryForAgent) },
              typeof log === 'function' ? { searchLogger: log } : {});
            const sources = await runWebSearch(query, cfg().webSearch ?? {}, Number.isFinite(perQuery) ? perQuery : undefined, searchCtx, signal);
            if (sources.length === 0) return { ok: true, count: 0, sources: [], text: '（搜索无结果）' };
            const text = sources.map((s, i) => (i + 1) + '. ' + (s.title ? s.title : s.url)
              + '\n   ' + s.url + (s.snippet ? '\n   ' + s.snippet : '')).join('\n');
            // provider 报「实现端截断了结果」时要让模型知道：否则它会把「只拿到 3 条」
            // 当成「世界上只有 3 条」，进而把「没搜到」写成结论。
            const truncated = sources.truncated === true;
            const body = truncated
              ? text + '\n\n（后端报告结果被截断：这只是部分结果，需要更全的话可以换更具体的关键词再搜一次）'
              : text;
            return { ok: true, count: sources.length, sources, ...(truncated ? { truncated: true } : {}), text: body };
          } catch (error) {
            lastError = describeError(error);
            // 用户取消不重试：再跑一次只会让「停止」更慢，而且第二次也必然被拒。
            if (signal !== undefined && signal !== null && signal.aborted === true) break;
            // 余额不足 / 凭据无效 / 被限流同样不重试：这三类都不会因为等 500ms 就好转。
            // 编排层失败时抛的是**聚合错误**（文本是各家归因拼出来的），直接对这段文本再分类
            // 会全部落回「调用失败」——所以优先用 error.searchKinds 这个结构化结论。
            const kinds = (Array.isArray(error !== null && error !== undefined ? error.searchKinds : undefined))
              ? error.searchKinds
              : [classifySearchError(error).kind];
            const stop = kinds.find((kind) => kind === 'no-balance' || kind === 'auth' || kind === 'rate-limit' || kind === 'credential');
            if (stop !== undefined) {
              lastError += '（' + (SEARCH_KIND_LABELS[stop] !== undefined ? SEARCH_KIND_LABELS[stop] : stop) + '；这一类不会因重试好转，已跳过重试）';
              break;
            }
            if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
        return { ok: false, error: lastError };
      },
  });
}
