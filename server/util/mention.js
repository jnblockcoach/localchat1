// 群 @ 提及匹配：@用户名 后不能紧跟 Unicode 字母/数字/下划线，避免 @张三 命中 @张三丰。
function isMentioned(content, username) {
  if (!username) return false;
  const token = '@' + username;
  let index = content.indexOf(token);
  while (index !== -1) {
    const next = content[index + token.length];
    if (next === undefined || !/[\p{L}\p{N}_]/u.test(next)) return true;
    index = content.indexOf(token, index + 1);
  }
  return false;
}

module.exports = { isMentioned };
