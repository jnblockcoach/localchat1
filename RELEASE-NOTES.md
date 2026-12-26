# LocalChat 2.0.0 正式版发布说明

> **版本**：`2.0.0`（目录 `2.0`）
> **性质**：2.0 重写线正式版
> **基线**：2.0-rc3
> **运行时**：Node.js >= 22.13.0（推荐 24 LTS）

---

## 一、版本概述

LocalChat 2.0 是服务端、网页端、CLI、便携版与 OpenClaw 扩展的整体架构重写：

- 服务端统一声明式参数校验层、统一错误边界、可选 HTTPS/WSS + HSTS；
- 网页客户端、CLI TUI、便携版与扩展全部模块化；
- 经过 alpha → beta → rc1/rc2/rc3 多轮完整审查与修复，最终发布 **2.0.0**。

## 二、2.0 系列主要能力

- **账号体系**：IP-序号显示、同设备多账号、IPv6 双栈、AI 账号 `openclaw-IP-N`；
- **社交与消息**：好友请求/拉黑、私聊、群聊（成员/管理员/创建者角色、公告、免打扰、转让、解散）、撤回、@提及、历史分页；
- **文件**：上传/下载/预览（图片/音视频/md/txt）、配额、访问控制、孤儿清理、UTF-8 中文文件名；
- **实时通信**：WS 认证、心跳、多端互踢、断线重连、事件推送；
- **AI 与互联**：OpenClaw Channel 插件、长回复分段、Gateway 断线回退、机器互联（可选 token）、仅本机可读的 AI Workspace；
- **安全**：账号+来源 IP 双要素鉴权、Host/Origin 校验（防 DNS Rebinding）、限流、配额、XSS/终端注入防护、上传校验、群/文件权限；
- **客户端**：网页版（响应式布局、输入法保护、键盘可访问性）、完整 CLI（键盘导航 + 27 个命令 + 扫描/好友请求/AI 视图）、便携版、OpenClaw 扩展。

## 三、最终轮审查修复（rc3 → 2.0.0）

### 服务端
- 删除好友仅在确实存在已接受关系时执行并通知，非好友关系返回 404，防止伪造「好友被删除」事件；
- 保留此前各轮修复：Host/Origin/DNS Rebinding 防护、限流路径归一化、WS 认证枚举/原型键/连接上限、畸形 multipart 400、相对数据目录、日志轮转/清理、撤回文件清理、Unicode @ 边界、身份/群枚举统一、Workspace 仅本机与符号链接防护、UTF-8 文件名等。

### 网页端
- 历史合并以服务端历史为准，过期本地缓存不能覆盖已撤回历史；缓存仅补充历史中不存在的新消息；
- 群权限被撤销/群被移除后立即清空群缓存与界面，不再展示旧群历史；
- Markdown 链接中的 `$` 不再被 LaTeX 替换破坏链接属性（链接使用占位符保护后再做 LaTeX 渲染）；
- `localStorage` 不可用/配额耗尽时缓存降级，不再中断应用启动；
- 被顶下线时主动断开旧 WS，reload 前重新登录可正常建立新连接；
- AI 好友请求弹窗操作增加会话序号校验；弹窗打开时聚焦首个可交互元素并支持 Tab 焦点循环；
- 保留此前各轮修复：登录/注册并发保护、enterApp/kicked 完整状态清理、异步动作会话保护、输入法保护、严格数字 ID、WS 事件原型链防护、文本预览超时、历史/撤回记忆等。

### CLI / 便携版 / 共享层
- 登录菜单对菜单项做终端控制字符清洗（防服务端字符串注入终端）；
- `--server`/`--port` 严格解析：缺值/下一项为选项/端口带后缀垃圾值不再误解析；
- 便携版好友列表/打开对话能正确显示 API 错误而不是误报“暂无”；
- 保留此前修复：运行时切换服务器持久化、HTTP/HTTPS 扫描、严格 ID、emoji 输入、CLI 实时撤回、/send 会话切换保护、上传超时、历史加载竞态、断线重连消息游标、共享 WS 连接实例隔离等。

### OpenClaw 扩展
- GatewayManager 对 `/api/ai/peers` 错误响应不再误判为“无互联”而切回本机；
- 插件 startAccount/stopAccount 增加取消标记与早期登记，停止进行中的启动不会泄漏 Gateway/Connector；
- GatewayChat 接入 `onConnectError`，连接安全校验失败可快速返回真实错误；
- 排队中的 sendChat 在 stop 后以明确错误失败而不是 TypeError；
- Connector.start 可在 stop 后重新启动（重置 stopped）；
- 保留此前修复：远端不泄露本机 Gateway token、轮询互斥、同会话回复串行、并发发送节流、重连同步昵称、代理对安全分段等。

## 四、测试与质量门禁

| 项目 | 结果 |
|---|---|
| `npm test` | **74/74 通过** |
| `npm run lint` | **0 error** |
| 版本一致性 | 新增 `test/release-consistency.test.js`：4 个 package、2 个 lock、扩展 clientVersion、README 与 RELEASE-NOTES 版本一致 |
| 回归覆盖 | 鉴权/枚举、限流、WS 连接与协议、文件（含中文名/畸形 multipart/撤回清理）、群权限、AI Workspace/互联、迁移/TLS/IPv6/启动、前端逻辑/契约、CLI/便携/扩展逻辑等 |

> `extensions/openclaw-channel-localchat/test/test-connector.js` 为依赖真实 OpenClaw/Gateway 的手工烟测脚本，不在 `npm test` 内；`ACCEPTANCE.md` 为真实设备人工验收清单。

## 五、升级与兼容性

- **协议**：HTTP 路径/参数/响应与 WS 事件名与 1.7 基本兼容；`/me`、`/online`、`/search` 增加身份参数约束；
- **数据**：沿用 `data/chat.db` 结构，启动自动迁移；升级前建议备份整个 `data/`；
- **Node**：要求 Node.js >= 22.13.0（`node:sqlite` 默认启用）；
- **配置**：`PORT`、`LOCALCHAT_DATA_DIR`、配额/日志变量与 1.7 相同；新增 `LOCALCHAT_HOST`、`LOCALCHAT_ALLOWED_ORIGINS`、`LOCALCHAT_TLS_CERT/KEY`、`LOCALCHAT_WORKSPACE_DIR`；
- **行为变化**：
  - AI Workspace 仅服务器本机可访问，仅允许 `.md`/`.txt`；
  - 同一会话的 AI 回复按顺序串行发送；
  - 远端互联未提供 token 时不再使用本机默认 token；
  - 登录/身份失败统一为通用错误文案；群不存在与无权限统一为相同 403；
  - 撤回消息解除文件引用，仅被撤回消息引用的文件 7 天后清理。

## 六、已知限制

- 仍为 IP 身份模型，未引入 Token/密码认证；
- 本机信任、同 IP 多账号互信、Origin/Host 校验不防御同机恶意进程；
- DM 配对审批仍为 allow-all；
- `/api/ai/status`、`/api/ai/peers`（token 已剥离）对 AI 好友可见；任意登录用户可添加 AI 为好友；
- 扩展依赖 OpenClaw 内部 dist 模块探测，升级 OpenClaw 后可能需要适配；
- `ACCEPTANCE.md` 中真实设备/浏览器/OpenClaw 的手工验收需由部署方按环境执行。
