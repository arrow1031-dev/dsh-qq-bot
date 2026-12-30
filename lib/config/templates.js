// 设置页模板（*-set.json）与整页骨架的自动发现/归一/排序。
// 只搬不改：所有字段路径/标签页/priority 的加载期护栏仍由 schema.js 统一执行。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SET_SUFFIX, LIB_ROOT } from './constants.js';
import { listOwnerFiles } from './discover.js';

const HERE = LIB_ROOT;

// ------------------------------------------------------------ 设置页模板（自动发现）
// 设置页的字段也不写死在客户端 bundle 里：**谁拥有这组配置，谁连「怎么编辑它」一起拥有**。
// 与默认值同一个目录、同一个前缀，只是后缀不同：
//   lib/tools/websearch-conf.json   默认值
//   lib/tools/websearch-set.json    设置页里这些字段怎么显示
//
// 加一个字段 = 往对应 -set.json 里加一条，客户端的 settings.js 一行都不用改。
//
// 形状（path 一律写绝对路径，不做「相对 group」的隐式约定，少一层猜）：
//   { "group": "webSearch",
//     "fields": [ { "path": ["webSearch","perQuery"], "label": "每查询条数",
//                   "kind": "number", "tab": "capability", "subtab": "retrieval",
//                   "hint": "…", "when": { "…": "…" } } ] }

// kind 决定用哪个控件。moli / qqbind / qr / sticker / clocks 这几类不是普通输入框，
// 而是整块的自定义组件（moli 卡片 / 扫码绑定 / 二维码 / 表情包卡片 / 时段选择器），内部结构留在客户端代码里，
// 模板只负责声明「这一块要出现在哪个位置」。
// 「控件」kind：不是输入框，而是卡片里的一块自定义 UI（排序表 / 运行状态 / 引擎状态）。
// 它们只声明「放在哪一组」（in），真正的渲染与动作在客户端的 WIDGETS 表里实现。
const WIDGET_KINDS = ['searchorder', 'sticker-status', 'moli-status'];
const FIELD_KINDS = new Set(['text', 'password', 'bool', 'number', 'list', 'select', 'multiline', 'moli', 'qqbind', 'qr', 'sticker', 'clocks', 'card', ...WIDGET_KINDS]);

/**
 * 卡片声明（kind: "card" 的 card 字段）校验与归一。
 *
 * 一张卡由四部分组成，全部是数据：
 *   header    —— label（标题）+ sub（展开时的副标题）+ badge（徽标：布尔字段驱动或 "auto" 交给控件）
 *   summary   —— 收起时那行摘要（字面量 / "auto" 交给控件算）
 *   body      —— 槽位数组：{"in": "<组名>"} 把 in 相同的字段整组渲染，可选 title 作小节标题
 *   actions   —— 按钮数组：{"id": "<动作 id>", "label": "..."}，id 由控件实现（见客户端的 WIDGETS）
 *
 * 校验只做「结构对不对」，不校验控件是否认识这个动作 id —— 那是客户端的事，
 * 而且一张卡在没有对应控件时也不该让整个设置页加载失败。
 */
