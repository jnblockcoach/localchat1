// CLI 结构契约 + 协议客户端 URL 构建测试
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TERM_DIR = path.join(ROOT, 'cli', 'term');
// 隔离真实用户配置，避免 ~/.localchat/config.json 影响 parseArgs 断言
process.env.LOCALCHAT_CLI_CONFIG = path.join(os.tmpdir(), `localchat20-cli-contract-${process.pid}.json`);
const termSources = fs
  .readdirSync(TERM_DIR)
  .filter((f) => f.endsWith('.js'))
  .map((f) => fs.readFileSync(path.join(TERM_DIR, f), 'utf8'));
const clientSource = fs.readFileSync(path.join(ROOT, 'shared', 'client.js'), 'utf8');

function definedMethods(source) {
  return new Set([...source.matchAll(/^ {2}([a-zA-Z_]\w*)\(/gm)].map((m) => m[1]));
}

test('cli · term 模块引用的 client 方法均已定义', () => {
  const defined = definedMethods(clientSource);
  const refs = new Set();
  for (const source of termSources) {
    for (const match of source.matchAll(/this\.client\.([a-zA-Z_]\w*)\(/g)) refs.add(match[1]);
  }
  const missing = [...refs].filter((name) => !defined.has(name));
  assert.deepEqual(missing, [], `Client 缺少方法: ${missing.join(', ')}`);
});

test('cli · TerminalUI 可实例化且关键方法齐全', async () => {
  const TerminalUI = require('../cli/term');
  const handlers = {};
  const ui = new TerminalUI({ on(type, handler) { handlers[type] = handler; }, ws: null, baseUrl: 'http://127.0.0.1:3000' });
  for (const name of ['run', '_loginFlow', '_showMainScreen', '_handleCommand', '_setupWsHandlers', '_startKeyHandler', '_doEsc', '_exit']) {
    assert.equal(typeof ui[name], 'function', `缺少 ${name}`);
  }
  assert.equal(ui._commands.length, 27);
  assert.equal(ui._displayWidth('abc'), 3);
  assert.equal(ui._displayWidth('中文'), 4);
  assert.equal(ui._clientPort(), 3000);
  assert.match(ui._fmtTime('2026-01-01 00:00:00'), /^\d{2}:\d{2}$/);
  ui._uiMode = 'requests';
  ui.chatMessages = [{ text: '[12:00] alice: secret', color: 'white', messageId: 42 }];
  assert.equal(ui._updateRecalledMessage(42), true);
  assert.equal(ui.chatMessages[0].text, '[消息已撤回]');

  // 原型链命令名不能被当作命令表条目执行
  const notices = [];
  ui._appendSystemMsg = (msg) => notices.push(msg);
  ui._drawInputBar = () => {};
  ui._setCursorToInput = () => {};
  await ui._handleCommand('/constructor 5');
  await ui._handleCommand('/__proto__ 5');
  assert.equal(notices.length, 2);
  assert.ok(notices.every((m) => /未知命令/.test(m)));

  // 历史响应必须校验会话未切换，不能污染另一个会话
  let resolveHistory;
  ui.currentUser = { id: 1 };
  ui.currentChatType = 'friend';
  ui.currentChatId = 11;
  ui.chatMessages = [];
  ui.client = { getPrivateHistory: () => new Promise((resolve) => { resolveHistory = resolve; }) };
  const loading = ui._loadChatHistory('friend', 11);
  ui.currentChatId = 22;
  ui.chatMessages = [];
  resolveHistory([{ id: 1, sender_id: 2, sender_name: 'x', content: 'SECRET', created_at: '2026-01-01 00:00:00' }]);
  await loading;
  assert.equal(ui.chatMessages.length, 0, '旧会话历史不应写入新会话');
  for (const type of ['new_private_msg', 'new_group_msg', 'msg_recalled', 'friend_request', 'group_removed', 'kicked']) {
    assert.equal(typeof handlers[type], 'function', `未注册 WS 处理器 ${type}`);
  }
});

test('cli · Client URL/请求方法构建', async () => {
  const Client = require('../cli/client');
  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return { status: 200, text: async () => '{"ok":true}' };
  };
  try {
    const client = new Client('127.0.0.1', 3000);
    assert.equal(client.host, '127.0.0.1');
    assert.equal(client.port, 3000);
    assert.deepEqual(await client.getFriends(5), { ok: true });
    assert.equal(calls[0].url, 'http://127.0.0.1:3000/api/friends?userId=5');

    await client.getPrivateHistory(1, 2, 50, 1);
    assert.equal(calls[1].url, 'http://127.0.0.1:3000/api/messages/private/1/2?limit=50&userId=1');

    await client.login(3);
    assert.equal(calls[2].options.method, 'POST');
    assert.equal(calls[2].options.body, '{"id":3}');

    await client.deleteGroup(7, 1);
    assert.equal(calls[3].options.method, 'DELETE');
    assert.equal(calls[3].url, 'http://127.0.0.1:3000/api/groups/7?userId=1');

    client.setServer('10.0.0.5', 3100);
    assert.equal(client.host, '10.0.0.5');
    assert.equal(client.port, 3100);
    assert.equal(client.baseUrl, 'http://10.0.0.5:3100');
    assert.equal(client.wsUrl, 'ws://10.0.0.5:3100');
    client.disconnect();

    const tlsClient = new Client('10.0.0.5', 443, true);
    assert.equal(tlsClient.baseUrl, 'https://10.0.0.5:443');
    assert.equal(tlsClient.wsUrl, 'wss://10.0.0.5:443');
    tlsClient.setServer('::1', 3443, true);
    assert.equal(tlsClient.baseUrl, 'https://[::1]:3443');
    assert.equal(tlsClient.wsUrl, 'wss://[::1]:3443');
    tlsClient.disconnect();

    // 异常/恶意服务器帧（null、原型链键）不能击穿共享客户端
    const { WebSocketServer } = require('ws');
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => wss.once('listening', resolve));
    const fake = new Client('127.0.0.1', wss.address().port);
    const conn = new Promise((resolve) => wss.once('connection', resolve));
    fake.connect();
    const peer = await conn;
    peer.send('null');
    peer.send('{"type":"__proto__"}');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(fake.ws && fake.ws.readyState, 1, '收到异常帧后连接应保持可用');
    fake.disconnect();
    peer.close();
    await new Promise((resolve) => wss.close(resolve));
  } finally {
    global.fetch = originalFetch;
  }
});

