// OpenClaw 扩展纯逻辑测试（不依赖 OpenClaw SDK / 网络）
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const EXT = path.join(__dirname, '..', 'extensions', 'openclaw-channel-localchat');
const mod = (file) => pathToFileURL(path.join(EXT, file)).href;

test('extension · resolveAccount 默认值与覆盖', async () => {
  const { resolveAccount } = await import(mod('config.js'));
  const defaults = resolveAccount({});
  assert.equal(defaults.serverUrl, 'http://127.0.0.1:3000');
  assert.equal(defaults.botUsername, 'AI助手');
  assert.equal(defaults.mentionOnly, true);
  assert.equal(defaults.configured, false);

  const custom = resolveAccount({
    channels: { localchat: { serverUrl: 'http://10.0.0.2:3000/', botUsername: '小助手', mentionOnly: false } },
  });
  assert.equal(custom.serverUrl, 'http://10.0.0.2:3000');
  assert.equal(custom.botUsername, '小助手');
  assert.equal(custom.mentionOnly, false);
  assert.equal(custom.configured, true);
});

test('extension · buildWsUrl 支持 IPv4/IPv6', async () => {
  const { buildWsUrl } = await import(mod('config.js'));
  assert.equal(buildWsUrl('192.168.1.5', 18789), 'ws://192.168.1.5:18789');
  assert.equal(buildWsUrl('::1', 18789), 'ws://[::1]:18789');
  assert.equal(buildWsUrl('[::1]', 18789), 'ws://[::1]:18789');
});

test('extension · buildSessionKey 私聊/群聊', async () => {
  const { buildSessionKey } = await import(mod('message-utils.js'));
  assert.equal(buildSessionKey({ type: 'private', chatId: 3 }), 'agent:main:localchat:dm:3');
  assert.equal(buildSessionKey({ type: 'group', chatId: 7 }), 'agent:main:localchat:group:7');
  assert.equal(buildSessionKey({ type: 'group', chatId: 7 }, 'other'), 'agent:other:localchat:group:7');
});

test('extension · handleInbound 短回复单条、长回复分段且不超限', async () => {
  const { handleInbound } = await import(mod('inbound.js'));
  const sent = [];
  const connector = {
    log() {},
    sendText(payload) {
      sent.push(payload);
      return true;
    },
  };

  await handleInbound({
    connector,
    gateway: { sendChat: async () => 'hello' },
    inbound: { type: 'private', chatId: 2, content: 'hi' },
  });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { type: 'private', chatId: 2, content: 'hello' });

  sent.length = 0;
  const long = 'a'.repeat(9000);
  await handleInbound({
    connector,
    gateway: { sendChat: async () => long },
    inbound: { type: 'group', chatId: 5, content: 'long' },
  });
  assert.equal(sent.length, 3);
  assert.ok(sent.every((p) => p.content.length <= 4000));
  assert.equal(sent.map((p) => p.content).join(''), long);

  // 同一会话并发回复必须串行，避免第二条回复先于第一条发送
  const ordered = [];
  const queuedConnector = {
    log() {},
    async sendTextQueued(payload) {
      ordered.push(payload.content);
      return true;
    },
  };
  const gateway = {
    sendChat: ({ message }) => (message === 'first'
      ? new Promise((resolve) => setTimeout(() => resolve('A'), 50))
      : Promise.resolve('B')),
  };
  await Promise.all([
    handleInbound({ connector: queuedConnector, gateway, inbound: { type: 'private', chatId: 1, content: 'first' } }),
    handleInbound({ connector: queuedConnector, gateway, inbound: { type: 'private', chatId: 1, content: 'second' } }),
  ]);
  assert.deepEqual(ordered, ['A', 'B']);
});