function normalizeCardSpec(raw, where) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('kind=card 的字段必须带 card 对象：' + where);
  }
  const id = raw.id;
  if (typeof id !== 'string' || id === '') throw new Error('card.id 必须是非空字符串：' + where);
  const spec = { id };
  if (typeof raw.defaultOpen === 'boolean') spec.defaultOpen = raw.defaultOpen;
  // 头部与内容区的 DOM 标记由模板给：客户端不硬编码，测试也只认模板里写的名字。
  for (const key of ['dataAttr', 'toggleAttr', 'toggleLabel']) {
    if (typeof raw[key] === 'string' && raw[key] !== '') spec[key] = raw[key];
  }
  // badge：字符串 "auto" = 交给控件；对象 = 由某个配置路径驱动（on / off 两套文案）。
  if (raw.badge === 'auto') spec.badge = 'auto';
  else if (raw.badge !== undefined && raw.badge !== null) {
    const badge = raw.badge;
    if (typeof badge !== 'object' || Array.isArray(badge)) throw new Error('card.badge 必须是 "auto" 或对象：' + where);
    if (!Array.isArray(badge.path) || badge.path.length === 0) throw new Error('card.badge.path 必须是数组：' + where);
    const out = { path: badge.path.slice() };
    for (const key of ['on', 'off', 'toneOn', 'toneOff']) {
      if (typeof badge[key] === 'string' && badge[key] !== '') out[key] = badge[key];
    }
    spec.badge = out;
  }
  if (raw.summary === 'auto') spec.summary = 'auto';
  else if (typeof raw.summary === 'string' && raw.summary !== '') spec.summary = raw.summary;
  // headerToggle：头部是否是折叠开关。默认 true（整卡折叠，点头部展开）；
  // false = 卡片常驻，折叠交给 advancedLabel 那个「高级设置」按钮（参数区默认收起）。
  if (typeof raw.headerToggle === 'boolean') spec.headerToggle = raw.headerToggle;
  const slotList = (value, key) => value.map((slot, index) => {
    if (slot === null || typeof slot !== 'object' || Array.isArray(slot)) throw new Error('card.' + key + ' 第 ' + (index + 1) + ' 项必须是对象：' + where);
    // 槽位有两种：{"in": "<组名>"} 渲染一组字段；{"actions": "open"|"idle"|"always"} 把按钮插在这里。
    // 后者让「恢复默认顺序」可以紧跟排序表、排在后面的参数区之前——顺序完全由模板说了算。
    if (slot.actions !== undefined) {
      const when = slot.actions;
      if (when !== 'open' && when !== 'idle' && when !== 'always') throw new Error('card.' + key + ' 第 ' + (index + 1) + ' 项的 actions 只能是 open/idle/always：' + where);
      return { actions: when };
    }
    if (typeof slot.in !== 'string' || slot.in === '') throw new Error('card.' + key + ' 第 ' + (index + 1) + ' 项缺少 in：' + where);
    const out2 = { in: slot.in };
    if (typeof slot.title === 'string' && slot.title !== '') out2.title = slot.title;
    return out2;
  });
  // body / advanced：默认「所有 in=card.id 的字段」。advanced 只在「高级设置」展开时渲染。
  if (raw.body !== undefined && raw.body !== null) {
    if (!Array.isArray(raw.body)) throw new Error('card.body 必须是数组：' + where);
    spec.body = slotList(raw.body, 'body');
  }
  if (raw.advanced !== undefined && raw.advanced !== null) {
    if (!Array.isArray(raw.advanced)) throw new Error('card.advanced 必须是数组：' + where);
    spec.advanced = slotList(raw.advanced, 'advanced');
  }
  if (typeof raw.advancedLabel === 'string' && raw.advancedLabel !== '') spec.advancedLabel = raw.advancedLabel;
  if (typeof raw.advancedAttr === 'string' && raw.advancedAttr !== '') spec.advancedAttr = raw.advancedAttr;
  // toggle：卡片自带的启用开关（绑定 card 自己的 path）。可用性交给控件判断：
  // disabledByWidget=true 时问卡片里的控件（例如 moli 卡片在引擎没装好时开关必须禁用）。
  if (raw.toggle !== undefined && raw.toggle !== null) {
    const toggle = raw.toggle;
    if (typeof toggle !== 'object' || Array.isArray(toggle)) throw new Error('card.toggle 必须是对象：' + where);
    if (typeof toggle.label !== 'string' || toggle.label === '') throw new Error('card.toggle.label 必须是非空字符串：' + where);
    const outToggle = { label: toggle.label };
    if (typeof toggle.attr === 'string' && toggle.attr !== '') outToggle.attr = toggle.attr;
    if (toggle.disabledByWidget === true) outToggle.disabledByWidget = true;
    spec.toggle = outToggle;
  }
  // forcedOffNotice：开关值仍是 true、但控件判定不可用时显示的一行提示（保存时会写回关闭）。
  if (raw.forcedOffNotice !== undefined && raw.forcedOffNotice !== null) {
    if (typeof raw.forcedOffNotice !== 'object' || Array.isArray(raw.forcedOffNotice)) throw new Error('card.forcedOffNotice 必须是对象：' + where);
    if (typeof raw.forcedOffNotice.text !== 'string' || raw.forcedOffNotice.text === '') throw new Error('card.forcedOffNotice 缺少 text：' + where);
    spec.forcedOffNotice = { text: raw.forcedOffNotice.text };
    if (typeof raw.forcedOffNotice.attr === 'string' && raw.forcedOffNotice.attr !== '') spec.forcedOffNotice.attr = raw.forcedOffNotice.attr;
  }
  // notices：卡片里那些「某个配置值不满足时出现」的提示行，条件语义与字段的 when 一致。
  if (raw.notices !== undefined && raw.notices !== null) {
    if (!Array.isArray(raw.notices)) throw new Error('card.notices 必须是数组：' + where);
    spec.notices = raw.notices.map((notice, index) => {
      if (notice === null || typeof notice !== 'object' || Array.isArray(notice)) throw new Error('card.notices 第 ' + (index + 1) + ' 项必须是对象：' + where);
      if (typeof notice.text !== 'string' || notice.text === '') throw new Error('card.notices 第 ' + (index + 1) + ' 项缺少 text：' + where);
      const out4 = { text: notice.text };
      if (notice.when !== undefined) out4.when = notice.when;
      if (typeof notice.tone === 'string' && notice.tone !== '') out4.tone = notice.tone;
      if (typeof notice.attr === 'string' && notice.attr !== '') out4.attr = notice.attr;
      return out4;
    });
  }
  // actions：按钮全部由 id 声明，客户端按 id 找控件实现；找不到就跳过这个按钮（不报错）。
  if (raw.actions !== undefined && raw.actions !== null) {
    if (!Array.isArray(raw.actions)) throw new Error('card.actions 必须是数组：' + where);
    spec.actions = raw.actions.map((action, index) => {
      if (action === null || typeof action !== 'object' || Array.isArray(action)) throw new Error('card.actions 第 ' + (index + 1) + ' 项必须是对象：' + where);
      if (typeof action.id !== 'string' || action.id === '') throw new Error('card.actions 第 ' + (index + 1) + ' 项缺少 id：' + where);
      if (typeof action.label !== 'string' || action.label === '') throw new Error('card.actions 第 ' + (index + 1) + ' 项缺少 label：' + where);
      const out3 = { id: action.id, label: action.label };
      if (typeof action.attr === 'string' && action.attr !== '') out3.attr = action.attr;
      // 出现时机：onlyWhenAlways=true 常驻；onlyWhenOpen=true 只在展开时；false 只在收起时。
      if (typeof action.onlyWhenAlways === 'boolean') out3.onlyWhenAlways = action.onlyWhenAlways;
      if (typeof action.onlyWhenOpen === 'boolean') out3.onlyWhenOpen = action.onlyWhenOpen;
      return out3;
    });
  }
  return spec;
}

