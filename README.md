# 拓界云客服（GitHub Pages 版）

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
