// Gateway 生命周期：本机/互联选择、连接失败回退、互联配置轮询切换
import { GatewayChat } from './gateway-client.js';
import { connectorApi, fetchGatewayTarget } from './api.js';
import { getGatewaySettings, buildWsUrl } from './config.js';

export class GatewayManager {
  constructor({ cfg, log, onGatewayChange = () => {} }) {
    const settings = getGatewaySettings(cfg);
    this.cfg = cfg;
    this.log = log;
    this.onGatewayChange = onGatewayChange;
    this.port = settings.port;
    this.defaultToken = settings.token;
    this.gateway = null;
    this.currentHost = null;
    this.currentToken = null;
    this.timer = null;
    this.stopped = false;
    this._polling = false;
  }

  async start() {
    const target = await this._resolveTarget();
    if (this.stopped) throw new Error('GatewayManager 已停止');
    const ok = await this._activate(target.host, target.token, { fallback: true });
    if (this.stopped) {
      if (this.gateway) {
        try { this.gateway.stop(); } catch {}
        this.gateway = null;
      }
      throw new Error('GatewayManager 已停止');
    }
    if (!ok) throw new Error('Gateway 连接失败');

    this.timer = setInterval(() => {
      this._poll().catch((err) => this.log('[localchat] 互联配置轮询失败: ' + err.message));
    }, 30000);
    this.timer.unref?.();
    return this.gateway;
  }

  async _resolveTarget() {
    try {
      const target = await fetchGatewayTarget(this.cfg);
      if (target.acceptedCount > 0) {
        this.log(`[localchat] 使用互联 OpenClaw: ${target.host}${target.token ? '' : '（无 token，可能认证失败）'}`);
        if (target.acceptedCount > 1) {
          this.log(`[localchat] 检测到 ${target.acceptedCount} 个已互联，仅使用第一个: ${target.host}`);
        }
        return { host: target.host, token: target.token };
      }
    } catch (err) {
      this.log('[localchat] 查询互联配置失败（使用本机 OpenClaw）: ' + err.message);
    }
    return { host: '127.0.0.1', token: null };
  }

  // 只有新 Gateway 连接成功后才停止旧 Gateway，避免短暂断线变永久离线。
  async _connect(host, token) {
    if (this.stopped) throw new Error('GatewayManager 已停止');
    const url = buildWsUrl(host, this.port);
    // 本机 Gateway 才回退使用本机配置 token；远端互联未提供 token 时必须传 null，
    // 不能把本机 token 发送到远端主机。
    const isLocalHost = host === '127.0.0.1' || host === '::1' || host === 'localhost';
    const nextToken = token || (isLocalHost ? this.defaultToken : null);
    const next = new GatewayChat({ url, token: nextToken, log: this.log });
    try {
      await next.start();
    } catch (err) {
      try { next.stop(); } catch {}
      throw err;
    }
    // 握手期间被 stop()：丢弃新连接，不能再写回状态或触发回调。
    if (this.stopped) {
      try { next.stop(); } catch {}
      throw new Error('GatewayManager 已停止');
    }
    const old = this.gateway;
    this.gateway = next;
    this.onGatewayChange(next);
    if (old) {
      try { old.stop(); } catch {}
    }
    this.log(`[localchat] Gateway 已连接 (${url})`);
    return next;
  }

  async _activate(host, token, { fallback = true } = {}) {
    if (this.stopped) return false;
    try {
      await this._connect(host, token);
      if (this.stopped) return false;
      this.currentHost = host;
      this.currentToken = token;
      return true;
    } catch (err) {
      if (this.stopped) return false;
      this.log(`[localchat] Gateway 连接失败 (${host}): ${err.message}`);
      if (!fallback || host === '127.0.0.1') return false;
      // 回退本机；如果本机已经健康在线，直接保留，避免每 30 秒重建一次。
      if (this.currentHost === '127.0.0.1' && this.gateway && this.gateway.ready) {
        this.log('[localchat] 保留现有本机 Gateway');
        return true;
      }
      try {
        await this._connect('127.0.0.1', null);
        if (this.stopped) return false;
        this.currentHost = '127.0.0.1';
        this.currentToken = null;
        this.log('[localchat] 已回退本机 Gateway');
        return true;
      } catch (localErr) {
        this.log(`[localchat] 本机 Gateway 连接失败: ${localErr.message}`);
        return false;
      }
    }
  }

  async _poll() {
    if (this.stopped || this._polling) return;
    this._polling = true;
    try {
      const res = await connectorApi(this.cfg, '/api/ai/peers');
      // API 错误响应（429/500/401 等）不能当作“没有互联”从而错误切回本机
      if (this.stopped || !res || !Array.isArray(res.peers)) return;
      const peers = res.peers;
      const accepted = peers.filter((p) => p.status === 'accepted');
      if (accepted.length > 1) {
        this.log(`[localchat] 检测到 ${accepted.length} 个已互联，仅使用第一个: ${accepted[0].ip}`);
      }
      const nextHost = accepted.length > 0 ? accepted[0].ip : '127.0.0.1';
      const nextToken = accepted.length > 0 ? accepted[0].token || null : null;
      const healthy = !!(this.gateway && this.gateway.ready);

      if (healthy && nextHost === this.currentHost && nextToken === this.currentToken) return;
      this.log(`[localchat] Gateway 状态变化: ${this.currentHost || '(未连接)'} -> ${nextHost}`);
      const ok = await this._activate(nextHost, nextToken, { fallback: true });
      if (!ok && !this.stopped) this.log('[localchat] Gateway 切换失败，等待下一次轮询重试');
    } finally {
      this._polling = false;
    }
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.gateway) {
      try { this.gateway.stop(); } catch {}
      this.gateway = null;
    }
  }
}