/**
 * 数字字段的显示声明归一成 `num`。
 *
 * 以前这些信息散在四个平铺键上（slider / min / max / step / unit / digitsOnly），
 * 客户端要自己拼「有没有滑条」「步长多少」「单位写哪」；而且表达不了「百分比」「显示值缩放」
 * 这类需求（0.01 步长的概率显示成 0.01 而不是 1%）。
 *
 * 现在统一成一份：
 *   min / max / step   数值范围与步长（滑条也用它）
 *   unit              单位文案（跟在输入框后面）
 *   mode              'slider'（数值框 + 滑条）| 'plain'（只数值框）| 'digits'（只收纯数字）
 *                     —— 老的 slider:true / digitsOnly:true 会被推导成这里
 *   display           显示缩放：{ scale: 100, suffix: '%' } 表示内部值 0.01 → 界面显示 1%
 *                     （回写时按 scale 反算，所以输入框里敲 1 存进去就是 0.01）
 *
 * 校验只做「结构对不对」；范围本身的语义（0 表示不限之类）由字段自己的 hint 说清楚。
 */
function normalizeNumSpec(raw, where) {
  const spec = (raw.num !== undefined && raw.num !== null && typeof raw.num === 'object' && !Array.isArray(raw.num))
    ? raw.num
    : raw;
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('num 必须是对象：' + where);
  const out = {};
  for (const key of ['min', 'max', 'step']) {
    const value = spec[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || Number.isFinite(value) !== true) throw new Error('num.' + key + ' 必须是有限数字：' + where);
    if (key === 'step' && value <= 0) throw new Error('num.step 必须大于 0：' + where);
    out[key] = value;
  }
  if (out.min !== undefined && out.max !== undefined && out.max <= out.min) {
    throw new Error('num.max 必须大于 num.min：' + where);
  }
  if (typeof spec.unit === 'string' && spec.unit !== '') out.unit = spec.unit;
  // mode：显式写了就用；否则按老开关推导（digitsOnly → digits，slider → slider，其余 plain）。
  let mode = spec.mode;
  if (mode === undefined || mode === null || mode === '') {
    mode = raw.digitsOnly === true ? 'digits' : (raw.slider === true ? 'slider' : 'plain');
  }
  if (mode !== 'slider' && mode !== 'plain' && mode !== 'digits') {
    throw new Error('num.mode 只能是 slider / plain / digits：' + where);
  }
  // slider 必须有完整范围，否则滑条没有意义（客户端也没法画）。
  if (mode === 'slider') {
    if (out.min === undefined || out.max === undefined) throw new Error('num.mode=slider 需要同时给 min 与 max：' + where);
    if (out.step === undefined) out.step = 1;
  }
  out.mode = mode;
  if (spec.display !== undefined && spec.display !== null) {
    if (typeof spec.display !== 'object' || Array.isArray(spec.display)) throw new Error('num.display 必须是对象：' + where);
    const display = {};
    const scale = spec.display.scale;
    if (scale !== undefined && scale !== null) {
      if (typeof scale !== 'number' || Number.isFinite(scale) !== true || scale <= 0) throw new Error('num.display.scale 必须是大于 0 的数字：' + where);
      display.scale = scale;
    }
    if (typeof spec.display.suffix === 'string' && spec.display.suffix !== '') display.suffix = spec.display.suffix;
    // 上界 20：\`toFixed\` 超过 100 会抛 RangeError 把整块设置面板打挂（客户端已夹 0–20，服务端同夹一份）。
    if (typeof spec.display.decimals === 'number' && Number.isFinite(spec.display.decimals) === true) {
      display.decimals = Math.max(0, Math.min(20, Math.trunc(spec.display.decimals)));
    }
    if (Object.keys(display).length > 0) out.display = display;
  }
  return out;
}