test('cli · parseArgs 支持 TLS/URL', () => {
  const { parseArgs } = require('../cli');
  assert.deepEqual(parseArgs(['--server', 'https://10.0.0.5:3443']), { server: '10.0.0.5', port: 3443, tls: true });
  assert.deepEqual(parseArgs(['--server', '10.0.0.5', '--port', '3443', '--tls']), {
    server: '10.0.0.5',
    port: 3443,
    tls: true,
  });
  assert.deepEqual(parseArgs(['--server', '2001:db8::1']), {
    server: '2001:db8::1',
    port: 3000,
    tls: false,
  });
  assert.deepEqual(parseArgs(['--server', '[::1]:3443', '--tls']), {
    server: '::1',
    port: 3443,
    tls: true,
  });
  // 非法 URL/端口不能抛异常或产生 NaN 端口，应回退到已有配置
  assert.equal(parseArgs(['--server', 'https://']).port, 3000);
  assert.equal(parseArgs(['--server', '10.0.0.5:abc']).port, 3000);
  assert.equal(parseArgs(['--server', '10.0.0.5:99999']).port, 3000);
  assert.equal(parseArgs(['--server', '10.0.0.5', '--port', 'abc']).port, 3000);
  assert.equal(parseArgs(['--server', '10.0.0.5', '--port', '70000']).port, 3000);
  assert.deepEqual(parseArgs(['--server', '--port', '3001']), { server: '127.0.0.1', port: 3001, tls: false });
  assert.equal(parseArgs(['--server', '10.0.0.5', '--port', '3443abc']).port, 3000);
  assert.equal(parseArgs([]).tls, false);
});
