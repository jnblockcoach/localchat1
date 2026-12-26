// 严格正整数 ID 解析：CLI/便携版共用（与服务端 schema 规则一致）
function parseStrictId(value) {
  const s = String(value ?? '').trim();
  if (!/^\d{1,15}$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

module.exports = { parseStrictId };
