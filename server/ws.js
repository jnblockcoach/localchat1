// WebSocket 网关：认证、消息路由、事件通知、心跳、限流
// 所有入站帧先校验为普通对象，再按 schema 校验字段；任何异常都不会击穿进程。
const WebSocket = require('ws');
const config = require('./config');
const logger = require('./logger');
const Users = require('./models/users');
const Friends = require('./models/friends');
const Groups = require('./models/groups');
const Messages = require('./models/messages');
const Files = require('./models/files');
const Blocks = require('./models/blocks');
const { validateWs } = require('./validate');
const { verifyAuthIp, normalizeIp } = require('./auth-utils');
const { isAllowedOrigin, isAllowedHost } = require('./origin');
const { AppError } = require('./errors');
const { isMentioned } = require('./util/mention');

const clients = new Map();

// 未认证 WS 连接的认证失败按 IP 限速，避免通过错误差异/高频尝试枚举账号。
const AUTH_FAIL_WINDOW_MS = 60000;
const AUTH_FAIL_MAX = 20;
const AUTH_FAIL_MAX_ENTRIES = 10000;
const authFailures = new Map();

function authFailureBlocked(ipKey) {
  const bucket = authFailures.get(ipKey);
  if (!bucket) return false;
  if (Date.now() > bucket.resetAt) {
    authFailures.delete(ipKey);
    return false;
  }
  return bucket.count >= AUTH_FAIL_MAX;
}

function recordAuthFailure(ipKey) {
  const now = Date.now();
  if (!authFailures.has(ipKey) && authFailures.size >= AUTH_FAIL_MAX_ENTRIES) {
    for (const [key, bucket] of authFailures) {
      if (bucket.resetAt <= now) authFailures.delete(key);
    }
    // 清理后仍超限：驱逐最早条目，保证 Map 有硬上限
    while (authFailures.size >= AUTH_FAIL_MAX_ENTRIES) {
      const oldest = authFailures.keys().next().value;
      if (oldest === undefined) break;
      authFailures.delete(oldest);
    }
  }
  let bucket = authFailures.get(ipKey);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + AUTH_FAIL_WINDOW_MS };
    authFailures.set(ipKey, bucket);
  }
  bucket.count++;
}

// WS 连接数/握手频率限制：按来源 IP 限制活跃连接与每 10 秒握手次数，避免耗尽 fd/定时器。
const WS_CONN_WINDOW_MS = 10000;
const WS_HANDSHAKE_MAX = 300;
const WS_CONN_MAX_ACTIVE = 120;
const WS_LIMIT_MAX_ENTRIES = 10000;
const wsConnections = new Map();

function allowWsConnection(ipKey) {
  const now = Date.now();
  if (!wsConnections.has(ipKey) && wsConnections.size >= WS_LIMIT_MAX_ENTRIES) {
    for (const [key, bucket] of wsConnections) {
      if (bucket.active === 0 && now - bucket.windowStart >= WS_CONN_WINDOW_MS) wsConnections.delete(key);
    }
    while (wsConnections.size >= WS_LIMIT_MAX_ENTRIES) {
      const oldest = wsConnections.keys().next().value;
      if (oldest === undefined) break;
      wsConnections.delete(oldest);
    }
  }
  let bucket = wsConnections.get(ipKey);
  if (!bucket) {
    bucket = { windowStart: now, count: 0, active: 0 };
    wsConnections.set(ipKey, bucket);
  }
  if (now - bucket.windowStart >= WS_CONN_WINDOW_MS) {
    bucket.windowStart = now;
    bucket.count = 0;
  }
  if (bucket.active >= WS_CONN_MAX_ACTIVE || bucket.count >= WS_HANDSHAKE_MAX) return false;
  bucket.count++;
  bucket.active++;
  return true;
}

function releaseWsConnection(ipKey) {
  const bucket = wsConnections.get(ipKey);
  if (!bucket) return;
  bucket.active = Math.max(0, bucket.active - 1);
  if (bucket.active === 0 && Date.now() - bucket.windowStart >= WS_CONN_WINDOW_MS) {
    wsConnections.delete(ipKey);
  }
}

const TEXT = { type: 'string', min: 1, max: config.LIMITS.message, multiline: true };
const MESSAGE_SCHEMAS = {
  auth: { userId: { type: 'id' } },
  private_msg: { receiverId: { type: 'id' }, content: TEXT },
  group_msg: { groupId: { type: 'id' }, content: TEXT },
  file_msg: {
    receiverId: { type: 'id', required: false },
    groupId: { type: 'id', required: false },
    fileId: { type: 'id' },
  },
  recall: { messageId: { type: 'id' } },
};

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {}
  }
}

