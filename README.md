# Windows Server 2019 独立服务器版

服务器版不使用 GitHub Token 或 GitHub Issues。访客打开 `/`，客服打开 `/admin`；聊天数据保存在服务器的 `data/data.json`。目前支持文字会话、快捷语、自动回复和访客分组，不支持语音、视频或附件。此版本适合小规模测试，不适用于生产环境。

## 在 Windows Server 2019 上运行

1. 安装支持 Windows Server 2019 的 [Node.js LTS](https://nodejs.org/)，安装后重新打开 PowerShell，运行 `node --version` 检查。
2. 将包含 `server.js` 和 `public` 文件夹的本项目复制到服务器，例如 `C:\kefutai`。从 GitHub 下载 ZIP 时请选择包含服务器版的分支，不能使用只包含 Pages 版的旧 `main`。
3. 在 PowerShell 中运行以下命令；把示例密码替换成至少 12 个字符的强密码，不要将密码提交到仓库：

   ```powershell
   cd C:\kefutai
   $env:ADMIN_PASSWORD = "请替换为自己设置的强密码"
   node server.js
   ```

4. 在服务器本机浏览器访问 `http://127.0.0.1:3000/`，后台为 `http://127.0.0.1:3000/admin`。用上面的密码登录后台，再打开另一个浏览器窗口测试发送和回复。关闭 PowerShell 窗口会停止服务，重启后需要重新设置环境变量并启动。
5. 默认只监听本机。仅在可信内网测试时，可在启动前设置 `$env:HOST = "0.0.0.0"`，并在 Windows 防火墙及云服务器安全组中仅允许可信来源访问 TCP 3000。内网其他设备使用 `http://服务器内网IP:3000/`。明文 HTTP 会暴露后台密码和聊天内容，不要直接开放到互联网。
6. 如需公网访问，先配置域名和 HTTPS 反向代理，将 HTTPS 请求转发至 `http://127.0.0.1:3000`（支持 SSE，关闭代理缓冲），只开放 443，并限制后台访问。访客和后台必须访问同一个域名；应用本身不提供 HTTPS。

定期备份 `data/data.json`，不要公开或提交它；应用关闭后才能安全复制数据文件。数据库文件损坏或无法写入时请先恢复备份并检查权限。仅单进程运行，服务重启后后台需要重新登录。它尚未经过生产安全审计，公网使用前还需限流、监控和安全加固。

## 验证

在项目目录运行 `node --test test/server.test.js`。测试会创建临时数据并检查会话收发与重启后的持久化。

---

# 原 GitHub Pages 版

纯静态页面，使用本仓库的 Issues 存储数据：每个访客会话 = 一个 issue，消息 = 评论，配置 = issue #1。

**本仓库是公开的：聊天记录会公开。现有工作流还会将访客 Token 发布到公开网页，使任何人都能用它修改 Issues。不要使用这个方案处理真实客服数据，也不要将 Token 添加到工作流。**

- 用户端：`https://anxin6678.github.io/kefutai/`
- 后台：`https://anxin6678.github.io/kefutai/admin.html`（输入你自己的 GitHub Token 登录）

## 部署步骤

1. 当前仓库是 `anxin6678/kefutai`，已开启 Issues，无需创建 `kefutai-data`。
2. Pages 可从 `main` 分支的 `/docs` 目录发布静态页面。工作流模式会使用当前仓库作为数据仓库。
3. 后台需要对本仓库有 Issues 读写权限的 GitHub Token。首次使用必须先登录后台，初始化配置 issue #1 和 `session` 标签，再让访客进入。
4. 访客发送消息需要服务端接口，代替现有将 Token 放进公开网页的方案。当前项目尚未接入安全的访客后端，因此仅发布 Pages 页面不能安全地收发消息。

## 重要限制

- 如已运行工作流且设置了 `VISITOR_TOKEN`，应立即在 GitHub 撤销该 Token；GitHub Actions Secret 在生成的公开页面中不再保密。
- 靠轮询 GitHub API（访客 4 秒一次），所有访客共用同一 token 的 5000 次/小时限额，只适合小规模使用；不是真正的实时。
- 自动回复由访客浏览器触发；没有语音/视频/文件功能。
- 要真正的隐私与实时，需要自己的后端服务。