test('extension · connectorApi / fetchGatewayTarget 读取互联配置', async () => {
  const { connectorApi, fetchGatewayTarget } = await import(mod('api.js'));
  const cfg = { channels: { localchat: { serverUrl: 'http://127.0.0.1:3000' } } };
  const originalFetch = global.fetch;
  try {
    global.fetch = async (url) => {
      assert.match(String(url), /\/api\/ai\/peers$/);
      return {
        text: async () =>
          JSON.stringify({ peers: [{ ip: '10.0.0.2', status: 'accepted', token: 'tk' }] }),
      };
    };
    const target = await fetchGatewayTarget(cfg);
    assert.deepEqual(target, { host: '10.0.0.2', token: 'tk', acceptedCount: 1 });

    global.fetch = async () => ({ text: async () => JSON.stringify({ peers: [] }) });
    assert.deepEqual(await fetchGatewayTarget(cfg), { host: '127.0.0.1', token: null, acceptedCount: 0 });

    global.fetch = async () => {
      throw new Error('offline');
    };
    assert.equal(await connectorApi(cfg, '/api/ai/peers'), null);
  } finally {
    global.fetch = originalFetch;
  }
});

test('extension · connector 支持 https→wss', async () => {
  const { LocalChatConnector } = await import(mod('connector.js'));
  const connector = new LocalChatConnector({ serverUrl: 'https://10.0.0.2:3443' });
  assert.equal(connector.wsUrl, 'wss://10.0.0.2:3443');
});

test('extension · GatewayManager 远端失败时回退本机且不写入错误 currentHost', async () => {
  const { GatewayManager } = await import(mod('gateway-manager.js'));
  const manager = new GatewayManager({
    cfg: {},
    log: () => {},
    onGatewayChange: () => {},
  });
  manager._connect = async (host) => {
    if (host === '10.0.0.9') throw new Error('remote down');
    manager.gateway = { ready: true, stop() {} };
    manager.onGatewayChange(manager.gateway);
    return manager.gateway;
  };
  const ok = await manager._activate('10.0.0.9', null, { fallback: true });
  assert.equal(ok, true);
  assert.equal(manager.currentHost, '127.0.0.1');
  assert.equal(manager.gateway.ready, true);
  manager.stop();

  // Gateway 断线时 reply 提前 reject 不能产生 unhandledRejection
  const { GatewayChat } = await import(mod('gateway-client.js'));
  const chat = new GatewayChat({ url: 'ws://127.0.0.1:1', token: null, log: () => {} });
  chat.ready = true;
  let resolveRequest;
  chat.client = { request: () => new Promise((resolve) => { resolveRequest = resolve; }) };
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.on('unhandledRejection', onUnhandled);
  const task = chat._doSendChat({ sessionKey: 's1', message: 'hi' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pending = chat.pending.get('s1');
  assert.ok(pending, '请求期间应存在 pending 条目');
  clearTimeout(pending.timer);
  clearTimeout(pending.hardTimer);
  pending.onError(new Error('Gateway 连接断开'));
  chat.pending.clear();
  resolveRequest({ status: 'started' });
  await assert.rejects(task, /Gateway 连接断开/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.removeListener('unhandledRejection', onUnhandled);
  assert.equal(unhandled, null, '不应有 unhandledRejection');
});

test('extension · connector 被 kicked 后停止自动重连并使用实际账号名', async () => {
  const { LocalChatConnector, isBotMentioned } = await import(mod('connector.js'));
  assert.equal(isBotMentioned('@AI助手 你好', 'AI助手'), true);
  assert.equal(isBotMentioned('@AI助手2 你好', 'AI助手'), false);
  assert.equal(isBotMentioned('@张三丰 你好', '张三'), false);
  assert.equal(isBotMentioned('@张三 你好', '张三'), true);
  const connector = new LocalChatConnector({
    serverUrl: 'http://127.0.0.1:3000',
    botUsername: '配置名',
    log: () => {},
  });
  connector.queryAiAccount = async () => ({ account: { id: 9, username: '实际名' } });
  const account = await connector.findAiAccount();
  assert.equal(account.id, 9);
  assert.equal(connector.botUsername, '实际名');
  connector._handleMessage({ type: 'kicked', userId: 9 });
  assert.equal(connector._kicked, true);

  // 重连时同步服务器上的最新昵称，避免改名后群 @ 过滤失效
  const reconnected = new LocalChatConnector({ serverUrl: 'http://127.0.0.1:3000', log: () => {} });
  reconnected.queryAiAccount = async () => ({ reachable: true, account: { id: 10, username: '新昵称' } });
  let connectCalled = false;
  reconnected.connect = () => { connectCalled = true; };
  await reconnected._safeReconnect();
  assert.equal(reconnected.botUsername, '新昵称');
  assert.equal(connectCalled, true);
});