function sendError(ws, message) {
  if (ws.readyState !== WebSocket.OPEN) return;
  // 未认证连接限流错误输出，避免刷屏
  if (!ws.userId) {
    const now = Date.now();
    if (ws._lastErrorAt && now - ws._lastErrorAt < 5000) return;
    ws._lastErrorAt = now;
  }
  send(ws, { type: 'error', message });
}

function assertAuth(ws) {
  if (!ws.userId) throw new AppError(401, '请先认证', 'UNAUTHORIZED');
  return ws.userId;
}

// 每连接 10 秒最多 30 条
function allowMessage(ws) {
  const now = Date.now();
  if (!ws._rateStart || now - ws._rateStart > config.WS.rateWindowMs) {
    ws._rateStart = now;
    ws._rateCount = 0;
    ws._rateWarned = false;
  }
  ws._rateCount++;
  if (ws._rateCount > config.WS.rateMax) {
    if (!ws._rateWarned) {
      ws._rateWarned = true;
      sendError(ws, '发送过于频繁，请稍后再试');
    }
    return false;
  }
  return true;
}

function onFrame(ws, raw, ip) {
  try {
    // 所有入站帧都计入每连接限流，包括畸形 JSON、未知 type 和超大字段。
    if (!allowMessage(ws)) return;
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      return sendError(ws, '无效的消息格式');
    }
    // C1 类问题根因：JSON 可为 null/数字/字符串/数组，必须先校验为普通对象
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return sendError(ws, '无效的消息格式');
    }
    if (
      typeof data.type !== 'string' ||
      !Object.prototype.hasOwnProperty.call(MESSAGE_SCHEMAS, data.type) ||
      !Object.prototype.hasOwnProperty.call(HANDLERS, data.type)
    ) {
      return sendError(ws, '未知消息类型');
    }

    const payload = validateWs(MESSAGE_SCHEMAS[data.type], data);
    const handler = HANDLERS[data.type];
    if (typeof handler !== 'function') return sendError(ws, '未知消息类型');
    handler(ws, payload, ip);
  } catch (err) {
    if (err instanceof AppError) return sendError(ws, err.message);
    logger.error(`WS 消息处理异常: ${err && err.stack ? err.stack : err}`);
    sendError(ws, '处理失败');
  }
}

function handleAuth(ws, payload, ip) {
  const userId = payload.userId;
  const ipKey = normalizeIp(ip);
  if (authFailureBlocked(ipKey)) return sendError(ws, '认证失败次数过多，请稍后再试');
  const user = Users.byId(userId);
  if (!user || !verifyAuthIp(ip, user)) {
    recordAuthFailure(ipKey);
    return sendError(ws, '认证失败：账号不存在或不属于当前设备');
  }
  if (ws.userId && ws.userId !== userId) {
    return sendError(ws, '该连接已认证为其他账号，请重新建立连接');
  }
  authFailures.delete(ipKey);

  const old = clients.get(userId);
  if (old && old !== ws && old.readyState === WebSocket.OPEN) {
    try {
      old.send(JSON.stringify({ type: 'kicked', userId }));
      old.close();
    } catch {}
  }

  ws.userId = userId;
  if (ws._authTimer) {
    clearTimeout(ws._authTimer);
    ws._authTimer = null;
  }
  clients.set(userId, ws);
  logger.info(`WS 认证成功: userId=${userId} ip=${normalizeIp(ip)}`);

  send(ws, { type: 'authenticated', userId });
  broadcastToFriends(userId, { type: 'friend_online', userId });
  send(ws, { type: 'online_users', userIds: Array.from(clients.keys()) });
}

function handlePrivate(ws, payload) {
  const senderId = assertAuth(ws);
  const { receiverId, content } = payload;

  const receiver = Users.byId(receiverId);
  if (!receiver) throw new AppError(404, '接收者不存在', 'NOT_FOUND');

  const rel = Friends.relationship(senderId, receiverId);
  if (!rel || rel.status !== 'accepted') throw new AppError(403, '你们还不是好友，无法发送消息', 'FORBIDDEN');
  if (Blocks.hasBlocked(receiverId, senderId)) {
    throw new AppError(403, '消息发送失败：对方已将你拉黑', 'FORBIDDEN');
  }
  if (Blocks.hasBlocked(senderId, receiverId)) {
    throw new AppError(403, '消息发送失败：你已拉黑对方，请先取消拉黑', 'FORBIDDEN');
  }

  const message = Messages.create({ type: 'private', senderId, receiverId, content });
  const event = { type: 'new_private_msg', message };
  notifyUser(receiverId, event);
  send(ws, event);
}

