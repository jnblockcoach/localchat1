// OpenClaw Gateway WebSocket 客户端封装
// 用官方 GatewayClient（内部模块）连接 Gateway，通过 chat.send 与 agent 会话对话，
// 收集 assistant 事件流得到完整回复。
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';

async function importInternalModule(fileName) {
  const url = new URL(`./node_modules/openclaw/dist/${fileName}`, import.meta.url);
  return await import(url.href);
}

// 探测 GatewayClient 类（内部模块导出名为压缩短名，遍历 src-*.js 按类名识别）
async function resolveGatewayClient() {
  const distDir = new URL('./node_modules/openclaw/dist/', import.meta.url);
  const files = readdirSync(distDir).filter((f) => /^src-[A-Za-z0-9]+\.js$/.test(f));
  for (const file of files) {
    const mod = await importInternalModule(file);
    const client = Object.values(mod).find(
      (v) => typeof v === 'function' && (v.name === 'GatewayClient' || /^class\s+GatewayClient/.test(Function.prototype.toString.call(v)))
    );
    if (client) return client;
  }
  throw new Error('未识别到 GatewayClient 类');
}

// 探测客户端身份常量（clientName/mode 枚举）
async function resolveClientInfo() {
  const distDir = new URL('./node_modules/openclaw/dist/', import.meta.url);
  const files = readdirSync(distDir);
  const infoFile = files.find((f) => /^client-info-[A-Za-z0-9]+\.js$/.test(f));
  if (!infoFile) return { clientName: 'cli', mode: 'cli' };
  const mod = await importInternalModule(infoFile);
  const names = Object.values(mod).find(
    (v) => v && typeof v === 'object' && typeof v.WEBCHAT_UI === 'string'
  );
  const modes = Object.values(mod).find(
    (v) => v && typeof v === 'object' && typeof v.WEBCHAT === 'string' && typeof v.CLI === 'string'
  );
  return {
    clientName: (names && names.CLI) || 'cli',
    mode: (modes && modes.CLI) || 'cli',
  };
}

let cachedClientClass = null;
let cachedClientInfo = null;

export class GatewayChat {
  constructor({ url, token, log = console.log }) {
    this.url = url;
    this.token = token;
    this.log = log;
    this.client = null;
    this.ready = false;
    // 进行中的会话回复收集：sessionKey -> { text, timer }
    this.pending = new Map();
    // M4：同一会话串行（防止并发覆盖导致回复错乱）
    this._sessionQueues = new Map();
  }

