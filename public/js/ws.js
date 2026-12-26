// WebSocket 封装：认证、重连、事件分发
// 关键点：登出（manualClose）后，已排定的重连定时器不得再建立未认证连接。
window.WS = (() => {
  let socket = null;
  let pendingAuth = null;
  let manualClose = false;
  let reconnectTimer = null;
  const handlers = {};

  const OPEN = 1;

  function emit(type, payload) {
    if (typeof type !== 'string') return;
    const handler = Object.prototype.hasOwnProperty.call(handlers, type) ? handlers[type] : null;
    if (typeof handler === 'function') {
      try {
        handler(payload);
      } catch (err) {
        console.error('WS 事件处理失败:', type, err);
      }
    }
  }

  function isOpen() {
    return !!socket && socket.readyState === OPEN;
  }

  function connect() {
    if (socket && (socket.readyState === OPEN || socket.readyState === 0)) {
      if (!manualClose) return;
      // kicked/manualClose 遗留的旧 socket 尚未触发 close 时，强制丢弃并重建
      const stale = socket;
      socket = null;
      try {
        stale.close();
      } catch {}
    }
    manualClose = false;

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}`);
    socket = ws;

    ws.onopen = () => {
      if (socket !== ws) return;
      emit('ws_connected');
      if (pendingAuth) socket.send(JSON.stringify({ type: 'auth', userId: pendingAuth }));
    };

    ws.onmessage = (event) => {
      if (socket !== ws) return;
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!data || typeof data !== 'object') return;
      if (data.type === 'kicked') manualClose = true;
      emit(data.type, data);
    };

    ws.onclose = () => {
      // 旧连接的 close 事件不能覆盖新连接的状态或触发重复重连。
      if (socket !== ws) return;
      emit('ws_disconnected');
      socket = null;
      if (manualClose) return;
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        if (!manualClose) connect();
      }, 3000);
    };

    ws.onerror = (err) => {
      if (socket !== ws) return;
      emit('ws_error', err);
    };
  }

  function auth(userId) {
    pendingAuth = userId;
    if (isOpen()) socket.send(JSON.stringify({ type: 'auth', userId }));
  }

  function send(data) {
    if (isOpen()) {
      try {
        socket.send(JSON.stringify(data));
        return true;
      } catch {}
    }
    emit('send_error', data);
    return false;
  }

  function disconnect() {
    manualClose = true;
    pendingAuth = null;
    clearTimeout(reconnectTimer);
    const ws = socket;
    socket = null;
    if (ws) {
      try {
        ws.close();
      } catch {}
    }
  }

  return {
    connect,
    auth,
    send,
    disconnect,
    isOpen,
    on: (type, handler) => {
      handlers[type] = handler;
    },
    sendPrivateMsg: (receiverId, content) => send({ type: 'private_msg', receiverId, content }),
    sendGroupMsg: (groupId, content) => send({ type: 'group_msg', groupId, content }),
    sendFileMsg: (data) => send({ type: 'file_msg', ...data }),
    recall: (messageId) => send({ type: 'recall', messageId }),
  };
})();
