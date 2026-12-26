// AI 回复链路：LocalChat 消息 → Gateway 会话 → 分段发回 LocalChat
import { splitReply, chunkDelayMs, fitNotice, TRUNC_NOTICE, REPLY_CHUNK_LIMIT } from './reply-utils.js';
import { buildSessionKey } from './message-utils.js';

// 同一会话的完整回复（含长回复分段/等待）必须串行，避免多段回复交错或乱序。
const sessionQueues = new Map();

export function handleInbound(args) {
  const { connector, inbound } = args;
  const sessionKey = buildSessionKey(inbound);
  const previous = sessionQueues.get(sessionKey) || Promise.resolve();
  const task = previous.catch(() => {}).then(() => handleInboundNow(args));
  const tail = task.catch(() => {});
  sessionQueues.set(sessionKey, tail);
  tail.finally(() => {
    if (sessionQueues.get(sessionKey) === tail) sessionQueues.delete(sessionKey);
  });
  connector.log?.(`[localchat] 会话 ${sessionKey} 排队处理`);
  return task;
}

async function handleInboundNow({ connector, gateway, inbound }) {
  const sessionKey = buildSessionKey(inbound);
  const replyText = await gateway.sendChat({ sessionKey, message: inbound.content });
  const allChunks = splitReply(String(replyText || '').trim());
  if (allChunks.length === 0) return;

  const totalChunks = allChunks.length;
  const truncated = totalChunks > REPLY_CHUNK_LIMIT;
  const chunks = truncated ? allChunks.slice(0, REPLY_CHUNK_LIMIT) : allChunks;
  const suffix = totalChunks > 1 ? ` …（共 ${totalChunks} 段${truncated ? '，已截断' : ''}）` : '';
  connector.log(`[localchat:outbound] ${inbound.type} chat=${inbound.chatId}: ${chunks[0].slice(0, 60)}${suffix}`);

  for (let i = 0; i < chunks.length; i++) {
    const delay = chunkDelayMs(i);
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    let content = chunks[i];
    // 截断提示必须塞进单条上限内
    if (truncated && i === chunks.length - 1) content = fitNotice(content, TRUNC_NOTICE);
    const send = typeof connector.sendTextQueued === 'function'
      ? (payload) => connector.sendTextQueued(payload)
      : (payload) => Promise.resolve(connector.sendText(payload));
    const ok = await send({ type: inbound.type, chatId: inbound.chatId, content });
    if (!ok) {
      connector.log(`[localchat] 分段发送中断（连接断开），剩余 ${chunks.length - i - 1} 段被丢弃`);
      break;
    }
  }
}
