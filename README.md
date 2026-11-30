# 拓界云客服（kefutai）

零依赖 Node.js 云客服系统：用户端聊天页 `/`，客服后台 `/admin`。

- 用户端：渐变头部、公告栏、欢迎语、官方客服标签、实时聊天
- 后台：会话列表/统计/搜索/分组、实时收发、结束/删除会话、批量发送、新消息提醒、快捷语、自动回复（关键词规则）、用户端外观设置、链接模式、链接+二维码、访客分组、系统公告

## 运行

```bash
ADMIN_PASSWORD=你的密码 npm start   # http://localhost:3000  后台 /admin
```

默认后台密码 `admin123`，**务必通过环境变量 `ADMIN_PASSWORD` 修改**。数据保存在 `data/data.json`（可用 `DATA_FILE` 指定）。

## 部署

GitHub Pages 只能托管静态页面，无法运行后端，因此：

- **Docker**：推送到 `main` 后 GitHub Actions 自动构建镜像到 `ghcr.io/anxin6678/kefutai:latest`
  `docker run -d -p 3000:3000 -e ADMIN_PASSWORD=xxx -v kefu:/data ghcr.io/anxin6678/kefutai:latest`
- **Render / Railway / Fly.io 等**：连接本仓库，Start Command 为 `node server.js`，设置 `ADMIN_PASSWORD`，挂载持久卷并设置 `DATA_FILE`。
- **Codespaces**：`npm start` 后将 3000 端口设为 Public 即可临时访问。
