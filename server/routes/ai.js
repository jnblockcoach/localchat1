// AI 助理与机器互联 API
const express = require('express');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Users = require('../models/users');
const Friends = require('../models/friends');
const Ai = require('../models/ai');
const { validate } = require('../validate');
const { requireIdentity, requireLocal } = require('../auth');
const { rateLimit } = require('../rate-limit');
const { normalizeIp, isLocalIp } = require('../auth-utils');
const { AppError, badRequest, forbidden, notFound, tooLarge, asyncHandler } = require('../errors');
const { notifyIpAccounts } = require('../ws');
const { detectOpenClaw, probeOpenClaw } = require('../openclaw');
const config = require('../config');
const logger = require('../logger');

const router = express.Router();
const WORKSPACE_DIR = config.WORKSPACE_DIR;

function isValidIp(ip) {
  return net.isIPv4(ip) || net.isIPv6(ip);
}

// 仅 AI 好友可查看 AI 状态/Workspace/互联
function canViewAi(userId) {
  const account = Users.findAi();
  if (!account || !userId) return false;
  const rel = Friends.relationship(userId, account.id);
  return !!(rel && rel.status === 'accepted');
}


router.get(
  '/status',
  validate({ query: { userId: { type: 'id', required: false } } }),
  requireIdentity({ field: 'userId', source: 'query' }),
  asyncHandler(async (req, res) => {
    const account = Users.findAi();
    const local = isLocalIp(normalizeIp(req.ip));

    if (account && !local && !canViewAi(req.authUserId)) {
      throw forbidden('请先添加 AI 助理为好友');
    }
    // 未注册 AI 时，远端不泄露本机 OpenClaw 运行状态
    if (!account && !local) return res.json({ openclaw: null, account: null });

    const openclaw = await detectOpenClaw();
    const acc = account ? { ...account, ip_index: Users.accountIndex(account.ip, account.id) } : null;
    res.json({ openclaw, account: acc });
  })
);

router.post(
  '/register',
  requireLocal,
  rateLimit(config.RATE.aiRegister),
  validate({
    body: {
      username: { type: 'string', min: 1, max: config.LIMITS.username },
      registrantId: { type: 'id', required: false },
    },
  }),
  requireIdentity({ field: 'registrantId' }),
  asyncHandler(async (req, res) => {
    const { username, registrantId } = req.data.body;

    const existing = Users.findAi();
    if (existing) {
      throw new AppError(
        409,
        `AI 助理已注册（${existing.username} ${existing.display_id || '#' + existing.id}）`,
        'CONFLICT'
      );
    }

    const openclaw = await detectOpenClaw();
    if (!openclaw.running) throw badRequest('未检测到本机运行的 OpenClaw，请先启动');

    let user;
    try {
      user = Users.createAi(normalizeIp(req.ip), username);
    } catch (err) {
      const again = Users.findAi();
      throw new AppError(
        409,
        again ? `AI 助理已注册（${again.username}）` : `AI 助理注册失败: ${err.message}`,
        'CONFLICT'
      );
    }
    user.ip_index = Users.accountIndex(user.ip, user.id);
    if (registrantId) Friends.autoFriend(registrantId, user.id);
    logger.info(`AI 助理注册成功: id=${user.id}`);
    res.json({ user });
  })
);

