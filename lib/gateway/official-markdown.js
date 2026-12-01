/**
 * [本地补丁 2026-12-02] 官方 QQ Bot 的原生 markdown 支持。
 *
 * 背景（实测）：qq-official 适配器本身一直支持 msg_type=2（markdown，还能带 keyboard），
 * 但「看不到 markdown 渲染」是三处叠加造成的：
 *   1) 插件侧 sendReply 只发 text（适配器走 msg_type=0），markdown 参数从没被传过；
 *   2) 默认 stylePrompt 明写「回复会原样显示在手机聊天界面，不经过 Markdown 渲染。一律纯文本」，
 *      模型被要求不准用 markdown，前端渲染再好也没内容可渲；
 *   3) 官方 markdown 需要机器人在开放平台开通「markdown 消息」权限，未开通时 API 直接报错，
 *      旧代码一报错就整条回复丢失（没有回退）。
 *
 * 本模块把「开关 + 提示词」收在一处，供 sendReply（发送侧）与 turn-runtime（提示词侧）共用。
 */

/** 开了原生 markdown 后追加到 stylePrompt 后面的提示（覆盖原来「一律纯文本」的约束）。 */
export const MARKDOWN_STYLE_HINT = [
  '本次回复会以 QQ 原生 markdown 渲染，上面「一律纯文本」的限制不再适用：',
  '可以用标题、有序/无序列表、**加粗**、`行内代码`、```代码块``` 和 > 引用。',
  '仍然不要用表格、图片语法和 HTML；单条尽量控制在 600 字内（过长会自动分条，分条可能切断排版）。',
  '只是寒暄或一句半句的回答，不必强行排版。',
].join('\n');

/**
 * 是否对当前配置启用「官方原生 markdown」。
 *
 * 只在 qq-official 协议下生效：其它协议（onebot/satori/milky）的 markdown 走各自适配器，
 * 这里不做任何假设。默认开启，配置里显式写 false 才关。
 *
 * @param {any} config 插件运行时配置
 * @returns {boolean}
 */
export function officialMarkdownEnabled(config) {
  if (config === null || config === undefined) return false;
  if (config.protocol !== 'qq-official') return false;
  const reply = config.reply;
  if (reply === null || reply === undefined || typeof reply !== 'object') return false;
  return reply.officialMarkdown !== false;
}