function handleGroup(ws, payload) {
  const senderId = assertAuth(ws);
  const { groupId, content } = payload;

  if (!Groups.role(groupId, senderId)) throw new AppError(403, '你不是该群成员，无法发送消息', 'FORBIDDEN');
  const group = Groups.byId(groupId);
  if (!group) throw new AppError(403, '你不是该群成员，无法发送消息', 'FORBIDDEN');

  const message = Messages.create({ type: 'group', senderId, groupId, content });
  const event = { type: 'new_group_msg', message };
  const members = Groups.members(groupId);

  for (const member of members) {
    if (member.id === senderId || Groups.isMuted(member.id, groupId)) continue;
    notifyUser(member.id, event);
  }
  send(ws, event);

  const mentioned = members.filter((m) => m.id !== senderId && isMentioned(content, m.username));
  for (const member of mentioned) {
    if (Groups.isMuted(member.id, groupId)) continue;
    notifyUser(member.id, {
      type: 'mention',
      groupId,
      from: { id: senderId, username: message.sender_name },
      content,
    });
  }
}

function handleFile(ws, payload) {
  const senderId = assertAuth(ws);
  const { receiverId, groupId, fileId } = payload;
  if ((receiverId ? 1 : 0) + (groupId ? 1 : 0) !== 1) {
    throw new AppError(400, '文件消息必须指定一个接收目标', 'VALIDATION');
  }

  const file = Files.byId(fileId);
  if (!file) throw new AppError(404, '文件不存在', 'NOT_FOUND');
  if (Number(file.uploader_id) !== senderId) throw new AppError(403, '无权发送该文件', 'FORBIDDEN');

  if (groupId) {
    if (!Groups.role(groupId, senderId)) throw new AppError(403, '你不是该群成员，无法发送文件', 'FORBIDDEN');
    if (!Groups.byId(groupId)) throw new AppError(403, '你不是该群成员，无法发送文件', 'FORBIDDEN');
  } else {
    if (!Users.byId(receiverId)) throw new AppError(404, '接收者不存在', 'NOT_FOUND');
    const rel = Friends.relationship(senderId, receiverId);
    if (!rel || rel.status !== 'accepted') throw new AppError(403, '你们还不是好友，无法发送文件', 'FORBIDDEN');
    if (Blocks.hasBlocked(receiverId, senderId)) {
      throw new AppError(403, '消息发送失败：对方已将你拉黑', 'FORBIDDEN');
    }
    if (Blocks.hasBlocked(senderId, receiverId)) {
      throw new AppError(403, '消息发送失败：你已拉黑对方，请先取消拉黑', 'FORBIDDEN');
    }
  }

  const message = Messages.create({
    type: groupId ? 'group' : 'private',
    senderId,
    receiverId: receiverId || null,
    groupId: groupId || null,
    content: file.original_name,
    fileId,
  });
  const event = { type: 'new_file_msg', message };

  if (groupId) {
    for (const member of Groups.members(groupId)) {
      if (member.id === senderId || Groups.isMuted(member.id, groupId)) continue;
      notifyUser(member.id, event);
    }
  } else {
    notifyUser(receiverId, event);
  }
  send(ws, event);
}

function handleRecall(ws, payload) {
  const userId = assertAuth(ws);
  const message = Messages.recall(payload.messageId, userId);
  if (!message) throw new AppError(403, '撤回失败（超过2分钟或非发送者）', 'FORBIDDEN');
  notifyMessageRecalled(message);
}

const HANDLERS = {
  auth: handleAuth,
  private_msg: handlePrivate,
  group_msg: handleGroup,
  file_msg: handleFile,
  recall: handleRecall,
};

function notifyUser(userId, payload) {
  const ws = clients.get(Number(userId));
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {}
  }
}

function broadcastToFriends(userId, payload) {
  for (const friend of Friends.list(userId)) notifyUser(friend.id, payload);
}

function notifyFriendRequest(userId, friendId) {
  const user = Users.byId(userId);
  if (user) notifyUser(friendId, { type: 'friend_request', from: { id: user.id, ip: user.ip, username: user.username } });
}

