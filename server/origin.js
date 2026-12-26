// 浏览器来源校验：阻止跨站 WebSocket / 跨站写请求借用受害者的局域网 IP。
// 非浏览器客户端（CLI/便携版/OpenClaw 插件）通常不发送 Origin，保持兼容。
// 同时校验 Host 是否属于本机地址/受信主机，防止 DNS Rebinding 绕过 Origin/Host 同源判断。
const os = require('os');
const { AppError } = require('./errors');
const { normalizeIp } = require('./auth-utils');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function configuredOrigins() {
  return String(process.env.LOCALCHAT_ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

// 解析 Host 头中的主机名（去掉端口与 IPv6 方括号）；格式不合法返回空串。
function hostNameFromHeader(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end === -1) return '';
    const rest = raw.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return '';
    return raw.slice(1, end);
  }
  // 未加方括号的 IPv6 不能作为合法 Host 主机名
  if ((raw.match(/:/g) || []).length > 1) return '';
  const colon = raw.indexOf(':');
  if (colon === -1) return raw;
  const port = raw.slice(colon + 1);
  if (!/^\d{1,5}$/.test(port)) return '';
  return raw.slice(0, colon);
}

// 允许的 Host 主机名：回环、服务器网卡地址、本机主机名、以及 LOCALCHAT_ALLOWED_ORIGINS 中的主机名。
function allowedHostNames() {
  const names = new Set(['localhost', '127.0.0.1', '::1']);
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const addr of nets[name] || []) {
      if (addr && addr.address) names.add(normalizeIp(addr.address));
    }
  }
  const hostname = String(os.hostname() || '').toLowerCase();
  if (hostname) {
    names.add(normalizeIp(hostname));
    names.add(hostname.endsWith('.local') ? hostname : `${hostname}.local`);
  }
  for (const origin of configuredOrigins()) {
    try {
      const host = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, '');
      names.add(normalizeIp(host));
    } catch {}
  }
  return names;
}

function isAllowedHost(req) {
  const headers = (req && req.headers) || {};
  const hostname = hostNameFromHeader(headers.host);
  if (!hostname) return false;
  const normalized = normalizeIp(hostname);
  // 任何 127.0.0.0/8 回环地址都视为本机
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  return allowedHostNames().has(normalized);
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== 'string' || !origin || origin === 'null') return false;

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const normalized = origin.replace(/\/+$/, '');
  if (configuredOrigins().includes(normalized)) return true;

  const host = String(req.headers.host || '').trim().toLowerCase();
  if (!host) return false;
  return parsed.host.toLowerCase() === host;
}

function requireSameOrigin(req, res, next) {
  if (SAFE_METHODS.has(req.method)) return next();
  if (!isAllowedOrigin(req)) {
    return next(new AppError(403, '来源校验失败：拒绝跨站请求', 'FORBIDDEN'));
  }
  next();
}

function requireTrustedHost(req, res, next) {
  if (!isAllowedHost(req)) {
    return next(new AppError(403, '来源校验失败：拒绝未知主机', 'FORBIDDEN'));
  }
  next();
}

module.exports = { isAllowedOrigin, isAllowedHost, requireSameOrigin, requireTrustedHost };