router.get(
  '/workspace',
  validate({
    query: {
      userId: { type: 'id', required: false },
      file: { type: 'string', max: 255, required: false },
    },
  }),
  requireIdentity({ field: 'userId', source: 'query' }),
  (req, res) => {
    const local = isLocalIp(normalizeIp(req.ip));
    // Workspace 可能包含 AI 记忆/笔记等敏感内容，只允许服务器本机查看。
    if (!local) throw forbidden('只有服务器本机可以查看 AI Workspace');

    const file = req.data.query.file;
    if (!file) {
      let files = [];
      try {
        for (const name of fs.readdirSync(WORKSPACE_DIR)) {
          // 只列出可预览的文档类文件，避免暴露配置/脚本等文件名。
          if (!config.WORKSPACE_TEXT_EXTS.includes(path.extname(name).toLowerCase())) continue;
          const full = path.join(WORKSPACE_DIR, name);
          try {
            const stat = fs.lstatSync(full); // 拒绝符号链接
            if (stat.isFile()) files.push({ name, size: stat.size, mtime: stat.mtimeMs });
          } catch {
            // 文件在 readdir 与 lstat 之间被删除/无权限：跳过单个条目，不影响目录中其他文件
          }
        }
      } catch {
        return res.json({ files: [], error: 'AI workspace 不存在（OpenClaw 未初始化？）' });
      }
      return res.json({ files });
    }

    const safe = path.basename(file);
    const full = path.join(WORKSPACE_DIR, safe);
    if (!config.WORKSPACE_TEXT_EXTS.includes(path.extname(safe).toLowerCase())) {
      throw badRequest('不支持预览该文件类型');
    }
    let lstat;
    try {
      lstat = fs.lstatSync(full);
    } catch {
      throw notFound('文件不存在');
    }
    if (!lstat.isFile()) throw notFound('文件不存在');
    // 使用 O_NOFOLLOW 打开并在已打开的 fd 上检查类型/大小，减少符号链接替换的 TOCTOU 窗口。
    let fd;
    try {
      fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    } catch {
      throw notFound('文件不存在');
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw notFound('文件不存在');
      if (stat.size > config.LIMITS.workspaceBytes) throw tooLarge('文件过大，请直接查看 OpenClaw 目录');
      res.json({ name: safe, content: fs.readFileSync(fd, 'utf8') });
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
);

router.post(
  '/interconnect',
  requireLocal,
  validate({
    body: {
      targetIp: { type: 'string', min: 1, max: 64 },
      token: { type: 'string', max: 200, required: false },
    },
  }),
  asyncHandler(async (req, res) => {
    const { targetIp, token } = req.data.body;
    const ip = normalizeIp(targetIp);
    if (!isValidIp(ip)) throw badRequest('目标 IP 格式不正确');
    if (Users.byIp(ip).length === 0) throw badRequest(`对方（${ip}）没有用户账号，无法接收确认请求`);
    if (!(await probeOpenClaw(ip))) throw badRequest(`对方（${ip}）未运行 OpenClaw 服务`);

    const existing = Ai.peer(ip);
    if (existing) {
      if (existing.status === 'accepted') throw badRequest('已与该机器互联');
      const ageMs = Date.now() - new Date(existing.created_at + 'Z').getTime();
      if (ageMs < 7 * 86400000) throw badRequest('已向该机器发起请求，等待对方确认');
      Ai.refreshPending(ip, token);
      notifyIpAccounts(ip, { type: 'openclaw_request', fromIp: normalizeIp(req.ip), targetIp: ip });
      return res.json({ success: true, message: `已重新向 ${ip} 发送 OpenClaw 互联请求` });
    }

    Ai.insertPending(ip, token);
    notifyIpAccounts(ip, { type: 'openclaw_request', fromIp: normalizeIp(req.ip), targetIp: ip });
    res.json({ success: true, message: `已向 ${ip} 发送 OpenClaw 互联请求` });
  })
);

router.get(
  '/peers',
  validate({ query: { userId: { type: 'id', required: false } } }),
  requireIdentity({ field: 'userId', source: 'query' }),
  (req, res) => {
    const local = isLocalIp(normalizeIp(req.ip));
    const account = req.authUserId ? Users.byId(req.authUserId) : null;
    const ownIp = account ? normalizeIp(account.ip) : '';
    const peers = Ai.peers();
    const canViewAll = local || canViewAi(req.authUserId);
    // 目标机器的普通用户即使不是 AI 好友，也必须能看到发给本机 IP 的互联请求。
    const visible = canViewAll
      ? peers
      : peers.filter((peer) => ownIp && normalizeIp(peer.ip) === ownIp);
    if (!canViewAll && visible.length === 0) {
      throw forbidden(Users.findAi() ? '请先添加 AI 助理为好友' : '尚未注册 AI 助理');
    }
    const safePeers = local
      ? visible
      : visible.map((peer) => {
          const view = { ...peer };
          delete view.token;
          return view;
        });
    res.json({ peers: safePeers });
  }
);

router.post(
  '/interconnect/accept',
  validate({ body: { targetIp: { type: 'string', min: 1, max: 64 }, userId: { type: 'id' } } }),
  requireIdentity({ field: 'userId' }),
  (req, res) => {
    const { targetIp, userId } = req.data.body;
    const ip = normalizeIp(targetIp);
    if (!isValidIp(ip)) throw badRequest('目标 IP 格式不正确');
    const user = Users.byId(userId);
    if (!user) throw notFound('用户不存在');
    if (normalizeIp(user.ip) !== ip) throw forbidden('只有该机器的用户才能确认互联');

    if (Ai.acceptedOtherThan(ip)) throw badRequest('已有生效互联，请先断开再接受新的');
    if (!Ai.pending(ip)) throw notFound('没有待确认的互联请求');

    Ai.accept(ip);
    notifyIpAccounts(ip, { type: 'openclaw_request_handled', targetIp: ip, status: 'accepted' });
    res.json({ success: true, message: `已确认与 ${ip} 的 OpenClaw 互联` });
  }
);

router.post(
  '/interconnect/reject',
  validate({ body: { targetIp: { type: 'string', min: 1, max: 64 }, userId: { type: 'id' } } }),
  requireIdentity({ field: 'userId' }),
  (req, res) => {
    const { targetIp, userId } = req.data.body;
    const ip = normalizeIp(targetIp);
    if (!isValidIp(ip)) throw badRequest('目标 IP 格式不正确');
    const user = Users.byId(userId);
    if (!user) throw notFound('用户不存在');
    if (normalizeIp(user.ip) !== ip) throw forbidden('只有该机器的用户才能拒绝互联');

    if (!Ai.pending(ip)) throw notFound('没有待确认的互联请求');

    Ai.remove(ip);
    notifyIpAccounts(ip, { type: 'openclaw_request_handled', targetIp: ip, status: 'rejected' });
    res.json({ success: true });
  }
);

router.post(
  '/interconnect/disconnect',
  validate({ body: { targetIp: { type: 'string', min: 1, max: 64 }, userId: { type: 'id' } } }),
  requireIdentity({ field: 'userId' }),
  (req, res) => {
    const { targetIp, userId } = req.data.body;
    const ip = normalizeIp(targetIp);
    if (!isValidIp(ip)) throw badRequest('目标 IP 格式不正确');
    const user = Users.byId(userId);
    if (!user) throw notFound('用户不存在');
    if (normalizeIp(user.ip) !== ip) throw forbidden('只有该机器的用户才能断开互联');

    if (!Ai.peer(ip) || Ai.peer(ip).status !== 'accepted') throw notFound('没有已生效的互联');
    Ai.remove(ip);
    notifyIpAccounts(ip, { type: 'openclaw_request_handled', targetIp: ip, status: 'disconnected' });
    res.json({ success: true, message: `已断开与 ${ip} 的互联` });
  }
);

module.exports = router;
