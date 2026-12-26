// 事件绑定与 WebSocket 事件（挂载到 APP）
window.APP_EVENTS = {
  // ---------- 事件绑定 ----------
  setupEventListeners() {
    const el = UI.el.bind(UI);
    const isComposing = (e) => !!(e && (e.isComposing || e.keyCode === 229));

    el('login-btn').addEventListener('click', () => this.login());
    el('login-username').addEventListener('keydown', (e) => {
      if (isComposing(e)) return;
      if (e.key === 'Enter') this.login();
    });
    el('login-id-btn').addEventListener('click', () => this.loginWithId());
    el('login-id').addEventListener('keydown', (e) => {
      if (isComposing(e)) return;
      if (e.key === 'Enter') this.loginWithId();
    });
    el('login-search-btn').addEventListener('click', () => this.searchLogin());
    el('login-search-name').addEventListener('keydown', (e) => {
      if (isComposing(e)) return;
      if (e.key === 'Enter') this.searchLogin();
    });

    el('my-username').addEventListener('click', () => {
      if (!currentUser) return;
      el('rename-input').value = currentUser.username;
      UI.show('rename-modal');
      setTimeout(() => el('rename-input').focus(), 100);
    });
    el('my-avatar').addEventListener('click', () => {
      if (currentUser) this.showProfile();
    });
    for (const id of ['my-username', 'my-avatar', 'friend-requests-badge']) {
      const node = el(id);
      if (!node) continue;
      node.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        node.click();
      });
    }
    el('confirm-rename').addEventListener('click', () => this.renameUser());
    el('rename-input').addEventListener('keydown', (e) => {
      if (isComposing(e)) return;
      if (e.key === 'Enter') this.renameUser();
    });
    el('logout-btn').addEventListener('click', () => this.logout());

    el('file-btn').addEventListener('click', () => el('file-input').click());
    el('file-input').addEventListener('change', (e) => this.handleFileSelect(e));
    el('send-btn').addEventListener('click', () => this.sendMessage());

    el('message-input').addEventListener('keydown', (e) => {
      // 中文/日文输入法组词期间的回车用于选词，不能触发发送或候选确认
      if (isComposing(e)) return;
      if (this._mentionState && e.key === 'Enter') return (e.preventDefault(), this.selectMention());
      if (this._mentionState && e.key === 'ArrowDown') return (e.preventDefault(), this.moveMention(1));
      if (this._mentionState && e.key === 'ArrowUp') return (e.preventDefault(), this.moveMention(-1));
      if (this._mentionState && (e.key === 'Escape' || e.key === 'Backspace')) {
        this.hideMention();
        if (e.key === 'Escape') e.preventDefault();
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.sendMessage();
      }
    });
    el('message-input').addEventListener('input', () => this.handleMentionInput());

    el('search-btn').addEventListener('click', () => this.searchUsers());
    el('search-input').addEventListener('keydown', (e) => {
      if (isComposing(e)) return;
      if (e.key === 'Enter') this.searchUsers();
    });

    el('add-friend-btn').addEventListener('click', () => {
      el('add-friend-input').value = '';
      el('add-friend-id-input').value = '';
      el('add-friend-results').innerHTML = '';
      UI.show('add-friend-modal');
    });
    el('add-friend-id-btn').addEventListener('click', () => this.addFriendById());
    el('add-friend-id-input').addEventListener('keydown', (e) => {
      if (isComposing(e)) return;
      if (e.key === 'Enter') this.addFriendById();
    });
    el('add-friend-search-btn').addEventListener('click', async () => {
      if (!currentUser) return;
      const uid = currentUser.id;
      const seq = this._sessionSeq;
      const q = el('add-friend-input').value.trim();
      if (!q) return;
      const results = await API.searchUsers(q, uid);
      if (!this._isSameSession(uid, seq)) return;
      if (!results || results.error) return alert((results && results.error) || '搜索失败');
      if (!Array.isArray(results)) return;
      const filtered = results.filter((u) => Number(u.id) !== Number(uid));
      const byIp = {};
      for (const u of filtered) (byIp[u.ip] = byIp[u.ip] || []).push(u);
      const ips = Object.keys(byIp);
      if (ips.length === 0) {
        el('add-friend-results').innerHTML = '<div class="no-results">未找到匹配用户</div>';
        return;
      }
      let html = '';
      for (const ip of ips) {
        const accounts = byIp[ip];
        if (accounts.length === 1) {
          const u = accounts[0];
          html += `<div class="search-result-item">
            <div class="search-result-info"><div class="search-result-name">${UI.escapeHtml(u.username)}</div>
              <div class="search-result-ip">IP: ${UI.escapeHtml(u.ip)}</div></div>
            <button class="search-result-action" onclick="APP.addFriend(${u.id})">添加好友</button></div>`;
        } else {
          html += `<div class="search-result-ip-group"><div class="search-result-ip-header">IP: ${UI.escapeHtml(ip)} (${accounts.length}个账号)</div>`;
          for (const u of accounts) {
            html += `<div class="search-result-item search-result-sub-item">
              <div class="search-result-info"><div class="search-result-name">${UI.escapeHtml(u.username)}</div></div>
              <button class="search-result-action" onclick="APP.addFriend(${u.id})">添加好友</button></div>`;
          }
          html += '</div>';
        }
      }
      el('add-friend-results').innerHTML = html;
    });

    el('online-hosts-btn').addEventListener('click', () => this.showOnlineHosts());
    el('ai-setup-btn').addEventListener('click', () => this.aiSetup());
    el('create-group-btn').addEventListener('click', async () => {
      if (!currentUser) return;
      const uid = currentUser.id;
      const seq = this._sessionSeq;
      const friends = await API.getFriends(uid);
      if (!this._isSameSession(uid, seq)) return;
      if (!friends || friends.error) return alert((friends && friends.error) || '获取好友失败');
      UI.showCreateGroupModal(friends);
    });
    el('confirm-create-group').addEventListener('click', () => this.createGroup());
    el('clear-cache-btn').addEventListener('click', () => this.clearLocalCache());
    el('friend-requests-badge').addEventListener('click', async () => {
      if (!currentUser) return;
      const uid = currentUser.id;
      const seq = this._sessionSeq;
      const requests = await API.getPendingRequests(uid);
      if (!this._isSameSession(uid, seq)) return;
      if (!requests || requests.error) return alert((requests && requests.error) || '获取请求失败');
      UI.showFriendRequests(requests);
    });

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => this.switchTab(btn.dataset.tab));
    });
    document.querySelectorAll('.modal-close').forEach((btn) => {
      btn.addEventListener('click', () => UI.hide(btn.dataset.close));
    });
    document.querySelectorAll('.modal-overlay').forEach((overlay) => {
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) overlay.classList.add('hidden');
      });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-overlay').forEach((overlay) => overlay.classList.add('hidden'));
        return;
      }
      if (e.key !== 'Tab') return;
      const openModals = Array.from(document.querySelectorAll('.modal-overlay')).filter(
        (overlay) => !overlay.classList.contains('hidden')
      );
      const modal = openModals[openModals.length - 1];
      if (!modal) return;
      const focusables = Array.from(
        modal.querySelectorAll('button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),a[href]')
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
    el('sidebar-list').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const item = e.target && e.target.closest ? e.target.closest('.sidebar-item') : null;
      if (!item) return;
      e.preventDefault();
      UI.selectChat(item.dataset.type, Number(item.dataset.id));
    });
  },

  // ---------- WS 事件 ----------
  setupWebSocketHandlers() {
    WS.on('authenticated', () => {});

    WS.on('new_private_msg', (data) => {
      if (!currentUser) return;
      const msg = data.message;
      const convId = Number(msg.sender_id) === Number(currentUser.id) ? Number(msg.receiver_id) : Number(msg.sender_id);
      CACHE.addMessage(currentUser.id, 'friend', convId, msg);
      if (UI.currentChatType === 'friend' && Number(UI.currentChat) === convId) UI.appendMessage(msg);
    });

    WS.on('new_group_msg', (data) => {
      if (!currentUser) return;
      const msg = data.message;
      CACHE.addMessage(currentUser.id, 'group', msg.group_id, msg);
      if (UI.currentChatType === 'group' && Number(UI.currentChat) === Number(msg.group_id)) UI.appendMessage(msg);
    });

    WS.on('new_file_msg', (data) => {
      if (!currentUser) return;
      const msg = data.message;
      const type = msg.type === 'group' ? 'group' : 'friend';
      const convId = type === 'group' ? msg.group_id : (
        Number(msg.sender_id) === Number(currentUser.id) ? Number(msg.receiver_id) : Number(msg.sender_id)
      );
      CACHE.addMessage(currentUser.id, type, convId, msg);
      if (UI.currentChatType === type && Number(UI.currentChat) === Number(convId)) UI.appendMessage(msg);
    });

    WS.on('msg_recalled', (data) => {
      if (!currentUser) return;
      const msg = data.message;
      const type = msg.type === 'group' ? 'group' : 'friend';
      const convId = type === 'group' ? msg.group_id : (
        Number(msg.sender_id) === Number(currentUser.id) ? Number(msg.receiver_id) : Number(msg.sender_id)
      );
      // 记录撤回 id：即使历史请求仍在途，后续渲染/合并历史时也会按已撤回处理。
      UI.rememberRecall(msg.id);
      // 撤回后同步清空本地缓存中的正文/附件，避免已撤回内容继续留在 localStorage。
      CACHE.updateMessage(currentUser.id, type, convId, msg.id, {
        status: 'recalled',
        content: '',
        file_id: null,
        file: null,
      });
      if (UI.currentChatType === type && Number(UI.currentChat) === Number(convId)) UI.updateMessageRecall(msg.id);
    });

    WS.on('friend_online', (data) => UI.updateOnlineStatus(data.userId, true));
    WS.on('friend_offline', (data) => UI.updateOnlineStatus(data.userId, false));
    WS.on('online_users', (data) => {
      if (!currentUser) return;
      UI.onlineUsers = new Set((data.userIds || []).map(Number));
      if (UI.currentTab === 'friends') this.refreshFriendList();
      if (UI.currentChatType === 'friend' && UI.currentChat) {
        UI.renderFriendChatHeader(
          UI.currentChat,
          UI.onlineUsers.has(Number(UI.currentChat)),
          UI.blockedUsers.has(Number(UI.currentChat))
        );
      }
    });

    WS.on('friend_request', () => this.refreshFriendRequestsBadge());
    WS.on('request_handled', () => this.refreshFriendRequestsBadge());
    WS.on('new_friend', () => {
      if (UI.currentTab === 'friends') this.refreshFriendList();
    });

    WS.on('friend_removed', (data) => {
      if (!currentUser) return;
      const by = (data && data.by) || {};
      this.showToast(`⚠ ${by.username || '#' + by.id || '对方'} 已解除好友关系`);
      if (UI.currentChatType === 'friend' && Number(UI.currentChat) === Number(by.id)) this.resetChatView();
      if (UI.currentTab === 'friends') this.refreshFriendList();
    });

    WS.on('group_added', (data) => {
      if (!currentUser) return;
      const group = (data && data.group) || {};
      this.clearMentionCache();
      this.showToast(`你已被加入群聊：${group.name || '#' + group.id}`);
      if (UI.currentTab === 'groups') this.refreshGroupList();
    });

    WS.on('group_updated', (data) => {
      if (!currentUser) return;
      const group = (data && data.group) || {};
      this.clearMentionCache();
      if (UI.currentTab === 'groups') this.refreshGroupList();
      if (UI.currentChatType === 'group' && Number(UI.currentChat) === Number(group.id)) {
        UI.loadChatView('group', group.id);
      }
      this.showToast(`群聊「${group.name || '#' + group.id}」信息已更新`);
    });

    WS.on('group_removed', (data) => {
      if (!currentUser) return;
      const groupId = data && data.groupId;
      this.clearMentionCache();
      if (groupId !== undefined) CACHE.setMessages(currentUser.id, 'group', Number(groupId), []);
      this.showToast(`你已被移出群聊 #${groupId}`);
      if (UI.currentChatType === 'group' && Number(UI.currentChat) === Number(groupId)) this.resetChatView();
      if (UI.currentTab === 'groups') this.refreshGroupList();
    });

    WS.on('group_deleted', (data) => {
      if (!currentUser) return;
      const groupId = data && data.groupId;
      this.clearMentionCache();
      if (groupId !== undefined) CACHE.setMessages(currentUser.id, 'group', Number(groupId), []);
      this.showToast(`群聊「${(data && data.groupName) || '#' + groupId}」已解散`);
      if (UI.currentChatType === 'group' && Number(UI.currentChat) === Number(groupId)) this.resetChatView();
      if (UI.currentTab === 'groups') this.refreshGroupList();
    });

    WS.on('mention', (data) => {
      if (UI.currentChatType !== 'group' || Number(UI.currentChat) !== Number(data.groupId)) return;
      const members = UI.el('chat-members');
      const notice = document.createElement('div');
      notice.className = 'mention-notice';
      notice.textContent = `${(data.from && data.from.username) || ''} @了你`;
      notice.onclick = () => {
        UI.el('message-input').focus();
        notice.remove();
      };
      members.parentNode.insertBefore(notice, members.nextSibling);
      setTimeout(() => notice.remove(), 6000);
    });

    WS.on('openclaw_request', (data) => {
      const ip = (data && data.fromIp) || '';
      this.showToast(`📡 ${ip} 请求互联 OpenClaw，请到「好友请求」中处理`);
      this.refreshFriendRequestsBadge();
      if (document.getElementById('ai-peer-list')) this.renderAiPeers();
    });

    WS.on('openclaw_request_handled', () => {
      this.refreshFriendRequestsBadge();
      if (document.getElementById('ai-peer-list')) this.renderAiPeers();
    });

    WS.on('error', (data) => {
      const message = (data && data.message) || '操作失败，请重试';
      this.showToast(`⚠ ${message}`);
    });

    WS.on('send_error', () => this.showToast('消息发送失败，请检查连接'));

    WS.on('ws_connected', () => {
      const el = document.getElementById('connection-status');
      if (el) el.remove();
      if (UI.currentChatType && UI.currentChat) UI.loadChatView(UI.currentChatType, UI.currentChat);
    });

    WS.on('ws_disconnected', () => {
      if (!currentUser) return;
      let el = document.getElementById('connection-status');
      if (!el) {
        el = document.createElement('div');
        el.id = 'connection-status';
        el.style.cssText = 'position:fixed;top:0;right:0;padding:4px 12px;font-size:12px;z-index:999;background:#e94560;color:#fff;border-radius:0 0 0 4px';
        document.body.appendChild(el);
      }
      el.textContent = '连接断开，正在重连...';
      el.style.color = '#fff';
      el.style.background = '#e94560';
    });

    WS.on('kicked', () => {
      if (currentUser) CACHE.clearUserCaches(currentUser.id);
      CACHE.clearUser();
      currentUser = null;
      WS.disconnect();
      this._sessionSeq++;
      this._loginAttemptToken++;
      clearTimeout(this._enterAppTimer);
      this._resetSessionUI();
      this._resetLoginUI();
      UI.hide('app');
      UI.show('login-page');
      this.showToast('⚠ 该账号已在其他设备登录，本页面已断开，4 秒后返回登录页');
      setTimeout(() => location.reload(), 4000);
    });
  },
};