/** when 条件：{ "a.b": "值" } 逐项等值；值写成 { "$ne": "x" } 表示不等。 */
function normalizeWhen(when, label) {
  if (when === undefined || when === null) return undefined;
  if (typeof when !== 'object' || Array.isArray(when)) {
    throw new Error('设置页模板的 when 必须是对象：' + label);
  }
  const out = {};
  for (const key of Object.keys(when)) {
    const value = when[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const ops = Object.keys(value);
      if (ops.length !== 1 || ops[0] !== '$ne') {
        throw new Error('设置页模板的 when 只支持 { "$ne": 值 }，收到：' + key + ' → ' + JSON.stringify(value) + '（' + label + '）');
      }
      out[key] = { $ne: value.$ne };
      continue;
    }
    if (Array.isArray(value)) {
      throw new Error('设置页模板的 when 值不能是数组（要「等于其中之一」请显式用 { "$ne": … } 表达否定）：' + key + '（' + label + '）');
    }
    out[key] = value;
  }
  return out;
}

function readSettingsFile(fullPath, label) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
  } catch (error) {
    throw new Error('设置页模板读取/解析失败：' + label + '（' + String(error && error.message ? error.message : error) + '）');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('设置页模板必须是对象：' + label);
  }
  // group 可选：所有者目录里的模板写它（一份文件只管一组，便于校验与报错定位）；
  // 核心模板装的是好几组字段（传输/消息/网关/会话……不属于任何工具或阀门），
  // 这时不写 group，每条的 path[0] 就是它的组。
  const group = typeof parsed.group === 'string' ? parsed.group.trim() : '';
  // priority：这份模板的字段在它落到的那个**标签页/二级标签内**排第几。
  // 以前靠文件名排序，于是「图片反搜」排在「moli」前面、moli 卡片跑到分区中间——
  // 顺序是文件名的副产品，改个文件名就换一次版面。
  // priority 只在同一个分区内比较，所以它记的是「我在这个分区里排第几位」：
  // 内置模板一律用 100 / 200 / 300（第 1 / 2 / 3 位），不同分区复用同一个号是常态。
  // 这样以后加内容只需要看自己那个分区，不必去全局序列里找空档，也就不会插个号把别人的顺序顶乱；
  // 真要落在同一分区又撞了号，才回退到文件名（确定，但不再是版面的大局）。
  // 需要跨模板交织（①自定义 → ②按身份 → ③兜底）时，给具体字段写 priority，见下面的字段级 priority。
  let priority = DEFAULT_SETTINGS_PRIORITY;
  if (parsed.priority !== undefined && parsed.priority !== null) {
    if (typeof parsed.priority !== 'number' || Number.isFinite(parsed.priority) !== true) {
      throw new Error('设置页模板的 priority 必须是有限数字：' + label + '（收到 ' + JSON.stringify(parsed.priority) + '）');
    }
    priority = parsed.priority;
  }
  // tab / subtab 写在文件头 = 这份模板的字段默认落在哪个标签页；
  // 单个字段再写 tab / subtab 就覆盖它（auth 那种跨「基础·准入」和「高级·会话」的必须能覆盖）。
  // 一份模板通常只管一个工具，整份都在同一个标签页，写一遍比每条重复一遍更不容易写错。
  const headerTab = typeof parsed.tab === 'string' ? parsed.tab.trim() : '';
  const headerSubtab = typeof parsed.subtab === 'string' ? parsed.subtab.trim() : '';
  const fields = parsed.fields;
  if (!Array.isArray(fields)) throw new Error('设置页模板的 fields 必须是数组：' + label);

  const out = [];
  for (let i = 0; i < fields.length; i += 1) {
    const raw = fields[i];
    const where = label + ' 第 ' + (i + 1) + ' 个字段';
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('字段必须是对象：' + where);
    const path = raw.path;
    if (!Array.isArray(path) || path.length === 0 || path.some((seg) => typeof seg !== 'string' || seg === '')) {
      throw new Error('字段的 path 必须是非空字符串数组：' + where);
    }
    const kind = raw.kind;
    if (FIELD_KINDS.has(kind) !== true) {
      throw new Error('字段 kind 不认识：' + String(kind) + '（' + where + '，可选 ' + Array.from(FIELD_KINDS).join('/') + '）');
    }
    const label2 = typeof raw.label === 'string' ? raw.label : '';
    if (label2 === '') throw new Error('字段缺少 label：' + where);
    const tab = (typeof raw.tab === 'string' && raw.tab !== '') ? raw.tab : headerTab;
    if (tab === '') throw new Error('字段缺少 tab（文件头也没写）：' + where);
    // subtab 三级取值：字段自己写了就用它；显式 null 表示「这个标签页没有二级标签」；
    // 都没写就继承文件头（文件头也没有则为 null）。
    let subtab = null;
    if (raw.subtab === null) subtab = null;
    else if (typeof raw.subtab === 'string' && raw.subtab !== '') subtab = raw.subtab;
    else subtab = headerSubtab === '' ? null : headerSubtab;
    const field = {
      path,
      label: label2,
      kind,
      tab,
      subtab,
      group,
      source: label,
    };
    if (typeof raw.hint === 'string' && raw.hint !== '') field.hint = raw.hint;
    // sub：副标题（卡片头部那一行小字）。以前卡片把这句话写死在客户端，现在模板自己说。
    if (typeof raw.sub === 'string' && raw.sub !== '') field.sub = raw.sub;
    if (typeof raw.placeholder === 'string') field.placeholder = raw.placeholder;
    if (raw.numeric === true) field.numeric = true;
    // digitsOnly / slider 这两个老开关只作为 normalizeNumSpec 的输入（推导 mode），
    // 推导完不再往客户端透传平铺键——客户端只认 field.num，避免两套并存的半吊子状态。
    // 例外：**文本类字段**（kind 不是 number）的 digitsOnly 仍然透传，
    // 它说的是「这个文本框只许敲数字」（6 位动态码、纯数字名单这类），与数值范围无关。
    if (kind !== 'number' && raw.digitsOnly === true) field.digitsOnly = true;
    if (raw.secret === true) field.secret = true;
    // virtual：这条不是配置键，只是「某块自定义 UI 放这里」的锚点（扫码绑定那类）。
    // 它没有对应的 schema 路径，所以下面跳过路径校验——但 kind 仍然要合法。
    if (raw.virtual === true) field.virtual = true;
    // card：把一个**容器**变成声明式。kind=card 的字段本身通常同时是 virtual（它只是锚点，
    // 真实配置挂在 body 里那些字段上），它声明「这张卡长什么样、body 有哪些槽、有哪些动作」，
    // 客户端按这份声明渲染，不再为每张卡写一个 renderXxxCard。
    // 新加一张「只有字段和按钮」的卡片 = 只改 JSON；只有引入全新控件才动前端。
    if (kind === 'card') field.card = normalizeCardSpec(raw.card, where);
    // in：这条字段不单独成行，而是渲染在某个自定义块内部（目前只有 moli 卡片里的「高级设置」）。
    // 保存与还原仍然把它当普通字段处理，只是不占外层的位置。
    if (raw.in !== undefined) {
      if (typeof raw.in !== 'string' || raw.in === '') throw new Error('字段 in 必须是非空字符串：' + where);
      field.in = raw.in;
    }
    if (typeof raw.dynamic === 'string' && raw.dynamic !== '') field.dynamic = raw.dynamic;
    // 数字字段的滑条声明：min/max/step/unit/slider 只有服务端模板知道，
    // 不在这里透传给客户端的话，前端拿到的模板里就没有范围信息，只能退回纯输入框。
    if (kind === 'number') field.num = normalizeNumSpec(raw, where);
    if (raw.options !== undefined) {
      if (!Array.isArray(raw.options)) throw new Error('字段 options 必须是 [[值, 显示名], …]：' + where);
      field.options = raw.options.map((pair) => {
        if (!Array.isArray(pair) || pair.length !== 2) throw new Error('options 每项必须是 [值, 显示名]：' + where);
        return [String(pair[0]), String(pair[1])];
      });
    }
    const when = normalizeWhen(raw.when, where);
    if (when !== undefined) field.when = when;
    // 字段级 priority：默认继承模板级。模板级只能决定「整块排在同一分区的哪儿」，
    // 需要跨模板交织时（①自定义 → ②按身份 → ③兜底）只能靠字段自己声明。
    let fieldPriority = priority;
    if (raw.priority !== undefined && raw.priority !== null) {
      if (typeof raw.priority !== 'number' || Number.isFinite(raw.priority) !== true) {
        throw new Error('字段的 priority 必须是有限数字：' + where + '（收到 ' + JSON.stringify(raw.priority) + '）');
      }
      fieldPriority = raw.priority;
    }
    field.priority = fieldPriority;
    if (group !== '' && path[0] !== group) {
      throw new Error('字段路径的组与文件声明的 group 不一致：' + path.join('.') + ' 不属于 ' + group + '（' + where + '）');
    }
    out.push(Object.freeze(field));
  }
  return { group, priority, fields: out, file: label };
}

