// 群聊操作（挂载到 APP）
window.APP_GROUPS = {
  // ---------- 群聊 ----------
  async createGroup() {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const name = UI.el('group-name-input').value.trim();
    if (!name) return alert('请输入群名称');
    const memberIds = Array.from(
      document.querySelectorAll('#group-member-list input[type="checkbox"]:checked')
    ).map((cb) => Number(cb.value)).filter((id) => Number.isSafeInteger(id) && id > 0);
    const result = await API.createGroup(name, uid, memberIds);
    if (!this._isSameSession(uid, seq)) return;
    if (!result || result.error) return alert((result && result.error) || '创建失败');
    alert('群聊创建成功');
    UI.hide('create-group-modal');
    UI.el('group-name-input').value = '';
    await this.refreshGroupList();
    if (!this._isSameSession(uid, seq)) return;
    UI.selectChat('group', result.group.id);
  },

  async showAddGroupMember(groupId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const members = await API.getGroupMembers(groupId, uid);
    if (!this._isSameSession(uid, seq)) return;
    if (members && members.error) return alert(members.error);
    if (!Array.isArray(members)) return alert('获取群成员失败');
    const memberIds = new Set(members.map((m) => Number(m.id)));
    const friendsRes = await API.getFriends(uid);
    if (!this._isSameSession(uid, seq)) return;
    if (friendsRes && friendsRes.error) return alert(friendsRes.error);
    const friends = Array.isArray(friendsRes) ? friendsRes : [];
    const available = friends.filter((f) => !memberIds.has(Number(f.id)));
    const body = UI.el('add-group-member-body');
    if (available.length === 0) {
      body.innerHTML = '<div class="no-results">没有可添加的好友</div>';
    } else {
      body.innerHTML = available
        .map(
          (f) => `
          <div class="friend-request-item">
            <div class="friend-request-info">
              <div class="search-result-name">${UI.escapeHtml(f.username)}</div>
              <div class="search-result-ip">IP: ${UI.escapeHtml(f.ip)}</div>
            </div>
            <button class="friend-request-action accept" onclick="APP.addGroupMember(${groupId}, ${f.id})">添加</button>
          </div>`
        )
        .join('');
    }
    UI.show('add-group-member-modal');
  },

  async addGroupMember(groupId, userId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const result = await API.addGroupMember(groupId, userId, uid);
    if (!this._isSameSession(uid, seq)) return;
    if (!result || result.error) return alert((result && result.error) || '操作失败');
    UI.hide('add-group-member-modal');
    this.clearMentionCache();
    UI.selectChat('group', groupId);
  },

  async showRemoveGroupMember(groupId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const data = await API.getGroupInfo(groupId, uid);
    if (!this._isSameSession(uid, seq)) return;
    if (!data || data.error) return alert((data && data.error) || '获取群信息失败');
    const body = UI.el('remove-group-member-body');
    body.innerHTML =
      data.members
        .filter(
          (m) =>
            Number(m.id) !== Number(uid) &&
            Number(m.id) !== Number(data.group.creator_id)
        )
        .map(
          (m) => `
          <div class="friend-request-item">
            <div class="friend-request-info">
              <div class="search-result-name">${UI.escapeHtml(m.username)}</div>
              <div class="search-result-ip">IP: ${UI.escapeHtml(m.ip || '')}</div>
            </div>
            <button class="friend-request-action accept" style="background:#e94560" onclick="APP.removeGroupMember(${groupId}, ${m.id})">移除</button>
          </div>`
        )
        .join('') || '<div class="no-results">没有可移除的成员</div>';
    UI.show('remove-group-member-modal');
  },

  async removeGroupMember(groupId, userId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    if (!confirm('确认移除该成员？')) return;
    const result = await API.removeGroupMember(groupId, userId, uid);
    if (!this._isSameSession(uid, seq)) return;
    if (!result || result.error) return alert((result && result.error) || '操作失败');
    UI.hide('remove-group-member-modal');
    this.clearMentionCache();
    UI.selectChat('group', groupId);
  },

  async showAnnouncement(groupId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const data = await API.getGroupInfo(groupId, uid);
    if (!this._isSameSession(uid, seq)) return;
    if (!data || data.error) return alert((data && data.error) || '获取群信息失败');
    const announcement = data.group.announcement || '暂无公告';
    UI.el('announcement-display').innerHTML = `<div class="announcement-text">${UI.escapeHtml(announcement).replace(/\n/g, '<br>')}</div>`;
    const isCreator = Number(data.group.creator_id) === Number(uid);
    const editArea = UI.el('announcement-edit-area');
    if (isCreator) {
      editArea.classList.remove('hidden');
      UI.el('announcement-input').value = data.group.announcement || '';
    } else {
      editArea.classList.add('hidden');
    }
    UI.el('confirm-announcement').onclick = async () => {
      if (!currentUser) return;
      const clickUid = currentUser.id;
      const clickSeq = this._sessionSeq;
      const text = UI.el('announcement-input').value.trim();
      const result = await API.setAnnouncement(groupId, clickUid, text);
      if (!this._isSameSession(clickUid, clickSeq)) return;
      if (!result || result.error) return alert((result && result.error) || '操作失败');
      alert('公告已发布');
      UI.hide('announcement-modal');
      if (UI.currentChatType === 'group' && Number(UI.currentChat) === Number(groupId)) {
        UI.loadChatView('group', groupId);
      }
    };
    UI.show('announcement-modal');
  },

  async showTransferAdmin(groupId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const data = await API.getGroupInfo(groupId, uid);
    if (!this._isSameSession(uid, seq)) return;
    if (!data || data.error) return alert((data && data.error) || '获取群信息失败');
    const members = data.members.filter((m) => Number(m.id) !== Number(uid));
    const body = UI.el('transfer-admin-body');
    body.innerHTML =
      members
        .map(
          (m) => `
          <div class="friend-request-item">
            <div class="friend-request-info">
              <div class="search-result-name">${UI.escapeHtml(m.username)}</div>
              <div class="search-result-ip">IP: ${UI.escapeHtml(m.ip || '')}</div>
            </div>
            <button class="friend-request-action accept" onclick="APP.confirmTransferAdmin(${groupId}, ${m.id})">转让</button>
          </div>`
        )
        .join('') || '<div class="no-results">没有可转让的成员</div>';
    UI.show('transfer-admin-modal');
  },

  async confirmTransferAdmin(groupId, toUserId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    if (!confirm('确认将管理员权限转让给该成员？转让后你将变为普通成员。')) return;
    const result = await API.transferAdmin(groupId, uid, toUserId);
    if (!this._isSameSession(uid, seq)) return;
    if (!result || result.error) return alert((result && result.error) || '操作失败');
    alert('管理员权限已转让');
    UI.hide('transfer-admin-modal');
    UI.selectChat('group', groupId);
  },

  async toggleMute(groupId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    const result = await API.toggleMute(uid, groupId);
    if (!this._isSameSession(uid, seq)) return;
    if (!result || result.error) return alert((result && result.error) || '操作失败');
    const btn = document.querySelector(`.mute-btn[data-group-id="${groupId}"]`);
    if (btn) {
      btn.textContent = result.muted ? '取消免打扰' : '免打扰';
      btn.classList.toggle('muted', result.muted);
    }
    alert(result.muted ? '已开启免打扰' : '已取消免打扰');
  },

  async deleteGroup(groupId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    if (!confirm('确定删除此群聊？此操作不可撤销，所有消息将被清除！')) return;
    const result = await API.deleteGroup(groupId, uid);
    if (!this._isSameSession(uid, seq)) return;
    if (!result || result.error) return alert((result && result.error) || '操作失败');
    alert('群聊已删除');
    if (UI.currentChatType === 'group' && Number(UI.currentChat) === Number(groupId)) this.resetChatView();
    await this.refreshGroupList();
  },

  async leaveGroup(groupId) {
    if (!currentUser) return;
    const uid = currentUser.id;
    const seq = this._sessionSeq;
    if (!confirm('确定退出该群聊？')) return;
    const result = await API.leaveGroup(groupId, uid);
    if (!this._isSameSession(uid, seq)) return;
    if (!result || result.error) return alert((result && result.error) || '操作失败');
    if (UI.currentChatType === 'group' && Number(UI.currentChat) === Number(groupId)) this.resetChatView();
    await this.refreshGroupList();
    if (!this._isSameSession(uid, seq)) return;
    alert('已退出群聊');
  },

};