  async start() {
    if (!cachedClientClass) cachedClientClass = await resolveGatewayClient();
    if (!cachedClientInfo) cachedClientInfo = await resolveClientInfo();
    const GatewayClient = cachedClientClass;
    let closeError = null;

    this.client = new GatewayClient({
      url: this.url,
      token: this.token,
      preauthHandshakeTimeoutMs: 15000,
      clientName: cachedClientInfo.clientName,
      clientDisplayName: 'localchat-plugin',
      clientVersion: '2.0.0',
      platform: process.platform,
      mode: cachedClientInfo.mode,
      deviceIdentity: null,
      instanceId: randomUUID(),
      minProtocol: 4,
      maxProtocol: 4,
      onHelloOk: () => {
        this.ready = true;
        closeError = null;
        this.log('[gateway] 已连接');
      },
      onEvent: (evt) => this._onEvent(evt),
      onConnectError: (err) => {
        closeError = err instanceof Error ? err : new Error(String(err));
      },
      onClose: () => {
        this.ready = false;
        closeError = new Error('Gateway 连接关闭');
        this.log('[gateway] 连接断开');
        // N3：断线时拒绝所有等待中的回复，避免调用方挂起
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          clearTimeout(entry.hardTimer);
          if (entry.onError) entry.onError(new Error('Gateway 连接断开'));
        }
        this.pending.clear();
      },
      onGap: () => {},
    });
    try {
      this.client.start();
      if (!this.ready && !closeError) {
        // 等待 hello；onClose 时立即失败，不空等整个超时窗口
        for (let i = 0; i < 80 && !this.ready && !closeError; i++) {
          await new Promise((r) => setTimeout(r, 200));
        }
      }
      if (closeError) throw closeError;
      if (!this.ready) throw new Error('Gateway 连接超时');
    } catch (err) {
      try { this.stop(); } catch {}
      throw err;
    }
  }

  _onEvent(evt) {
    const e = evt && evt.event;
    const p = evt && evt.payload;
    if (e !== 'agent' || !p) return;

    const sessionKey = p.sessionKey;
    const stream = p.stream;

    if (stream === 'assistant' && p.data && typeof p.data.delta === 'string') {
      const entry = this.pending.get(sessionKey);
      if (entry) {
        entry.text += p.data.delta;
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => this._finish(sessionKey), 3000);
      }
    } else if (stream === 'lifecycle' && p.data && p.data.phase === 'end') {
      this._finish(sessionKey);
    }
  }

  _finish(sessionKey) {
    const entry = this.pending.get(sessionKey);
    if (!entry) return;
    clearTimeout(entry.timer);
    clearTimeout(entry.hardTimer);
    this.pending.delete(sessionKey);
    // N3：即使无可见文本也要结束 Promise（否则兜底超时后队列死锁）
    entry.onReply(entry.text.trim());
  }

  // 发送消息到 agent 会话，异步返回完整回复（同一会话串行执行）
  sendChat({ sessionKey, message }) {
    if (!this.ready || !this.client) return Promise.reject(new Error('Gateway 未连接'));
    const queue = this._sessionQueues.get(sessionKey) || Promise.resolve();
    const task = queue.then(() => this._doSendChat({ sessionKey, message }));
    const tail = task.catch(() => {});
    this._sessionQueues.set(sessionKey, tail);
    // R11：队列完成后清理映射，避免长运行下 Map 持续增长；
    // 仅当仍是最新队尾时才删除（期间可能有新任务接续）
    tail.finally(() => {
      if (this._sessionQueues.get(sessionKey) === tail) {
        this._sessionQueues.delete(sessionKey);
      }
    });
    return task;
  }

  async _doSendChat({ sessionKey, message }) {
    if (!this.ready || !this.client) throw new Error('Gateway 已停止或未连接');
    const runId = randomUUID();
    const entry = {
      runId,
      text: '',
      onReply: null,
      onError: null,
      timer: null,     // assistant 增量防抖定时器
      hardTimer: null, // L6：180s 兜底定时器（stop/断线时需要可清理）
    };
    const reply = new Promise((resolve, reject) => {
      entry.onReply = resolve;
      entry.onError = reject;
      entry.hardTimer = setTimeout(() => this._finish(sessionKey), 180000);
      this.pending.set(sessionKey, entry);
    });
    // 断线/stop 可能在 request 仍未结束时先 reject reply，提前挂空 handler 防止 unhandledRejection。
    reply.catch(() => {});
    // 清理当前会话的 pending 条目；仅当它仍是本次请求对应的条目时才删除，
    // 避免旧请求的异常/超时误伤后续排队的请求。
    const clearPending = () => {
      if (this.pending.get(sessionKey) !== entry) return;
      clearTimeout(entry.timer);
      clearTimeout(entry.hardTimer);
      this.pending.delete(sessionKey);
    };
    let res;
    try {
      res = await this.client.request('chat.send', {
        sessionKey,
        agentId: 'main',
        message,
        idempotencyKey: runId,
      });
    } catch (err) {
      clearPending();
      throw err;
    }
    const status = res && res.status;
    if (status && status !== 'started') {
      // F10：异常路径同样清理 pending 与兜底定时器
      clearPending();
      throw new Error(`chat.send 状态异常: ${status}`);
    }
    return await reply;
  }

  stop() {
    // N3：主动停止时拒绝所有等待中的回复，避免调用方永久挂起
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      clearTimeout(entry.hardTimer);
      if (entry.onError) entry.onError(new Error('Gateway 已停止'));
    }
    this.pending.clear();
    this._sessionQueues.clear();
    if (this.client) {
      try { this.client.stop(); } catch {}
      this.client = null;
    }
    this.ready = false;
  }
}