/** 整页骨架的文件名。它也是 -set.json，但装的是标签页目录而不是字段，扫描时要跳过。 */
const PAGE_FILE = 'settings-page-set.json';

/**
 * 没写 priority 的模板文件排在哪儿。
 *
 * 内置模板占 100~900（整百，相邻两份之间留 99 个空位，加东西不必改别人的号），
 * 所以不写 priority 的一律落在 1000 —— 排在全部内置之后，既不插队到连接页前面，
 * 也不会因为「恰好撞上某份内置的号」触发排序冲突。
 */
const DEFAULT_SETTINGS_PRIORITY = 1000;


/** 遍历各所有者目录里的 -set.json，收集设置页字段。 */
export function discoverSettings(page) {
  const parsedFiles = [];
  for (const [full, label] of listOwnerFiles(SET_SUFFIX)) {
    if (label === PAGE_FILE) continue;
    parsedFiles.push(readSettingsFile(full, label));
  }

  // 排序口径：先把字段归到「标签页 → 二级标签」的桶里，桶内再按 priority 升序。
  // 以前排的是**文件**（priority 升序 → 文件路径升序），再把整份文件的字段连块塞进去，
  // 有两个毛病：
  //   1) 跨模板交织的次序永远排不对——「①自定义 → ②按身份 → ③兜底」里 auth 的 ②
  //      整块落在 core 的 ③ 后面，因为文件级 priority 只能决定整块的位置；
  //   2) 同优先级时退回文件名排序，版面成了文件名的副产品，改个文件名就换一次顺序。
  // 现在文件级 priority 只决定「同一分区内这一块排在哪」，跨模板交织用字段级 priority。
  const tabOrder = new Map();
  const subOrder = new Map();
  for (let i = 0; i < page.tabs.length; i += 1) {
    const tab = page.tabs[i];
    tabOrder.set(tab.id, i);
    for (let j = 0; j < tab.subs.length; j += 1) subOrder.set(tab.id + '\u0000' + tab.subs[j].id, j);
  }
  const rank = (map, key) => {
    const value = map.get(key);
    return value === undefined ? Number.MAX_SAFE_INTEGER : value;
  };
  const subRank = (field) => (field.subtab === null ? -1 : rank(subOrder, field.tab + '\u0000' + field.subtab));

  const entries = [];
  for (const found of parsedFiles) {
    for (let i = 0; i < found.fields.length; i += 1) {
      entries.push({ field: found.fields[i], file: found.file, index: i });
    }
  }

  entries.sort((a, b) => {
    const ta = rank(tabOrder, a.field.tab);
    const tb = rank(tabOrder, b.field.tab);
    if (ta !== tb) return ta - tb;
    const sa = subRank(a.field);
    const sb = subRank(b.field);
    if (sa !== sb) return sa - sb;
    if (a.field.priority !== b.field.priority) return a.field.priority - b.field.priority;
    // 同一分区里同优先级：不同模板才回退到文件名（与旧行为一致，确定但不再影响版面大局），
    // 同一份模板内保持声明顺序。跨分区的同优先级不参与比较，所以怎么撞都不影响谁先谁后。
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    return a.index - b.index;
  });

  const byGroup = new Map();
  for (const found of parsedFiles) {
    const previous = byGroup.get(found.group);
    if (previous !== undefined) {
      throw new Error('设置页模板组重复：' + found.group + ' 同时出现在 ' + previous.file + ' 与 ' + found.file);
    }
    byGroup.set(found.group, found);
  }
  // sources 只是元信息（谁贡献了几条字段），按 priority 列出，不参与版面。
  const sources = parsedFiles
    .map((found) => Object.freeze({ group: found.group, file: found.file, priority: found.priority, count: found.fields.length }))
    .sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : (a.file < b.file ? -1 : (a.file > b.file ? 1 : 0))));
  const fields = entries.map((entry) => entry.field);
  return { byGroup, sources, fields };
}