function notifyRequestHandled(friendId, userId, status) {
  const user = Users.byId(userId);
  if (user) {
    notifyUser(friendId, {
      type: 'request_handled',
      by: { id: user.id, ip: user.ip, username: user.username },
      status,
    });
  }
}

function notifyNewFriend(userId, friendId) {
  const user = Users.byId(userId);
  if (user) notifyUser(friendId, { type: 'new_friend', user: { id: user.id, ip: user.ip, username: user.username } });
}

function notifyFriendRemoved(userId, friendId) {
  const user = Users.byId(userId);
  notifyUser(friendId, {
    type: 'friend_removed',
    by: user ? { id: user.id, ip: user.ip, username: user.username } : { id: userId },
  });
}

function notifyGroupMemberAdded(userId, group) {
  notifyUser(userId, { type: 'group_added', group });
}

function notifyGroupMemberRemoved(userId, groupId) {
  notifyUser(userId, { type: 'group_removed', groupId });
}

// 通知群内所有成员刷新群资料/成员列表（公告、转让、成员变更等）。
function notifyGroupUpdated(memberIds, group, members) {
  const payload = { type: 'group_updated', group, members };
  for (const id of new Set(memberIds.map(Number))) notifyUser(id, payload);
}

function notifyGroupDeleted(memberIds, groupId, groupName) {
  for (const id of new Set(memberIds.map(Number))) {
    notifyUser(id, { type: 'group_deleted', groupId, groupName });
  }
}

function notifyIpAccounts(ip, payload) {
  for (const user of Users.byIp(ip)) notifyUser(user.id, payload);
}

function notifyMessageRecalled(message) {
  const event = { type: 'msg_recalled', message };
  if (message.type === 'private') {
    notifyUser(message.receiver_id, event);
    notifyUser(message.sender_id, event);
  } else {
    for (const member of Groups.members(message.group_id)) {
      // 撤回是完整性事件，不能因群免打扰而跳过；否则客户端会继续显示已撤回内容。
      notifyUser(member.id, event);
    }
  }
}

function startHeartbeat(wss) {
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {}
    }
  }, config.WS.heartbeatMs);
  wss.on('close', () => clearInterval(timer));
}

function setupWebSocket(server) {
  const wss = new WebSocket.Server({ server, maxPayload: config.WS.maxPayload });
  // ws 会把底层 HTTP server 的 error 重新 emit 到 wss；没有监听器会再次抛出。
  wss.on('error', (err) => logger.error(`WS 服务器错误: ${err.message}`));

  wss.on('connection', (ws, req) => {
    // 尽早挂 error 监听：被拒绝的连接/后续传输错误不能变成未捕获 error 事件。
    ws.on('error', (err) => logger.warn(`WS 错误: ${err.message}`));
    // 浏览器来源校验；无 Origin 的 CLI/便携/插件保持兼容。Host 必须属于本机/受信主机。
    if (!isAllowedHost(req) || !isAllowedOrigin(req)) {
      try {
        ws.close(1008, 'origin not allowed');
      } catch {}
      return;
    }
    const ip = req.socket.remoteAddress;
    const ipKey = normalizeIp(ip);
    if (!allowWsConnection(ipKey)) {
      try {
        ws.close(1008, 'too many connections');
      } catch {}
      return;
    }
    ws.isAlive = true;
    ws._authTimer = setTimeout(() => {
      if (!ws.userId) {
        try {
          ws.close(1008, 'auth timeout');
        } catch {}
      }
    }, config.WS.authTimeoutMs);

    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (raw) => onFrame(ws, raw, ip));
    ws.on('close', () => {
      releaseWsConnection(ipKey);
      if (ws._authTimer) {
        clearTimeout(ws._authTimer);
        ws._authTimer = null;
      }
      const userId = ws.userId;
      if (userId && clients.get(userId) === ws) {
        clients.delete(userId);
        broadcastToFriends(userId, { type: 'friend_offline', userId });
      }
    });
  });

  startHeartbeat(wss);
  return wss;
}

module.exports = {
  setupWebSocket,
  clients,
  notifyUser,
  notifyFriendRequest,
  notifyRequestHandled,
  notifyNewFriend,
  notifyFriendRemoved,
  notifyGroupMemberAdded,
  notifyGroupMemberRemoved,
  notifyGroupUpdated,
  notifyGroupDeleted,
  notifyIpAccounts,
  notifyMessageRecalled,
};
