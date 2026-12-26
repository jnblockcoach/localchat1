// 服务器地址/参数解析：CLI 与便携版共用。
function isValidPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function parseServerAddress(value, currentTls = false) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  // 拒绝控制字符，避免配置/命令行内容注入终端或 URL
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) return null;
  if (/^https?:\/\//i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    let host = url.hostname;
    if (!host) return null;
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    const port = url.port ? parseInt(url.port, 10) : (url.protocol === 'https:' ? 443 : 80);
    if (!isValidPort(port)) return null;
    return {
      server: host,
      port,
      tls: url.protocol === 'https:',
    };
  }
  if (raw.startsWith('[')) {
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
    if (!bracketed) return null;
    if (bracketed[2] !== undefined) {
      const port = parseInt(bracketed[2], 10);
      if (!isValidPort(port)) return null;
      return { server: bracketed[1], port, tls: currentTls };
    }
    return {
      server: bracketed[1],
      port: null,
      tls: currentTls,
    };
  }
  const colons = (raw.match(/:/g) || []).length;
  if (colons === 1) {
    const [host, portText] = raw.split(':');
    if (!host || !portText || !/^\d+$/.test(portText)) return null;
    const port = parseInt(portText, 10);
    if (!isValidPort(port)) return null;
    return { server: host, port, tls: currentTls };
  }
  // 裸 IPv6 字面量（含多个冒号）或普通主机名
  return { server: raw, port: null, tls: currentTls };
}

function parseServerArgs(argv, saved = {}) {
  let server = saved.server || '127.0.0.1';
  let port = saved.port || 3000;
  let tls = !!saved.tls;
  const forceTls = argv.includes('--tls');
  const optionValue = (idx) => {
    if (idx === -1 || idx + 1 >= argv.length) return null;
    const value = String(argv[idx + 1]);
    if (!value || value.startsWith('-')) return null;
    return value;
  };

  const serverIdx = argv.indexOf('--server');
  const serverValue = optionValue(serverIdx);
  if (serverValue) {
    const parsed = parseServerAddress(serverValue, tls);
    if (parsed) {
      server = parsed.server;
      if (parsed.port) port = parsed.port;
      tls = parsed.tls;
    }
  }
  const portIdx = argv.indexOf('--port');
  const portValue = optionValue(portIdx);
  if (portValue && /^\d+$/.test(portValue)) {
    const parsedPort = parseInt(portValue, 10);
    if (isValidPort(parsedPort)) port = parsedPort;
  }
  if (forceTls) tls = true;
  return { server, port, tls };
}

module.exports = { parseServerAddress, parseServerArgs };
