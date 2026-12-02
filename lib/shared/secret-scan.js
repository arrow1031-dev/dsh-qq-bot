// 敏感内容识别与脱敏（qq_send_file 的内容闸 + 拒绝后的打码兜底）。
//
// 为什么要这一层：路径闸只管「文件从哪来」，管不住「文件里是什么」。
// 实测过一条真实绕过链：bash 读配置目录（读不需要审批）→ 把内容抄成新文件放进会话工作区
// → qq_send_file 看到路径在工作区内，直接放行 —— 明文 token 就这样出去了。
// 所以只要文件内容像凭证/私钥/卡密，就算在工作区里也必须走审批。
//
// 这里的正则只做「像不像」，不做精确解析：目标是拦住无意的明文外发，不是防定向混淆。
// 已知边界的写法在 docs/SECURITY.md 里，改规则前先读那一节。

/** 字段名类：key: value / "token": "xxx" 这种看得见名字的。 */
const FIELD_RULES = [
  { key: '私钥块', re: /-----BEGIN[ A-Z]{0,40}PRIVATE KEY-----/ },
  { key: '访问令牌字段', re: /["']?(access[_-]?token|refresh[_-]?token|bot[_-]?token|app[_-]?token|session[_-]?token|auth[_-]?token|token)["']?\s*[:=]\s*["']?[A-Za-z0-9._\-+]{8,}/i },
  { key: '密码字段', re: /["']?(password|passwd|pwd|secret|client[_-]?secret|app[_-]?key|api[_-]?key|apikey|mch[_-]?key|private[_-]?key)["']?\s*[:=]\s*["']?[^\s"',;}]{4,}/i },
  { key: '卡密字段', re: /["']?(card[_-]?key|card[_-]?no|卡密|卡号|兑换码|激活码|序列号|key)["']?\s*[:=]\s*["']?[A-Za-z0-9][A-Za-z0-9\-_]{6,}/i },
];

/** 前缀类：看到就知道是哪家的凭证。 */
const PREFIX_RULES = [
  { key: 'OpenAI 风格密钥', re: /\bsk-[A-Za-z0-9_\-]{16,}/ },
  { key: 'GitHub 令牌', re: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { key: 'GitHub 细粒度令牌', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { key: 'AWS 访问密钥', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { key: 'Google API 密钥', re: /\bAIza[0-9A-Za-z_\-]{35}\b/ },
  { key: 'Slack 令牌', re: /\bxox[baprs]-[A-Za-z0-9\-]{10,}/ },
];

/** UUID / GUID：8-4-4-4-12 的十六进制，报告与日志里到处都是，不能算密钥。 */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 卡密/授权码形态：3-6 位一段、用连字符拼起来。 */
const DASHED_CODE_RE = /^([A-Za-z0-9]{3,6}-){2,}[A-Za-z0-9]{3,6}$/;

/**
 * 裸长串：没有字段名、也不是已知前缀，但长得就像密钥/卡密。
 * 判据（同时满足才算命中，尽量少误伤正文）：
 *   - 长度 ≥ 16，字符集是 [A-Za-z0-9_-]
 *   - 同时含字母和数字（纯单词、纯数字不算），或整体全大写（卡密形态）
 *   - 不同字符 ≥ 8（"aaaaaaaaaaaaaaaa1" 这种不算）
 * 明确排除：纯小写十六进制（git 哈希 / md5）、UUID。
 */
function looksLikeBareSecret(token) {
  if (token.length < 16) return false;
  // 纯十六进制 = git 哈希 / md5 / sha；UUID 另有连字符形态，单独排掉
  if (/^[0-9a-f]+$/.test(token)) return false;
  if (UUID_RE.test(token) === true) return false;
  // 分段卡密：必须带数字或整体全大写，避免把 well-known-issues 这种连字符英文误判
  if (DASHED_CODE_RE.test(token) === true) return /[0-9]/.test(token) || token === token.toUpperCase();
  if (/^[A-Za-z]+$/.test(token) || /^[0-9]+$/.test(token)) return false;
  const hasDigit = /[0-9]/.test(token);
  const hasAlpha = /[A-Za-z]/.test(token);
  if (hasDigit !== true || hasAlpha !== true) return false;
  if (new Set(token).size < 8) return false;
  return true;
}

/** 命中项收集（去重、保序）。 */
function pushHit(hits, key) {
  if (hits.indexOf(key) < 0) hits.push(key);
}

/** 把一次命中替换成占位符；字段形态保留「key: 」前缀，读起来还知道哪一项被打了码。 */
function maskMatch(whole) {
  const m = /^([^:=]*[:=]\s*["']?)(.+)$/.exec(whole);
  if (m !== null) return m[1] + '***已脱敏***';
  return '***已脱敏***';
}

/**
 * 扫描一段文本。
 * @param {string} text
 * @param {boolean} [wantMasked] 传 false 时跳过脱敏字符串构造（只要命中项时用）
 * @returns {{ hits: string[], masked: string }}
 */
export function scanText(text, wantMasked = true) {
  const src = typeof text === 'string' ? text : '';
  const hits = [];
  if (src === '') return { hits, masked: src };

  let masked = src;
  for (const rule of FIELD_RULES.concat(PREFIX_RULES)) {
    if (rule.re.test(src) !== true) continue;
    pushHit(hits, rule.key);
    if (wantMasked === true) masked = masked.replace(rule.re, maskMatch);
  }

  // 裸长串：在**已经脱敏过的副本**上做替换。以前这一步从原文重建字符串，
  // 会把上面字段级规则刚打好的码覆盖回去（password: abc123 又露出来），别改回去。
  const bare = /[A-Za-z0-9_-]{16,}/g;
  let found = false;
  let out = '';
  let last = 0;
  let m;
  while ((m = bare.exec(masked)) !== null) {
    if (looksLikeBareSecret(m[0]) !== true) continue;
    found = true;
    out += masked.slice(last, m.index) + '***已脱敏***';
    last = m.index + m[0].length;
  }
  if (found === true) {
    pushHit(hits, '裸长密钥串');
    if (wantMasked === true) masked = out + masked.slice(last);
  }

  return { hits, masked: wantMasked === true ? masked : '' };
}

/**
 * 只看有没有敏感内容（不生成脱敏文本）。
 * @param {string} text
 * @returns {string[]} 命中的规则名（空数组 = 干净）
 */
export function scanHits(text) {
  return scanText(text, false).hits;
}
