// 应用控制层：状态、事件绑定、业务流程、WS 事件处理
let currentUser = null;

function parseClientId(value) {
  const s = String(value ?? '').trim();
  if (!/^\d{1,15}$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

window.APP = {
  _enterAppTimer: null,
  _mentionMembers: null,
  _mentionMembersAt: 0,
  _mentionState: null,
  _sessionSeq: 0,
  _loginAttemptToken: 0,

  _isSameSession(uid, seq) {
    return !!(currentUser && Number(currentUser.id) === Number(uid) && this._sessionSeq === seq);
  },

  _hideAllModals() {
    document.querySelectorAll('.modal-overlay').forEach((overlay) => overlay.classList.add('hidden'));
  },

  _resetSensitiveUI() {
    this._hideAllModals();
    this._aiSetupToken = (this._aiSetupToken || 0) + 1;
    UI._friendRequestsToken = (UI._friendRequestsToken || 0) + 1;
    this._aiPeersToken = (this._aiPeersToken || 0) + 1;
    this._workspaceToken = (this._workspaceToken || 0) + 1;
    this._workspaceFileToken = (this._workspaceFileToken || 0) + 1;
    for (const id of [
      'friend-requests-body',
      'search-results-body',
      'online-hosts-body',
      'add-friend-results',
      'ai-modal-body',
      'workspace-file-list',
      'workspace-file-content',
      'profile-content',
      'announcement-display',
      'add-group-member-body',
      'remove-group-member-body',
      'transfer-admin-body',
    ]) {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '';
    }
  },

  _resetSessionUI() {
    UI.currentChat = null;
    UI.currentChatType = null;
    UI.currentTab = 'friends';
    UI.onlineUsers = new Set();
    UI.blockedUsers = new Set();
    UI._chatLoadToken++;
    UI._cachedText = {};
    UI._loadingText = new Set();
    UI.recalledIds = new Map();
    this._mentionMembers = null;
    this._mentionMembersAt = 0;
    this._mentionState = null;
    this._resetSensitiveUI();
    const statusEl = document.getElementById('connection-status');
    if (statusEl) statusEl.remove();
    for (const id of [
      'message-input',
      'file-input',
      'search-input',
      'add-friend-input',
      'add-friend-id-input',
      'group-name-input',
      'rename-input',
      'announcement-input',
    ]) {
      const el = UI.el(id);
      if (el) el.value = '';
    }
    UI.el('message-input').disabled = false;
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === 'friends');
    });
    UI.el('messages').innerHTML = '';
    UI.el('sidebar-list').innerHTML = '';
    UI.el('chat-title').textContent = '选择一个好友或群聊开始聊天';
    UI.el('chat-members').textContent = '';
  },

  _resetLoginUI() {
    UI.el('login-username').value = '';
    UI.el('login-id').value = '';
    UI.el('login-info').textContent = '';
    UI.el('new-user-id').style.display = 'none';
    UI.el('new-user-id').textContent = '';
    UI.el('login-search-results').innerHTML = '';
    UI.el('login-search-name').value = '';
  },

  async init() {
    this.setupEventListeners();
    this.setupWebSocketHandlers();
    WS.connect();
    CACHE.checkVersion();
    const restoreToken = ++this._loginAttemptToken;
    // 刷新页面后恢复登录态：先向服务端确认该账号仍属于当前 IP。
    const saved = CACHE.loadUser();
    if (saved && saved.id) {
      const restored = await API.login(saved.id);
      if (restoreToken !== this._loginAttemptToken || currentUser) return;
      if (restored && !restored.error && restored.user) {
        await this.enterApp(restored.user);
        return;
      }
      if (restored && ['UNAUTHORIZED', 'FORBIDDEN', 'VALIDATION', 'NOT_FOUND'].includes(restored.code)) {
        CACHE.clearUser();
      }
    }
    this.loadExistingAccounts();
  },

  // ---------- 登录 ----------
  async loadExistingAccounts() {
    try {
      const users = await API.getUsersByIp();
      const container = UI.el('existing-accounts');
      if (!Array.isArray(users) || users.length === 0) return;
      container.innerHTML =
        '<div class="existing-accounts-label">本机已有账号（点击登录）：</div>' +
        users
          .map((u) => {
            const idLabel = u.is_ai ? u.display_id || `openclaw-${u.ip}-?` : `${u.ip}-${u.ip_index || '?'}`;
            return `<button class="existing-account-btn" data-user-id="${u.id}">
              <strong>#${u.id}</strong> ${UI.escapeHtml(u.username)}
              <span style="color:#888;font-size:12px">(${UI.escapeHtml(idLabel)})</span></button>`;
          })
          .join('');
      container.querySelectorAll('.existing-account-btn').forEach((btn) => {
        btn.addEventListener('click', () => this.loginWithExisting(Number(btn.dataset.userId)));
      });
    } catch {}
  },

  async loginWithExisting(id) {
    const token = ++this._loginAttemptToken;
    clearTimeout(this._enterAppTimer);
    UI.el('login-info').textContent = '';
    const result = await API.login(id);
    if (token !== this._loginAttemptToken || currentUser) return;
    if (result && !result.error && result.user) await this.enterApp(result.user);
    else UI.el('login-info').textContent = (result && result.error) || '登录失败';
  },

  async login() {
    const input = UI.el('login-username');
    const username = input.value.trim();
    if (!username) {
      UI.el('login-info').textContent = '请输入昵称';
      return;
    }
    const token = ++this._loginAttemptToken;
    clearTimeout(this._enterAppTimer);
    UI.el('login-info').textContent = '';
    const result = await API.register(username);
    if (token !== this._loginAttemptToken || currentUser) return;
    if (!result || result.error || !result.user) {
      UI.el('login-info').textContent = (result && result.error) || '注册失败';
      return;
    }
    const info = UI.el('new-user-id');
    info.style.display = 'block';
    info.innerHTML = `注册成功！你的账号显示为 <strong>${UI.escapeHtml(result.user.ip)}-${result.user.ip_index || '?'}</strong>，登录ID为 <strong>#${result.user.id}</strong>，请牢记登录ID`;
    info.scrollIntoView({ behavior: 'smooth' });
    clearTimeout(this._enterAppTimer);
    this._enterAppTimer = setTimeout(() => {
      if (token !== this._loginAttemptToken || currentUser) return;
      this.enterApp(result.user);
    }, 3000);
  },

  async loginWithId() {
    UI.el('login-info').textContent = '';
    const input = UI.el('login-id');
    const id = parseClientId(input.value);
    if (!id) {
      UI.el('login-info').textContent = '请输入正确的数字ID';
      return;
    }
    const token = ++this._loginAttemptToken;
    clearTimeout(this._enterAppTimer);
    UI.el('login-info').textContent = '';
    const result = await API.login(id);
    if (token !== this._loginAttemptToken || currentUser) return;
    if (!result || result.error || !result.user) {
      UI.el('login-info').textContent = (result && result.error) || '登录失败';
      return;
    }
    input.value = '';
    await this.enterApp(result.user);
  },

  async searchLogin() {
    const q = UI.el('login-search-name').value.trim();
    if (!q) {
      UI.el('login-info').textContent = '请输入昵称';
      return;
    }
    const results = await API.searchUsers(q);
    const container = UI.el('login-search-results');
    if (!Array.isArray(results) || results.length === 0) {
      container.innerHTML = '<div class="no-results" style="padding:8px 0">未找到匹配的账号</div>';
      return;
    }
    container.innerHTML = results
      .map(
        (u) => `
        <div class="search-result-item" style="cursor:pointer" data-user-id="${u.id}">
          <div class="search-result-info">
            <div class="search-result-name">${UI.escapeHtml(u.username)} <span style="color:#888;font-size:12px">#${u.id}</span></div>
            <div class="search-result-ip">IP: ${UI.escapeHtml(u.ip)}</div>
          </div>
          <button class="search-result-action">登录</button>
        </div>`
      )
      .join('');
    container.querySelectorAll('.search-result-item').forEach((el) => {
      el.addEventListener('click', () => this.loginWithExisting(Number(el.dataset.userId)));
    });
  },

  async enterApp(user) {
    clearTimeout(this._enterAppTimer);
    this._loginAttemptToken++;
    this._sessionSeq++;
    this._resetSessionUI();
    currentUser = user;
    CACHE.saveUser(user);

    UI.el('my-username').textContent = user.username;
    UI.el('my-ip').textContent = user.is_ai
      ? `AI: ${user.display_id || `openclaw-${user.ip}`}`
      : `IP: ${user.ip}${user.ip_index ? '-' + user.ip_index : ''}`;
    UI.el('my-avatar').textContent = user.username.charAt(0).toUpperCase();
    UI.hide('login-page');
    UI.show('app');

    WS.connect();
    WS.auth(currentUser.id);

    await this.refreshBlockedUsers();
    await this.refreshFriendList();
    await this.refreshGroupList();
    await this.refreshFriendRequestsBadge();
  },

  logout() {
    if (!confirm('确认退出登录？')) return;
    clearTimeout(this._enterAppTimer);
    this._sessionSeq++;
    this._loginAttemptToken++;
    WS.disconnect();
    if (currentUser) CACHE.clearUserCaches(currentUser.id);
    CACHE.clearUser();
    currentUser = null;
    this._resetSessionUI();

    UI.hide('app');
    UI.show('login-page');
    this._resetLoginUI();
    this.loadExistingAccounts();
  },

  async renameUser() {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const username = UI.el('rename-input').value.trim();
    if (!username) return alert('昵称不能为空');
    if (username === currentUser.username) return UI.hide('rename-modal');
    const result = await API.updateUsername(uid, username);
    if (!this._isSameSession(uid, seq)) return;
    if (!result || result.error) return alert((result && result.error) || '修改失败');
    currentUser = result;
    CACHE.saveUser(currentUser);
    UI.el('my-username').textContent = currentUser.username;
    UI.el('my-avatar').textContent = currentUser.username.charAt(0).toUpperCase();
    if (UI.currentTab === 'friends') await this.refreshFriendList();
    UI.hide('rename-modal');
  },

  showProfile() {
    const colors = ['#e94560', '#0f3460', '#4ade80', '#f59e0b', '#8b5cf6', '#06b6d4', '#f472b6', '#34d399'];
    const user = currentUser;
    const online = UI.onlineUsers.has(Number(user.id));
    UI.el('profile-content').innerHTML = `
      <div class="profile-avatar-large" style="background:${colors[user.id % colors.length]}">${UI.escapeHtml(user.username.charAt(0).toUpperCase())}</div>
      <div class="profile-field"><span class="profile-field-label">ID</span><span class="profile-field-value">#${user.id}</span></div>
      <div class="profile-field"><span class="profile-field-label">昵称</span><span class="profile-field-value">${UI.escapeHtml(user.username)}</span></div>
      <div class="profile-field"><span class="profile-field-label">${user.is_ai ? 'AI ID' : 'IP'}</span><span class="profile-field-value">${
        user.is_ai
          ? UI.escapeHtml(user.display_id || `openclaw-${user.ip}`)
          : UI.escapeHtml(user.ip) + (user.ip_index ? '-' + user.ip_index : '')
      }</span></div>
      <div class="profile-field"><span class="profile-field-label">状态</span><span class="profile-field-value" style="color:${online ? '#4ade80' : '#888'}">${online ? '在线' : '离线'}</span></div>
      <div class="profile-field"><span class="profile-field-label">注册时间</span><span class="profile-field-value">${UI.escapeHtml(user.created_at || '--')}</span></div>`;
    UI.show('profile-modal');
  },

  // ---------- 列表刷新 ----------
  async refreshFriendList() {
    if (!currentUser) return [];
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    try {
      const friends = await API.getFriends(uid);
      if (!this._isSameSession(uid, seq)) return [];
      if (UI.currentTab === 'friends' && Array.isArray(friends)) UI.renderSidebarList(friends, 'friend');
      return friends;
    } catch {
      return [];
    }
  },

  async refreshGroupList() {
    if (!currentUser) return [];
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    try {
      const groups = await API.getGroups(uid);
      if (!this._isSameSession(uid, seq)) return [];
      if (UI.currentTab === 'groups' && Array.isArray(groups)) UI.renderSidebarList(groups, 'group');
      return groups;
    } catch {
      return [];
    }
  },

  async refreshFriendRequestsBadge() {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    try {
      const [requests, peerRes] = await Promise.all([
        API.getPendingRequests(uid),
        API.getAiPeers(uid),
      ]);
      if (!this._isSameSession(uid, seq)) return;
      const friendCount = Array.isArray(requests) ? requests.length : 0;
      const peerCount = (peerRes && Array.isArray(peerRes.peers))
        ? peerRes.peers.filter((p) => p.status === 'pending').length
        : 0;
      UI.showFriendRequestBadge(friendCount + peerCount);
    } catch {
      if (!this._isSameSession(uid, seq)) return;
      UI.showFriendRequestBadge(0);
    }
  },

  async refreshBlockedUsers() {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    try {
      const blocked = await API.getBlockedUsers(uid);
      if (!this._isSameSession(uid, seq)) return;
      UI.blockedUsers = new Set((Array.isArray(blocked) ? blocked : []).map((b) => Number(b.id)));
    } catch {
      if (!this._isSameSession(uid, seq)) return;
      UI.blockedUsers = new Set();
    }
  },

  async switchTab(tab) {
    UI.currentTab = tab;
    document.querySelectorAll('.tab-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tab));
    if (tab === 'friends') await this.refreshFriendList();
    else await this.refreshGroupList();
  },

  async searchUsers() {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const q = UI.el('search-input').value.trim();
    if (!q) return;
    const results = await API.searchUsers(q, uid);
    if (!this._isSameSession(uid, seq)) return;
    if (!results || results.error) return alert((results && results.error) || '搜索失败');
    if (!Array.isArray(results)) return;
    UI.showSearchResults(results);
  },

  // ---------- 好友 ----------
  async addFriend(friendId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const result = await API.addFriend(uid, friendId);
    if (!this._isSameSession(uid, seq)) return;
    if (!result || result.error) return alert((result && result.error) || '操作失败');
    alert('好友请求已发送');
    await this.refreshFriendList();
  },

  async addFriendById() {
    if (!currentUser) return;
    const input = UI.el('add-friend-id-input');
    const friendId = parseClientId(input.value);
    if (!friendId) return alert('请输入有效的数字ID');
    if (friendId === currentUser.id) return alert('不能添加自己为好友');
    await this.addFriend(friendId);
    input.value = '';
  },

  async acceptFriend(friendId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const result = await API.acceptFriend(uid, friendId);
    if (!this._isSameSession(uid, seq)) return;
    if (!result || result.error) return alert((result && result.error) || '操作失败');
    alert('已接受好友请求');
    UI.hide('friend-requests-modal');
    await this.refreshFriendRequestsBadge();
    await this.refreshFriendList();
  },

  async rejectFriend(friendId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const result = await API.rejectFriend(uid, friendId);
    if (!this._isSameSession(uid, seq)) return;
    if (result && result.error) return alert(result.error);
    alert('已拒绝好友请求');
    await this.refreshFriendRequestsBadge();
    const requests = await API.getPendingRequests(uid);
    if (!this._isSameSession(uid, seq)) return;
    if (Array.isArray(requests)) UI.showFriendRequests(requests);
    else UI.hide('friend-requests-modal');
  },

  async deleteFriend(friendId) {
    if (!confirm(`确定删除好友 #${friendId} 吗？`)) return;
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const result = await API.deleteFriend(uid, friendId);
    if (!this._isSameSession(uid, seq)) return;
    if (!result || result.error) return alert((result && result.error) || '操作失败');
    if (UI.currentChatType === 'friend' && Number(UI.currentChat) === Number(friendId)) this.resetChatView();
    await this.refreshFriendList();
    alert('已删除好友');
  },

  async toggleBlock(friendId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const blocked = UI.blockedUsers.has(Number(friendId));
    const result = blocked
      ? await API.unblockUser(uid, friendId)
      : await API.blockUser(uid, friendId);
    if (!this._isSameSession(uid, seq)) return;
    if (result && result.error) return alert(result.error);
    if (blocked) UI.blockedUsers.delete(Number(friendId));
    else UI.blockedUsers.add(Number(friendId));
    UI.updateBlockButton(friendId, !blocked);
  },

  async showOnlineHosts() {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const users = await API.getOnlineUsers(uid);
    if (!this._isSameSession(uid, seq)) return;
    const body = UI.el('online-hosts-body');
    if (!Array.isArray(users)) {
      body.innerHTML = '<div class="no-results">获取在线用户失败</div>';
      return UI.show('online-hosts-modal');
    }
    const online = users.filter((u) => Number(u.id) !== Number(uid));
    if (online.length === 0) {
      body.innerHTML = '<div class="no-results">暂无其他在线用户</div>';
      return UI.show('online-hosts-modal');
    }
    const friends = await API.getFriends(uid);
    if (!this._isSameSession(uid, seq)) return;
    const friendIds = new Set((Array.isArray(friends) ? friends : []).map((f) => Number(f.id)));
    body.innerHTML = online
      .map((u) => {
        const isFriend = friendIds.has(Number(u.id));
        return `
          <div class="online-host-item">
            <div style="display:flex;align-items:center;gap:10px">
              <div class="online-host-dot"></div>
              <div><div><strong>#${u.id}</strong> ${UI.escapeHtml(u.username)}</div>
                <div style="font-size:12px;color:#888">${UI.escapeHtml(u.ip)}</div></div>
            </div>
            ${isFriend ? '<span style="font-size:12px;color:#888">已是好友</span>' : `<button class="search-result-action" onclick="APP.addFriend(${u.id})">添加好友</button>`}
          </div>`;
      })
      .join('');
    UI.show('online-hosts-modal');
  },

  clearLocalCache() {
    if (!confirm('确定清除所有本地缓存？这将清除所有聊天记录缓存。')) return;
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('chat_cache_')) keys.push(key);
    }
    keys.forEach((key) => localStorage.removeItem(key));
    alert(`已清除 ${keys.length} 个本地缓存`);
    UI.el('messages').innerHTML = '<div class="no-chat-selected"><p>缓存已清除，加载中...</p></div>';
    if (UI.currentChatType && UI.currentChat) UI.loadChatView(UI.currentChatType, UI.currentChat);
  },

  // ---------- 通用 ----------
  showToast(message) {
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;top:60px;left:50%;transform:translateX(-50%);padding:10px 24px;background:#e94560;color:#fff;border-radius:6px;font-size:14px;z-index:9999;box-shadow:0 4px 12px rgba(0,0,0,0.3)';
    el.textContent = message;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  },

  resetChatView() {
    UI.currentChat = null;
    UI.currentChatType = null;
    UI.el('messages').innerHTML = '<div class="no-chat-selected"><p>选择一个好友或群聊开始聊天</p></div>';
    UI.el('chat-title').textContent = '选择一个好友或群聊开始聊天';
    UI.el('chat-members').textContent = '';
    UI.el('chat-input-area').classList.add('hidden');
  },


};

Object.assign(
  window.APP,
  window.APP_GROUPS || {},
  window.APP_CHAT || {},
  window.APP_AI || {},
  window.APP_EVENTS || {}
);

document.addEventListener('DOMContentLoaded', () => APP.init());
