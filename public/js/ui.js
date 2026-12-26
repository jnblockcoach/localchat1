// UI 渲染层：只负责 DOM 渲染与展示状态，不发起业务请求（loadChatView 除外）
window.UI = {
  currentChat: null,
  currentChatType: null,
  currentTab: 'friends',
  onlineUsers: new Set(),
  blockedUsers: new Set(),
  _chatLoadToken: 0,
  _cachedText: {},
  _loadingText: new Set(),
  recalledIds: new Map(),
  _friendRequestsToken: 0,
  _focusBeforeModal: null,

  rememberRecall(id) {
    const n = Number(id);
    if (!n) return;
    this.recalledIds.set(n, Date.now());
    if (this.recalledIds.size > 5000) {
      const oldest = this.recalledIds.keys().next().value;
      this.recalledIds.delete(oldest);
    }
  },

  isRecalled(msg) {
    if (!msg) return false;
    if (msg.status === 'recalled') return true;
    return msg.id !== undefined && this.recalledIds.has(Number(msg.id));
  },

  el(id) {
    return document.getElementById(id);
  },
  show(id) {
    const el = this.el(id);
    if (!el) return;
    el.classList.remove('hidden');
    if (id.endsWith('-modal')) {
      if (!this._focusBeforeModal) this._focusBeforeModal = document.activeElement;
      const target = el.querySelector('input:not([type="hidden"]),textarea,button,select,a[href]');
      if (target && target.focus) {
        setTimeout(() => {
          try { target.focus(); } catch {}
        }, 0);
      }
    }
  },
  hide(id) {
    const el = this.el(id);
    if (!el) return;
    el.classList.add('hidden');
    if (id.endsWith('-modal') && this._focusBeforeModal) {
      const target = this._focusBeforeModal;
      this._focusBeforeModal = null;
      if (target && target.isConnected !== false && target.focus) {
        try { target.focus(); } catch {}
      }
    }
  },

  // 属性安全转义（同时用于文本与属性）
  escapeHtml(text) {
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(text ?? '').replace(/[&<>"']/g, (c) => map[c]);
  },

  formatTime(value) {
    try {
      const date = new Date(value + 'Z');
      if (Number.isNaN(date.getTime())) return value || '';
      const now = new Date();
      const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
      if (date.toDateString() === now.toDateString()) return hm;
      return `${date.getMonth() + 1}/${date.getDate()} ${hm}`;
    } catch {
      return value || '';
    }
  },

  canRecall(createdAt) {
    return Date.now() - new Date(createdAt + 'Z').getTime() <= 120000;
  },

  // ---------- 侧栏 ----------
  renderSidebarList(items, type) {
    const list = this.el('sidebar-list');
    if (!Array.isArray(items) || items.length === 0) {
      list.innerHTML = `<div class="no-results">暂无${type === 'friend' ? '好友' : '群聊'}</div>`;
      return;
    }

    const colors = ['#e94560', '#0f3460', '#4ade80', '#f59e0b', '#8b5cf6', '#06b6d4', '#f472b6', '#34d399'];
    list.innerHTML = items
      .map((item) => {
        const id = item.id;
        const name = type === 'friend' ? item.username : item.name;
        const sub = type === 'friend' ? item.ip : `${item.member_count} 人`;
        const avatar = this.escapeHtml(String(name).charAt(0).toUpperCase());
        const active = this.currentChatType === type && Number(this.currentChat) === Number(id);
        const online = type === 'friend' && this.onlineUsers.has(Number(id));
        const roleBadge = type === 'group' && item.my_role === 'admin' ? '<span class="admin-badge">管理员</span>' : '';
        const muteBadge = type === 'group' && item.is_muted ? '<span class="mute-badge">免打扰</span>' : '';
        return `
          <div class="sidebar-item ${active ? 'active' : ''}" role="button" tabindex="0" data-type="${type}" data-id="${id}"
               onclick="UI.selectChat('${type}', ${id})">
            <div class="sidebar-item-avatar" style="background:${colors[Number(id) % colors.length]}">${avatar}</div>
            <div class="sidebar-item-info">
              <div class="sidebar-item-name">${this.escapeHtml(name)} ${roleBadge} ${muteBadge}</div>
              <div class="sidebar-item-sub">${this.escapeHtml(sub)}</div>
            </div>
            <div class="sidebar-item-status ${online ? 'online' : 'offline'}"></div>
          </div>`;
      })
      .join('');
  },

  selectChat(type, id) {
    this.currentChatType = type;
    this.currentChat = id;
    const input = this.el('message-input');
    if (input) input.value = '';
    document.querySelectorAll('.sidebar-item').forEach((el) => el.classList.remove('active'));
    const active = document.querySelector(`.sidebar-item[data-type="${type}"][data-id="${id}"]`);
    if (active) active.classList.add('active');
    APP.clearMentionCache();
    APP.hideMention();
    this.loadChatView(type, id);
  },

  async loadChatView(type, id) {
    const token = ++this._chatLoadToken;
    if (!currentUser) return;
    const uid = currentUser.id;
    const stillCurrent = () =>
      this._chatLoadToken === token && this.currentChatType === type && Number(this.currentChat) === Number(id);

    const container = this.el('messages');
    container.innerHTML = '<div class="no-chat-selected"><p>加载中...</p></div>';
    this.el('chat-input-area').classList.remove('hidden');
    this.el('typing-indicator').textContent = '';

    if (type === 'friend') {
      const item = document.querySelector(`.sidebar-item[data-type="friend"][data-id="${id}"]`);
      const name = item ? item.querySelector('.sidebar-item-name').textContent : '好友';
      this.el('chat-title').textContent = name;
      this.renderFriendChatHeader(id, this.onlineUsers.has(Number(id)), this.blockedUsers.has(Number(id)));
    } else {
      try {
        const data = await API.getGroupInfo(id, uid);
        if (!stillCurrent()) return;
        if (!data || !data.group || !Array.isArray(data.members)) {
          if (data && (data.code === 'FORBIDDEN' || data.code === 'NOT_FOUND')) {
            // 无权访问或群已删除：清除本地缓存，严禁继续展示旧群历史
            CACHE.setMessages(uid, 'group', id, []);
            container.innerHTML = '<div class="no-chat-selected"><p>无权访问该群聊或群已不存在</p></div>';
            this.el('chat-title').textContent = '群聊';
            this.el('chat-members').textContent = '';
            return;
          }
          throw new Error((data && data.error) || 'bad group');
        }
        this.el('chat-title').textContent = data.group.name;

        const MAX_SHOW = 10;
        const shown = data.members.slice(0, MAX_SHOW);
        let names = shown.map((m) => this.escapeHtml(m.username)).join(', ');
        if (data.members.length > MAX_SHOW) names += ` 等${data.members.length}人`;
        const isCreator = Number(data.group.creator_id) === Number(uid);
        const myRole = (data.members.find((m) => Number(m.id) === Number(uid)) || {}).role;

        const muteStatus = await API.getMuteStatus(uid, id);
        if (!stillCurrent()) return;
        const isMuted = !!(muteStatus && muteStatus.muted);
        const muteBtn = `<button class="mute-btn ${isMuted ? 'muted' : ''}" data-group-id="${id}"
          onclick="APP.toggleMute(${id})">${isMuted ? '取消免打扰' : '免打扰'}</button>`;

        let buttons = '';
        if (isCreator || myRole === 'admin') {
          buttons += `
            <button class="member-btn" onclick="APP.showAddGroupMember(${id})">添加</button>
            <button class="member-btn remove" onclick="APP.showRemoveGroupMember(${id})">移除</button>
            <button class="member-btn" onclick="APP.showAnnouncement(${id})">公告</button>${muteBtn}`;
        } else {
          buttons += `<button class="member-btn" onclick="APP.showAnnouncement(${id})">公告</button>${muteBtn}`;
        }
        if (isCreator) {
          buttons += `
            <button class="member-btn" onclick="APP.showTransferAdmin(${id})">转让</button>
            <button class="member-btn remove" onclick="APP.deleteGroup(${id})">删除群聊</button>`;
        } else {
          buttons += `<button class="member-btn remove" onclick="APP.leaveGroup(${id})">退出群聊</button>`;
        }
        this.el('chat-members').innerHTML = `成员 (${data.members.length}人): ${names} ${buttons}`;
      } catch {
        if (!stillCurrent()) return;
        this.el('chat-title').textContent = '群聊';
        this.el('chat-members').textContent = '';
      }
    }

    const cached = CACHE.getMessages(uid, type, id);
    if (cached.length > 0 && stillCurrent()) this.renderMessages(cached);

    try {
      const messages =
        type === 'friend'
          ? await API.getPrivateHistory(uid, id, 100, uid)
          : await API.getGroupHistory(id, 100, uid);
      if (!stillCurrent()) return;
      if (!Array.isArray(messages)) {
        if (type === 'group' && messages && (messages.code === 'FORBIDDEN' || messages.code === 'NOT_FOUND')) {
          CACHE.setMessages(uid, 'group', id, []);
          container.innerHTML = '<div class="no-chat-selected"><p>无权访问该群聊或群已移除</p></div>';
          this.el('chat-members').textContent = '';
          return;
        }
        throw new Error('bad history');
      }
      // 合并历史响应与加载期间通过 WS 写入缓存的新消息/撤回状态：
      // 同一消息 id 以服务端历史为准（避免过期本地缓存覆盖已撤回历史），
      // 缓存只补充历史响应中不存在的更新消息。
      const latest = CACHE.getMessages(uid, type, id);
      const latestById = new Map();
      for (const m of latest) {
        if (m && m.id !== undefined) latestById.set(Number(m.id), m);
      }
      const byId = new Map();
      for (const m of messages) {
        if (m && m.id !== undefined) byId.set(Number(m.id), m);
      }
      for (const m of latest) {
        if (m && m.id !== undefined && !byId.has(Number(m.id))) byId.set(Number(m.id), m);
      }
      for (const [id, m] of byId) {
        const cached = latestById.get(id);
        if (cached && cached.status === 'recalled') {
          byId.set(id, { ...m, status: 'recalled', content: '', file_id: null, file: null });
        }
      }
      const merged = Array.from(byId.values())
        .map((m) => (this.isRecalled(m)
          ? { ...m, status: 'recalled', content: '', file_id: null, file: null }
          : m))
        .sort((a, b) => Number(a.id) - Number(b.id))
        .slice(-100);
      CACHE.setMessages(uid, type, id, merged);
      this.renderMessages(merged);
    } catch {
      if (!stillCurrent()) return;
      if (cached.length === 0) container.innerHTML = '<div class="no-chat-selected"><p>暂无消息</p></div>';
    }

    if (stillCurrent()) setTimeout(() => (container.scrollTop = container.scrollHeight), 50);
  },

  // ---------- 消息渲染 ----------
  renderMessages(messages) {
    const container = this.el('messages');
    if (!Array.isArray(messages) || messages.length === 0) {
      container.innerHTML = '<div class="no-chat-selected"><p>暂无消息</p></div>';
      return;
    }
    container.innerHTML = messages.map((m) => this.renderMessage(m)).join('');
    setTimeout(() => (container.scrollTop = container.scrollHeight), 10);
  },

  renderMessage(msg) {
    const isOutgoing = Number(msg.sender_id) === Number(currentUser.id);
    const side = isOutgoing ? 'outgoing' : 'incoming';
    const time = msg.created_at ? this.formatTime(msg.created_at) : '';
    const recalled = this.isRecalled(msg);

    if (recalled) {
      return `
        <div class="message ${side} recalled" data-id="${msg.id}">
          <div class="message-sender">${isOutgoing ? '' : this.escapeHtml(msg.sender_name || '')}</div>
          <div class="message-bubble recalled-text">[消息已撤回]</div>
          <div class="message-time">${time}</div>
        </div>`;
    }

    const recallBtn =
      isOutgoing && this.canRecall(msg.created_at)
        ? `<button type="button" class="message-status" style="cursor:pointer;color:#e94560;background:none;border:none;font:inherit" onclick="APP.recallMessage(${msg.id})">撤回</button>`
        : '';

    if (msg.file_id) {
      return `
        <div class="message ${side}" data-id="${msg.id}">
          <div class="message-sender">${isOutgoing ? '' : this.escapeHtml(msg.sender_name || '')}</div>
          ${this.renderFileMessage(msg)}
          <div style="display:flex;gap:8px;align-items:center">
            <span class="message-time">${time}</span>${recallBtn}
          </div>
        </div>`;
    }

    const content = this.escapeHtml(msg.content)
      .replace(/\n/g, '<br>')
      .replace(/@([^\s@]+)/g, '<span class="mention-highlight">@$1</span>');

    return `
      <div class="message ${side}" data-id="${msg.id}">
        <div class="message-sender">${isOutgoing ? '' : this.escapeHtml(msg.sender_name || '')}</div>
        <div class="message-bubble">${content}</div>
        <div style="display:flex;gap:8px;align-items:center">
          <span class="message-time">${time}</span>${recallBtn}
        </div>
      </div>`;
  },

  renderFileMessage(msg) {
    const file = msg.file;
    if (!file) return '';
    const ext = String(file.original_name).split('.').pop().toLowerCase();
    const size =
      file.size > 1024 * 1024
        ? `${(file.size / 1024 / 1024).toFixed(1)} MB`
        : `${(file.size / 1024).toFixed(1)} KB`;
    const previewUrl = `/api/files/${file.id}/preview?userId=${currentUser.id}`;
    const downloadUrl = `/api/files/${file.id}/download?userId=${currentUser.id}`;
    const name = this.escapeHtml(file.original_name);

    let body = '';
    if (['jpg', 'jpeg', 'png', 'bmp'].includes(ext)) {
      body = `<img src="${previewUrl}" class="file-preview-image" onclick="window.open('${downloadUrl}')" />`;
    } else if (ext === 'mp4') {
      body = `<video src="${previewUrl}" class="file-preview-video" controls preload="metadata"></video>`;
    } else if (['mp3', 'wav'].includes(ext)) {
      body = `<audio src="${previewUrl}" class="file-preview-audio" controls preload="metadata"></audio>`;
    } else if (['md', 'txt'].includes(ext)) {
      if (file.size > 200 * 1024) {
        body = `<div class="file-preview-text-loading" style="color:#888">文件较大 (${size})，请点击 ⬇ 下载查看</div>`;
      } else if (Object.prototype.hasOwnProperty.call(this._cachedText, file.id)) {
        body = `<div class="file-preview-text">${this.renderMarkdown(this._cachedText[file.id])}</div>`;
      } else {
        body = `<div class="file-preview-text-loading" data-file-id="${file.id}">加载中...</div>`;
        this._loadTextPreview(file.id, previewUrl);
      }
    }

    return `
      <div class="message-bubble file-message">
        <div class="file-header">
          <span class="file-icon">${this._fileIcon(ext)}</span>
          <div class="file-info">
            <div class="file-name">${name}</div>
            <div class="file-size">${size}</div>
          </div>
          <a href="${downloadUrl}" class="file-download-btn" download="${name}" title="下载">⬇</a>
        </div>
        ${body ? `<div class="file-body">${body}</div>` : ''}
      </div>`;
  },

  _fileIcon(ext) {
    const icons = {
      md: '📝', txt: '📄', jpg: '🖼', jpeg: '🖼', png: '🖼', bmp: '🖼',
      mp3: '🎵', wav: '🎵', mp4: '🎬',
    };
    return icons[ext] || '📎';
  },

  async _loadTextPreview(fileId, url) {
    if (this._loadingText.has(fileId)) return;
    this._loadingText.add(fileId);
    const pickAll = () => document.querySelectorAll(`.file-preview-text-loading[data-file-id="${fileId}"]`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const keys = Object.keys(this._cachedText);
      while (keys.length >= 50) delete this._cachedText[keys.shift()];
      this._cachedText[fileId] = text;
      const html = `<div class="file-preview-text">${this.renderMarkdown(text)}</div>`;
      // 同一条文件消息可能被引用/发送多次，替换所有占位符
      pickAll().forEach((el) => {
        el.outerHTML = html;
      });
    } catch {
      pickAll().forEach((el) => {
        el.textContent = '加载失败';
      });
    } finally {
      clearTimeout(timer);
      this._loadingText.delete(fileId);
    }
  },

  renderMarkdown(text) {
    let html = this.escapeHtml(text);
    html = html.replace(/^### (.+)$/gm, '<h4>$1</h4>');
    html = html.replace(/^## (.+)$/gm, '<h3>$1</h3>');
    html = html.replace(/^# (.+)$/gm, '<h2>$1</h2>');
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');
    html = html.replace(/`(.+?)`/g, '<code>$1</code>');
    html = html.replace(/```([\s\S]*?)```/g, '<pre><code>$1</code></pre>');
    html = html.replace(/^- (.+)$/gm, '<li>$1</li>');
    html = html.replace(/(<li>.*<\/li>\n?)+/g, '<ul>$&</ul>');
    const linkTokens = [];
    html = html.replace(/\[(.+?)\]\((.+?)\)/g, (m, label, url) => {
      const raw = url
        .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      let href = null;
      try {
        const parsed = new URL(raw);
        if (['http:', 'https:', 'mailto:', 'ftp:'].includes(parsed.protocol)) href = parsed.href;
      } catch {}
      if (!href) return `${label}(${url})`;
      const token = `\uE000LINK${linkTokens.length}\uE001`;
      linkTokens.push(`<a href="${this.escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
      return token;
    });
    html = html.replace(/\$\$(.+?)\$\$/g, '<div class="latex-block">$$$1$$</div>');
    html = html.replace(/\$(.+?)\$/g, '<span class="latex-inline">$$$1$$</span>');
    html = html.replace(/\uE000LINK(\d+)\uE001/g, (m, i) => linkTokens[Number(i)] || '');
    return html.replace(/\n/g, '<br>');
  },

  appendMessage(msg) {
    const container = this.el('messages');
    const empty = container.querySelector('.no-chat-selected');
    if (empty) container.innerHTML = '';
    container.insertAdjacentHTML('beforeend', this.renderMessage(msg));
    container.scrollTop = container.scrollHeight;
  },

  updateMessageRecall(messageId) {
    const el = document.querySelector(`.message[data-id="${messageId}"]`);
    if (!el) return;
    const bubble = el.querySelector('.message-bubble');
    if (bubble) {
      bubble.textContent = '[消息已撤回]';
      bubble.className = 'message-bubble recalled-text';
    }
    const status = el.querySelector('.message-status');
    if (status) status.remove();
    el.classList.add('recalled');
  },

  // ---------- 头部/状态 ----------
  renderFriendChatHeader(friendId, isOnline, isBlocked) {
    this.el('chat-members').innerHTML = `${isOnline ? '🟢 在线' : '🔴 离线'}
      <button class="block-btn ${isBlocked ? 'blocked' : ''}" onclick="APP.toggleBlock(${friendId})">${isBlocked ? '已拉黑' : '拉黑'}</button>
      <button class="block-btn unfriend-btn" onclick="APP.deleteFriend(${friendId})">删除好友</button>`;
  },

  updateOnlineStatus(userId, isOnline) {
    if (isOnline) this.onlineUsers.add(Number(userId));
    else this.onlineUsers.delete(Number(userId));
    const el = document.querySelector(`.sidebar-item[data-type="friend"][data-id="${userId}"]`);
    if (!el) return;
    const dot = el.querySelector('.sidebar-item-status');
    if (dot) dot.className = `sidebar-item-status ${isOnline ? 'online' : 'offline'}`;
    if (this.currentChatType === 'friend' && Number(this.currentChat) === Number(userId)) {
      this.renderFriendChatHeader(userId, isOnline, this.blockedUsers.has(Number(userId)));
    }
  },

  updateBlockButton(friendId, isBlocked) {
    if (this.currentChatType === 'friend' && Number(this.currentChat) === Number(friendId)) {
      this.renderFriendChatHeader(friendId, this.onlineUsers.has(Number(friendId)), isBlocked);
    }
  },

  showFriendRequestBadge(count) {
    const badge = this.el('friend-requests-badge');
    if (count > 0) {
      badge.classList.remove('hidden');
      badge.innerHTML = `📩 ${count} 个请求待处理（好友/互联） <span style="font-size:11px">(点击查看)</span>`;
    } else {
      badge.classList.add('hidden');
    }
  },

  // ---------- 弹窗 ----------
  showSearchResults(results) {
    const body = this.el('search-results-body');
    if (!Array.isArray(results) || results.length === 0) {
      body.innerHTML = '<div class="no-results">未找到匹配的用户</div>';
    } else {
      body.innerHTML = results
        .map(
          (u) => `
          <div class="search-result-item">
            <div class="search-result-info">
              <div class="search-result-name">${this.escapeHtml(u.username)}</div>
              <div class="search-result-ip">IP: ${this.escapeHtml(u.ip)}</div>
            </div>
            <button class="search-result-action" onclick="APP.addFriend(${u.id})"
              ${Number(u.id) === Number(currentUser.id) ? 'disabled' : ''}>
              ${Number(u.id) === Number(currentUser.id) ? '自己' : '添加好友'}
            </button>
          </div>`
        )
        .join('');
    }
    this.show('search-results-modal');
  },

  showFriendRequests(requests) {
    const body = this.el('friend-requests-body');
    const token = (this._friendRequestsToken = (this._friendRequestsToken || 0) + 1);
    if (!Array.isArray(requests) || requests.length === 0) {
      body.innerHTML = '<div class="no-results">暂无好友请求</div>';
    } else {
      body.innerHTML = requests
        .map(
          (r) => `
          <div class="friend-request-item" data-request-id="${r.request_id}">
            <div class="friend-request-info">
              <div class="search-result-name">${this.escapeHtml(r.username)}</div>
              <div class="search-result-ip">IP: ${this.escapeHtml(r.ip)}</div>
            </div>
            <button class="friend-request-action accept" onclick="APP.acceptFriend(${r.id})">接受</button>
            <button class="friend-request-action" style="background:#555" onclick="APP.rejectFriend(${r.id})">拒绝</button>
          </div>`
        )
        .join('');
    }
    this.loadAiPeerRequests(body, token);
    this.show('friend-requests-modal');
  },

  async loadAiPeerRequests(body, token) {
    const uid = currentUser ? currentUser.id : null;
    let peers = [];
    try {
      const res = await API.getAiPeers(uid);
      peers = (res && res.peers) || [];
    } catch {}
    if (token !== undefined && token !== this._friendRequestsToken) return;
    if (!currentUser || Number(currentUser.id) !== Number(uid)) return;
    if (!Array.isArray(peers)) return;
    const pending = peers.filter((p) => p.status === 'pending');
    const accepted = peers.filter((p) => p.status === 'accepted');
    if (pending.length === 0 && accepted.length === 0) return;

    const wrap = document.createElement('div');
    wrap.style.cssText = 'border-top:1px solid rgba(255,255,255,0.1);margin-top:12px;padding-top:12px';
    const rows = [];
    if (pending.length > 0) {
      rows.push('<div style="font-weight:bold;margin-bottom:8px">📡 OpenClaw 互联请求</div>');
      rows.push(
        pending
          .map(
            (p) => `
          <div class="friend-request-item">
            <div class="friend-request-info">
              <div class="search-result-name">机器 ${this.escapeHtml(p.ip)} 请求互联 OpenClaw</div>
              <div class="search-result-ip">同意后本服务器将使用该机器的 OpenClaw</div>
            </div>
            <button class="friend-request-action accept" data-peer-accept="${this.escapeHtml(p.ip)}">同意</button>
            <button class="friend-request-action" data-peer-reject="${this.escapeHtml(p.ip)}" style="background:#555">拒绝</button>
          </div>`
          )
          .join('')
      );
    }
    if (accepted.length > 0) {
      rows.push('<div style="font-weight:bold;margin:10px 0 8px">✅ 已互联 OpenClaw</div>');
      rows.push(
        accepted
          .map(
            (p) => `
          <div class="friend-request-item">
            <div class="friend-request-info">
              <div class="search-result-name">机器 ${this.escapeHtml(p.ip)}</div>
              <div class="search-result-ip">本服务器可使用该机器的 OpenClaw</div>
            </div>
            <button class="friend-request-action" data-peer-disconnect="${this.escapeHtml(p.ip)}" style="background:#555">断开</button>
          </div>`
          )
          .join('')
      );
    }
    wrap.innerHTML = rows.join('');
    body.querySelectorAll('.ai-peer-requests').forEach((el) => el.remove());
    wrap.className = 'ai-peer-requests';
    body.appendChild(wrap);
    wrap.querySelectorAll('[data-peer-accept]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const clickUid = currentUser ? currentUser.id : null;
        const clickSeq = typeof APP !== 'undefined' ? APP._sessionSeq : null;
        const res = await API.acceptAiPeer(btn.dataset.peerAccept, clickUid);
        if (!currentUser || Number(currentUser.id) !== Number(clickUid)) return;
        if (clickSeq !== null && APP._sessionSeq !== clickSeq) return;
        alert(res.error ? res.error : res.message || '已同意互联');
        this.hide('friend-requests-modal');
      });
    });
    wrap.querySelectorAll('[data-peer-reject]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const clickUid = currentUser ? currentUser.id : null;
        const clickSeq = typeof APP !== 'undefined' ? APP._sessionSeq : null;
        const res = await API.rejectAiPeer(btn.dataset.peerReject, clickUid);
        if (!currentUser || Number(currentUser.id) !== Number(clickUid)) return;
        if (clickSeq !== null && APP._sessionSeq !== clickSeq) return;
        alert(res.error ? res.error : res.message || '已拒绝互联');
        this.hide('friend-requests-modal');
      });
    });
    wrap.querySelectorAll('[data-peer-disconnect]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const clickUid = currentUser ? currentUser.id : null;
        const clickSeq = typeof APP !== 'undefined' ? APP._sessionSeq : null;
        const res = await API.disconnectAiPeer(btn.dataset.peerDisconnect, clickUid);
        if (!currentUser || Number(currentUser.id) !== Number(clickUid)) return;
        if (clickSeq !== null && APP._sessionSeq !== clickSeq) return;
        alert(res.error ? res.error : res.message || '已断开互联');
        this.hide('friend-requests-modal');
      });
    });
  },

  showCreateGroupModal(friends) {
    const list = this.el('group-member-list');
    if (!Array.isArray(friends) || friends.length === 0) {
      list.innerHTML = '<div class="no-results">暂无好友可选，请先添加好友</div>';
      this.show('create-group-modal');
      return;
    }
    list.innerHTML = friends
      .map(
        (f) => `
        <div class="member-checkbox-item">
          <input type="checkbox" id="gm-${f.id}" value="${f.id}">
          <label for="gm-${f.id}">${this.escapeHtml(f.username)} (${this.escapeHtml(f.ip)})</label>
        </div>`
      )
      .join('');
    this.show('create-group-modal');
  },
};
