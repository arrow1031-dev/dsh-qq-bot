// 工具定义（从 lib/tools/index.js 的 registerTools 按工具拆出，只搬不改）。
import { generateImage, generationsUrl, saveImage, referenceToDataUrl } from '../imagegen.js';
import { publicFetch } from '../../shared/http.js';
import { isOwnerId } from '../../api/authority.js';
import { currentSpeaker, resolveDrawTarget } from '../runtime.js';
import { resolveAdapterClient } from '../../gateway/adapter-client.js';
import { storage as defaultStorage } from '../../shared/storage.js';

export function createQqDrawTool(env) {
  const { defineTool, TAG, cfg, entryForAgent, storage: envStorage, describeError, replyMedia, hasOutbound, deliverEnvelope } = env;
  const adapter = resolveAdapterClient(env);
  const storage = (envStorage !== null && envStorage !== undefined && typeof envStorage.subdir === 'function') ? envStorage : defaultStorage;
  const qqImagesDir = () => storage.subdir('qq-images');
  const log = (typeof env.log === 'function') ? env.log : (line) => console.log(TAG + ' ' + line);
  return defineTool({
      name: 'qq_draw',
      description: '按文字描述画一张图（调用设置里填写的生图 API），可直接发到当前 QQ 会话。'
        + '用户说「画一个」「来张图」「生成一张」或聊到某个画面很适合出图时，直接画好发过去，别反问「要不要画」；一次一张，别刷屏。'
        + '画之前先把画面想清楚：主体、动作、场景、风格、光线。'
        + '想把图和文字混在同一条消息里：传 send=false（不直接发），结果会返回行内占位符（如 [/img/]；同回合多张按返回的 [/img#2/] 等编号），把占位符原样写进你的回复正文对应位置即可按顺序与前后文字在同一消息内发出（可用 [/br/] 拆成多个气泡；不支持的协议会降级为文字标签）。'
        + '接口地址 / key / 模型 / 重试次数在「插件 → 已安装 → QQ 机器人 → 能力 → 识图与绘图」里配，配置缺失时本工具会明确报错。',
      parameters: {
        prompt: { type: 'string', required: true, description: '画面描述（越具体越好）' },
        model: { type: 'string', description: '模型 id（留空 = 设置里的默认模型）' },
        size: { type: 'string', description: '尺寸，如 1024x1024 / 1024x1536（留空 = 设置里的默认值）' },
        reference: { type: 'string', description: '参考图：公网 URL，或 qq-images 目录下的本地图片（保持同一人物形象用）' },
        caption: { type: 'string', description: '发图时一起说的那句话（留空 = 只发图）' },
        send: { type: 'boolean', description: '是否直接发到当前 QQ 会话（默认 true）；false = 不直接发，返回行内占位符（如 [/img/]）由回复正文嵌入' },
        message_type: { type: 'string', description: 'group 或 private（默认当前会话）' },
        target_id: { type: 'string', description: '群号或 QQ 号（默认当前会话）' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        // 这个工具会把图发到参数指定的任意群/人，和 qqbot 同级；非 QQ 会话默认不许，
        // 只在开启了 admin.allowConsole 时才放行（否则 Web UI 会话/子代理都能拿它当外发通道）。
        const drawCaller = entryForAgent(exec !== null && exec !== undefined ? exec.agent : null);
        if ((drawCaller === null || drawCaller === undefined) && cfg().admin.allowConsole !== true) {
          return { ok: false, error: 'qq_draw 只能在 QQ 会话里用（Web UI 会话要开 admin.allowConsole）' };
        }
        // 除了「在 QQ 会话里」，还必须是拥有者本人：它会烧生图额度、并以 bot 身份把图发出去。
        // 只靠访客白名单兜不住——主人一旦把它加进 auth.guestToolAllow，任何群成员都能用。
        const drawWho = (drawCaller === null || drawCaller === undefined) ? null : currentSpeaker(drawCaller);
        if (drawWho !== null && drawWho !== undefined) {
          if (isOwnerId(cfg(), drawWho.userId) !== true) {
            return { ok: false, error: 'qq_draw 只给拥有者用（生图额度与 bot 身份外发都算主人的）' };
          }
        }
        const conf = (cfg().imageGen !== null && cfg().imageGen !== undefined) ? cfg().imageGen : {};
        if (conf.enabled !== true) return { ok: false, error: '生图未启用：到「插件 → 已安装 → QQ 机器人 → 能力 → 识图与绘图」打开开关' };
        const prompt = (typeof args.prompt === 'string') ? args.prompt.trim() : '';
        if (prompt === '') return { ok: false, error: 'prompt 不能为空' };
        if (generationsUrl(conf.baseUrl) === '') {
          return { ok: false, error: '未填写生图 API 地址（插件 → 已安装 → QQ 机器人 → 能力 → 识图与绘图 → 生图 API 地址）' };
        }
        let apiKey = (typeof conf.apiKey === 'string') ? conf.apiKey : '';
        if (apiKey === '') {
          const envName = (typeof conf.apiKeyEnv === 'string' && conf.apiKeyEnv !== '') ? conf.apiKeyEnv : 'IMAGE_API_KEY';
          const fromEnv = process.env[envName];
          apiKey = (typeof fromEnv === 'string') ? fromEnv : '';
        }
        let reference = null;
        if (typeof args.reference === 'string' && args.reference.trim() !== '') {
          try { reference = await referenceToDataUrl(args.reference, qqImagesDir()); }
          catch (error) { return { ok: false, error: describeError(error) }; }
        }
        const result = await generateImage({
          baseUrl: conf.baseUrl,
          apiKey: apiKey,
          model: (typeof args.model === 'string' && args.model !== '') ? args.model : (conf.model || ''),
          size: (typeof args.size === 'string' && args.size !== '') ? args.size : (conf.size || ''),
          prompt: prompt,
          reference: reference === null ? null : [reference],
          timeoutMs: conf.timeoutMs,
          maxAttempts: conf.maxAttempts,
          retryIntervalMs: conf.retryIntervalMs,
          poll: conf.poll !== false,
          pollIntervalMs: conf.pollIntervalMs,
          maxPolls: conf.maxPolls,
          // 会话回合被取消/中断时立刻停掉请求，不再等满「超时 × 重试次数 + 轮询」。
          signal: (exec !== null && exec !== undefined && exec.signal !== undefined) ? exec.signal : undefined,
          onLog: (line) => log('[qq_draw] ' + line),
        });
        if (result.ok !== true) return { ok: false, error: result.error, attempts: result.attempts };

        let bytes = null;
        try {
          if (typeof result.b64 === 'string' && result.b64 !== '') {
            bytes = Buffer.from(result.b64, 'base64');
          } else if (typeof result.url === 'string' && result.url !== '') {
            // 生图接口返回的 url 同样是外部输入：走 publicFetch（公网校验 + 上限），不直连。
            const res = await publicFetch(result.url, { binary: true, timeoutMs: 30000, maxBytes: 8 * 1024 * 1024 });
            if (res.status < 200 || res.status >= 300) return { ok: false, error: '图片下载失败 HTTP ' + res.status };
            bytes = Buffer.from(res.body);
          }
        } catch (error) {
          return { ok: false, error: '获取图片失败：' + describeError(error) };
        }
        if (bytes === null || bytes.length === 0) return { ok: false, error: '接口没有返回图片数据' };

        let saved = '';
        try { saved = await saveImage(storage.subdir('qq-images/gen'), bytes, storage); }
        catch (error) { return { ok: false, error: '存图失败：' + describeError(error) }; }

        if (args.send === false) {
          let placeholder = '';
          const mediaEntry = entryForAgent(exec !== null && exec !== undefined ? exec.agent : null);
          const mediaTarget = resolveDrawTarget(mediaEntry, args.message_type, args.target_id);
          if (replyMedia !== null && replyMedia !== undefined && typeof replyMedia.add === 'function' && mediaTarget !== null) {
            try {
              const added = replyMedia.add(mediaTarget.messageType + '-' + mediaTarget.targetId, {
                kind: 'image', label: '图片', data: { file: 'base64://' + bytes.toString('base64') },
              });
              placeholder = added.token;
            } catch { placeholder = ''; }
          }
          return { ok: true, saved_path: saved, bytes: bytes.length, attempts: result.attempts, sent: false,
            ...(placeholder !== '' ? { placeholder, note: '把占位符原样写进回复正文对应位置，可在同一条消息里行内发出这张图（[/br/] 可拆成多个气泡）；不需要就别写' } : {}) };
        }
        const entry = entryForAgent(exec !== null && exec !== undefined ? exec.agent : null);
        const drawTarget = resolveDrawTarget(entry, args.message_type, args.target_id);
        if (drawTarget === null) {
          return { ok: true, saved_path: saved, bytes: bytes.length, attempts: result.attempts, sent: false,
            warning: '不知道要发到哪个会话，图已存到本地' };
        }
        const messageType = drawTarget.messageType;
        const targetId = drawTarget.targetId;
        const caption = (typeof args.caption === 'string') ? args.caption.trim() : '';
        if (hasOutbound() === true) {
          const content = [];
          if (caption !== '') content.push({ type: 'text', text: caption });
          content.push({ type: 'image', data: { file: 'base64://' + bytes.toString('base64') } });
          const delivered = await deliverEnvelope({
            to: { kind: messageType === 'group' ? 'group' : 'private', id: targetId },
            content,
            meta: { source: { kind: 'tool', toolName: 'qq_draw' } },
          });
          return {
            ok: true, saved_path: saved, bytes: bytes.length, attempts: result.attempts,
            sent: delivered.ok === true, message_type: messageType, target_id: targetId,
          };
        }
        const message = [];
        if (caption !== '') message.push({ type: 'text', data: { text: caption } });
        message.push({ type: 'image', data: { file: 'base64://' + bytes.toString('base64') } });
        const written = await adapter.sendFrameAsync({ type: 'send', message_type: messageType, target_id: targetId, message: message }, 15000);
        return {
          ok: true, saved_path: saved, bytes: bytes.length, attempts: result.attempts,
          sent: written === true, message_type: messageType, target_id: targetId,
        };
      },
  });
}
