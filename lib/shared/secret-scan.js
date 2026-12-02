// 敏感内容识别与脱敏（qq_send_file 的内容闸 + 拒绝后的打码兜底）。
//
// 为什么要这一层：路径闸只管「文件从哪来」，管不住「文件里是什么」。
// 实测过一条真实绕过链：bash 读 /data2 下的配置（读不需要审批）→ 把内容抄成新文件放进会话工作区
// → qq_send_file 看到路径在工作区内，直接放行 —— 明文 token 就这样出去了。
// 所以只要文件内容像凭证/私钥/卡密，就算在工作区里也必须走审批。
//
// 这里的正则只做「像不像」，不做精确解析：目标是拦住无意的明文外发，不是防定向混淆。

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

/**
 * 裸长串：没有字段名、也不是已知前缀，但长得就像密钥/卡密。
 * 判据（同时满足才算命中，尽量少误伤正文）：
 *   - 长度 ≥ 16，字符集是 [A-Za-z0-9_-]
 *   - 同时含字母和数字（纯单词、纯数字不算）
 *   - 不同字符 ≥ 8（"aaaaaaaaaaaaaaaa1" 这种不算）
 *   - 不是纯小写驼峰英文（正文里的长单词能过）
 */
function looksLikeBareSecret(token) {
  if (token.length < 16) return false;
  // 纯小写十六进制 = git 哈希 / uuid / md5，正常文本里到处都是，不算密钥
  if (/^[0-9a-f]+$/.test(token)) return false;
  // 4-4-4-4 分段（ABCD-EFGH-IJKL-MNOP）= 卡密/授权码形态，字母也能是密钥
  if (/^([A-Za-z0-9]{3,6}-){2,}[A-Za-z0-9]{3,6}$/.test(token)) return true;
  if (/^[A-Za-z]+$/.test(token) || /^[0-9]+$/.test(token)) return false;
  if (/[a-z]/.test(token) && /[A-Z]/.test(token) === false && /[0-9]/.test(token) === false) return false;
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

/**
 * 扫描一段文本。
 * @param {string} text
 * @returns {{ hits: string[], masked: string }}
 */
export function scanText(text) {
  const src = typeof text === 'string' ? text : '';
  const hits = [];
  let masked = src;
  if (src === '') return { hits, masked };

  for (const rule of FIELD_RULES.concat(PREFIX_RULES)) {
    if (rule.re.test(src) !== true) continue;
    pushHit(hits, rule.key);
    // 脱敏：先整体按字段形态替换（保留字段名），再把裸命中吞掉
    masked = masked.replace(rule.re, (whole) => {
      const m = /^([^:=]*[:=]\s*["']?)(.+)$/.exec(whole);
      if (m !== null) return m[1] + '***已脱敏***';
      return '***已脱敏***';
    });
  }

  // 裸长串（字段名/前缀都匹配不到的那些）
  const bare = /[A-Za-z0-9_-]{16,}/g;
  let found = false;
  let out = '';
  let last = 0;
  let m;
  while ((m = bare.exec(src)) !== null) {
    if (looksLikeBareSecret(m[0]) !== true) continue;
    found = true;
    out += src.slice(last, m.index) + '***已脱敏***';
    last = m.index + m[0].length;
  }
  if (found === true) {
    out += src.slice(last);
    pushHit(hits, '裸长密钥串');
    masked = out;
  }

  return { hits, masked };
}

/**
 * 只看有没有敏感内容（不生成脱敏文本，省一次字符串构造）。
 * @param {string} text
 * @returns {string[]} 命中的规则名（空数组 = 干净）
 */
export function scanHits(text) {
  return scanText(text).hits;
}