/** 读设置页骨架（标签页与二级标签的目录）。这是整页唯一的结构文件。 */

export function loadPageCatalog() {
  const fullPath = join(HERE, 'settings-page-set.json');
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
  } catch (error) {
    throw new Error('设置页骨架读取/解析失败：settings-page-set.json（' + String(error && error.message ? error.message : error) + '）');
  }
  const tabs = parsed === null || typeof parsed !== 'object' ? null : parsed.tabs;
  if (!Array.isArray(tabs) || tabs.length === 0) {
    throw new Error('设置页骨架缺少 tabs 数组：settings-page-set.json');
  }
  const byId = new Map();
  const out = [];
  for (const raw of tabs) {
    const id = raw && typeof raw.id === 'string' ? raw.id.trim() : '';
    if (id === '') throw new Error('设置页骨架里有标签页缺少 id');
    if (byId.has(id) === true) throw new Error('设置页骨架里标签页 id 重复：' + id);
    const subs = [];
    for (const subRaw of Array.isArray(raw.subs) ? raw.subs : []) {
      const subId = subRaw && typeof subRaw.id === 'string' ? subRaw.id.trim() : '';
      if (subId === '') throw new Error('标签页 ' + id + ' 里有二级标签缺少 id');
      if (subs.some((s2) => s2.id === subId) === true) throw new Error('标签页 ' + id + ' 里二级标签 id 重复：' + subId);
      subs.push(Object.freeze({ id: subId, label: String(subRaw.label || subId), hint: String(subRaw.hint || '') }));
    }
    const tab = Object.freeze({ id, label: String(raw.label || id), hint: String(raw.hint || ''), subs: Object.freeze(subs) });
    byId.set(id, tab);
    out.push(tab);
  }
  return { tabs: Object.freeze(out), byId };
}
