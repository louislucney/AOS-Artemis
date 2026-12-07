const INVISIBLE_BETWEEN = "[\\u2000-\\u200f\\u2028-\\u202f\\u205f-\\u206f\\ufeff]*";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 证据脱敏：先替换原值，再匹配被不可见分隔符逐字拆开的回显。
 * 短密钥也走原值替换；逐字分隔匹配从 2 字符起，避免单字符密钥误伤整屏文本。 */
export function redactSecretValues(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const secret of secrets) {
    if (secret === "") continue;
    out = out.split(secret).join("***");
    if (secret.length < 2) continue;
    const spaced = new RegExp(
      Array.from(secret).map(escapeRegExp).join(INVISIBLE_BETWEEN),
      "g"
    );
    out = out.replace(spaced, "***");
  }
  return out;
}
