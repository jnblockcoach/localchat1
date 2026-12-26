// OpenClaw LocalChat Channel 插件：连接编排（连接器 + Gateway 管理器 + 消息链路）
import { createChatChannelPlugin } from 'openclaw/plugin-sdk/channel-core';
import { getChatChannelMeta } from 'openclaw/plugin-sdk/channel-plugin-common';
import { LocalChatConnector } from './connector.js';
import { GatewayManager } from './gateway-manager.js';
import { CHANNEL_ID, resolveAccount, configAdapter } from './config.js';
import { handleInbound } from './inbound.js';

// 模块级单例：startAccount 可能被 gateway 多次调用，避免多套连接互踢
let sharedConnector = null;
let sharedGateway = null;
let sharedPeerPoll = null;
let sharedManager = null;
// 记录复用共享连接的上下文；只有最后一个上下文停止时才真正断开共享资源。
const sharedContexts = new Set();
// 记录已请求停止的上下文，用于取消仍在进行中的启动流程。
const cancelledContexts = new WeakSet();

function createLog(ctx) {
  return (message) => {
    try {
      const logger = ctx.runtime && ctx.runtime.logging
        ? ctx.runtime.logging.getChildLogger({ plugin: CHANNEL_ID })
        : null;
      if (logger && logger.info) logger.info(message);
      else console.log(message);
    } catch {
      console.log(message);
    }
  };
}

// 注册 AI 消息处理（注意：AI 账号在插件启动后才注册时，轮询成功后也必须调用）
function attachInbound({ connector, manager, log }) {
  connector.onMessage((inbound) => {
    handleInbound({ connector, gateway: manager.gateway, inbound }).catch((err) => {
      log(`[localchat] inbound 处理失败: ${err.message}`);
    });
  });
}

export const localChatPlugin = createChatChannelPlugin({
  base: {
    id: CHANNEL_ID,
    meta: getChatChannelMeta(CHANNEL_ID),
    capabilities: {
      chatTypes: ['direct', 'group'],
      threads: false,
      blockStreaming: false,
    },
    reload: { configPrefixes: ['channels.localchat'] },
    configSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        serverUrl: { type: 'string' },
        botUserId: { type: ['integer', 'null'] },
        botUsername: { type: 'string' },
        mentionOnly: { type: 'boolean' },
      },
    },
    config: configAdapter,
    setup: {
      label: 'LocalChat',
      description: '连接局域网 LocalChat 服务器，把 AI 接入聊天',
      getAccountParams: () => ['serverUrl'],
    },
    // gateway 适配器必须放在 base 内
    gateway: {
      startAccount: async (ctx) => {
        const account = resolveAccount(ctx.cfg);
        cancelledContexts.delete(ctx);

        // 复用已建立的连接（gateway 重启/恢复时会重复调用 startAccount）
        if (sharedConnector && sharedGateway) {
          sharedContexts.add(ctx);
          ctx.connector = sharedConnector;
          ctx.gateway = sharedGateway;
          if (sharedPeerPoll) ctx.peerPollTimer = sharedPeerPoll;
          if (sharedManager) ctx.gatewayManager = sharedManager;
          if (ctx.ready) ctx.ready();
          return;
        }

        const log = createLog(ctx);
        // 早期登记，便于 stopAccount 在 manager/connector 尚未就绪时也能取消
        sharedContexts.add(ctx);
        const manager = new GatewayManager({
          cfg: ctx.cfg,
          log,
          onGatewayChange: (gateway) => {
            ctx.gateway = gateway;
            if (!cancelledContexts.has(ctx) && !manager.stopped) sharedGateway = gateway;
          },
        });
        ctx.gatewayManager = manager;
        sharedManager = manager;
        try {
          await manager.start();
        } catch (err) {
          if (sharedContexts.has(ctx)) sharedContexts.delete(ctx);
          if (sharedManager === manager) sharedManager = null;
          // stopAccount 导致的取消不算启动异常
          if (cancelledContexts.has(ctx) || manager.stopped) return;
          throw err;
        }
        if (cancelledContexts.has(ctx) || manager.stopped) {
          if (!manager.stopped) manager.stop();
          if (sharedManager === manager) sharedManager = null;
          if (sharedGateway === manager.gateway) sharedGateway = null;
          sharedContexts.delete(ctx);
          return;
        }
        ctx.peerPollTimer = manager.timer;
        sharedPeerPoll = manager.timer;

        const connector = new LocalChatConnector({
          serverUrl: account.serverUrl,
          botUserId: account.botUserId,
          botUsername: account.botUsername,
          mentionOnly: account.mentionOnly,
          log,
        });
        ctx.connector = connector;
        const started = await connector.start();
        if (cancelledContexts.has(ctx) || manager.stopped || connector.stopped) {
          connector.stop();
          if (sharedConnector === connector) sharedConnector = null;
          if (sharedManager === manager) sharedManager = null;
          if (sharedGateway === manager.gateway) sharedGateway = null;
          if (!manager.stopped) manager.stop();
          sharedContexts.delete(ctx);
          return;
        }
        if (!started) {
          // AI 助理尚未手工注册：轮询等待；注册成功后连接并接上消息处理
          connector._pollTimer = setInterval(async () => {
            if (manager.stopped || connector.stopped || cancelledContexts.has(ctx)) return;
            try {
              const ok = await connector.start();
              if (manager.stopped || connector.stopped || cancelledContexts.has(ctx)) return;
              if (ok) {
                clearInterval(connector._pollTimer);
                connector._pollTimer = null;
                attachInbound({ connector, manager, log });
                log('[localchat] AI 助理已注册并连接');
              }
            } catch (err) {
              log('[localchat] 轮询检查失败: ' + err.message);
            }
          }, 30000);
          connector._pollTimer.unref?.();
          ctx.gateway = manager.gateway;
          sharedConnector = connector;
          sharedGateway = manager.gateway;
          sharedManager = manager;
          if (ctx.ready) ctx.ready();
          return;
        }

        attachInbound({ connector, manager, log });
        ctx.gateway = manager.gateway;
        sharedConnector = connector;
        sharedGateway = manager.gateway;
        sharedManager = manager;
        if (ctx.ready) ctx.ready();
      },

      stopAccount: async (ctx) => {
        cancelledContexts.add(ctx);
        if (sharedContexts.has(ctx)) {
          sharedContexts.delete(ctx);
          if (sharedContexts.size > 0) return;
        } else if (sharedContexts.size > 0) {
          return;
        }
        if (ctx.connector) {
          if (ctx.connector._pollTimer) clearInterval(ctx.connector._pollTimer);
          ctx.connector.stop();
        }
        if (ctx.gatewayManager) ctx.gatewayManager.stop();
        else if (ctx.gateway) {
          try { ctx.gateway.stop(); } catch {}
        }
        if (ctx.peerPollTimer) clearInterval(ctx.peerPollTimer);
        if (sharedPeerPoll) {
          clearInterval(sharedPeerPoll);
          sharedPeerPoll = null;
        }
        sharedConnector = null;
        sharedGateway = null;
        sharedManager = null;
        sharedContexts.clear();
      },
    },
  },

  // 连接测试阶段：默认允许所有局域网用户；正式版应改为 DM 配对审批
  security: {
    dm: {
      channelKey: 'localchat:dm',
      resolvePolicy: () => 'allow',
      resolveAllowFrom: () => ['*'],
    },
  },
});
