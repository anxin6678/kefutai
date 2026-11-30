# 拓界云客服（GitHub Pages 版）

纯静态页面，无需服务器。数据存放在一个**私有数据仓库**里：每个访客会话 = 一个 issue，消息 = 评论，配置 = issue #1。

- 用户端：`https://anxin6678.github.io/kefutai/`
- 后台：`https://anxin6678.github.io/kefutai/admin.html`（输入你自己的 GitHub Token 登录）

## 部署步骤

1. 新建私有仓库 `anxin6678/kefutai-data`（空仓库即可，需开启 Issues）。
2. 创建两个 **fine-grained token**，仓库范围只选 `kefutai-data`，权限 Issues: Read and write：
   - **管理员 token**：自己登录后台时输入，不要存进任何仓库。
   - **访客 token**：给用户端页面用。
3. 本仓库 Settings → Secrets and variables → Actions 添加：
   - `DATA_REPO` = `anxin6678/kefutai-data`
   - `VISITOR_TOKEN` = 访客 token
4. Settings → Pages → Source 选 **GitHub Actions**，然后运行 "Deploy to GitHub Pages" 工作流。

## 重要限制

- 访客 token 会随页面下发，任何人都能取到：他们可以读取/写入该数据仓库的 issue（包括其他访客的聊天），所以**数据仓库只放客服数据**，token 只给 Issues 权限，泄露后可随时作废重发。
- 靠轮询 GitHub API（访客 4 秒一次），所有访客共用同一 token 的 5000 次/小时限额，只适合小规模使用；不是真正的实时。
- 自动回复由访客浏览器触发；没有语音/视频/文件功能。
- 要真正的隐私与实时，需要自己的后端服务。
