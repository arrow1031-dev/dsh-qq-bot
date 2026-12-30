/**
 * 模型可见的「回复格式」提示（P1-4）：告诉模型可以用行末 [切] 拆消息、行内媒体占位符
 * 怎么用，以及字面量转义写法（\[切] / \[图片]）。
 *
 * 文本由当前配置派生（协议能力 + reply.inlineSequence），配置不变时输出逐字稳定——
 * 挂在 systemPrompt 的独立 section（qq:reply-hints，provider 函数）上，不随回合变化，
 * 不会破坏 prompt 缓存；也不修改用户可编辑的 stylePrompt 静态段。
 */
import { capabilitiesOf } from '../shared/protocol-capabilities.js';

/**
 * @param {any} cfg 插件配置（只读 protocol / reply.inlineSequence）
 * @returns {string}
 */
export function buildReplyHints(cfg) {
  const conf = (cfg !== null && typeof cfg === 'object') ? cfg : {};
  const caps = capabilitiesOf(conf);
  const lines = [];
  lines.push('【消息格式】想把一条回复拆成多条 QQ 消息时，在要断开的那一行行末写 [切]（别名 [换条]），例如「第一句[切]⏎第二句」；只在行末/文末生效，行中间的 [切] 按普通文字保留。只想在同一个气泡内换行就写 [/br/]，不会拆气泡。想输出字面的 [切] 或 [/br/] 写 \\[切] 或 \\[/br/]。');
  if (caps.inlineOrder === 'none') {
    if (caps.inlineSequence === true) {
      lines.push('【行内媒体】工具返回的行内占位符（如 [/img/]；同回合多张按各自返回值使用 [/img]、[/img#2/] 等编号）可以写进回复正文对应位置；当前协议不支持单帧交错，会按顺序拆成多条消息发送（文本→媒体→文本）。同回合绘图和表情包可以一起用，各用各自返回的占位符；[/br/] 用于气泡内换行。想输出字面占位符写 \\[/img/]。');
    } else {
      lines.push('【行内媒体】工具返回的行内占位符（如 [/img/]；同回合多张按各自返回值使用 [/img]、[/img#2/] 等编号）在当前协议下会原地降级为文字标签（不会真正发图）；要发图请让工具直接发送（send 保持默认 true）。想输出字面占位符写 \\[/img/]。');
    }
  } else {
    lines.push('【行内媒体】工具返回的行内占位符（如 [/img/]；同回合多张按各自返回值使用 [/img]、[/img#2/] 等编号）可以写进回复正文任意位置：发送时按出现顺序与前后文字还原到同一条消息（同一气泡内文本/媒体保序），不要另起一条只发媒体；同回合绘图和表情包可以放在同一条回复里，各用各自返回的占位符，[/br/] 用来在气泡内换行。没有对应工具结果时不会把占位符原样发到 QQ。想输出字面占位符写 \\[/img/]。');
  }
  return lines.join('\n');
}
