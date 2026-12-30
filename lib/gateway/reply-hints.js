/**
 * 模型可见的「回复格式」提示（P1-4）：告诉模型可以用 [/br/] 拆消息/分气泡（任意位置；旧 [切] 兼容行末）、
 * HTML 风格行内媒体占位符，以及字面量转义写法（\[/br/] / \[/img/]）。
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
  lines.push('【消息格式】想把一条回复拆成多条 QQ 消息（多个气泡）时，在要断开的位置写 [/br/]，任意位置都生效，例如「第一句[/br/]第二句」或「第一句[/br/]⏎第二句」；后面的换行会被吃掉。同一气泡内需要换行就直接写换行。想输出字面的 [/br/] 写 \\[/br/]。');
  if (caps.inlineOrder === 'none') {
    if (caps.inlineSequence === true) {
      lines.push('【行内媒体】工具返回的行内占位符（如 [/img/]；同回合多张按各自返回值使用 [/img]、[/img#2/] 等编号）可以写进回复正文对应位置；当前协议不支持单帧交错，会按顺序拆成多条消息发送（文本→媒体→文本）。同回合绘图和表情包可以一起用，各用各自返回的占位符；[/br/] 用于拆成多个气泡。想输出字面占位符写 \\[/img/]。');
    } else {
      lines.push('【行内媒体】工具返回的行内占位符（如 [/img/]；同回合多张按各自返回值使用 [/img]、[/img#2/] 等编号）在当前协议下会原地降级为文字标签（不会真正发图）；要发图请让工具直接发送（send 保持默认 true）。想输出字面占位符写 \\[/img/]。');
    }
  } else {
    lines.push('【行内媒体】工具返回的行内占位符（如 [/img/]；同回合多张按各自返回值使用 [/img]、[/img#2/] 等编号）可以写进回复正文任意位置：发送时按出现顺序与前后文字还原到同一条消息（同一气泡内文本/媒体保序），不要另起一条只发媒体；同回合绘图和表情包可以放在同一条回复里，各用各自返回的占位符；[/br/] 用于把后续内容拆成下一个气泡。没有对应工具结果时不会把占位符原样发到 QQ。想输出字面占位符写 \\[/img/]。');
  }
  return lines.join('\n');
}
