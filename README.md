# 丰收云客服 · PHP + MySQL

访客打开 `/` 时会看到使用提示，可点击开启新消息提醒后开始咨询；即使浏览器通知权限未获授权，仍可进入咨询并使用页内提醒。跳过提醒按钮默认不可见，位于弹窗右上角，键盘聚焦时显示。提醒开启后，关闭提醒按钮默认透明，位于页面提示栏的关闭提示按钮左侧，键盘聚焦时显示；关闭提醒后可重新开启。访客可按需在微信中手动添加浮窗；客服回复时页面标题会闪烁，并显示可关闭的非全屏页面提醒。浏览器通知、提示音和设备支持时的震动需用户主动开启，实际后台提醒受浏览器权限、微信、设备设置和连接状态影响；网页不能替用户切换微信浮窗，也不能锁定设备或强制进入浏览器全屏。访客和客服均可发送图片和视频文件，不支持语音消息及实时通话。后端使用 PHP，MySQL/MariaDB 保存设置、会话、消息和媒体。此版本适合单机、小规模使用，尚未经过生产安全审计。

图片支持 JPEG、PNG、GIF、WebP；视频支持 MP4、WebM、MOV（实际播放取决于浏览器支持的编码）。单个文件最大 10 MiB，每个会话媒体总量最大 50 MiB；删除会话会同时删除其媒体。媒体保存在数据库中，备份数据库时请考虑额外空间并限制备份访问。访客凭会话标识访问本会话的媒体，不要分享访客会话标识；接口 URL 包含会话标识，需限制服务器访问日志的读取权限和保留期限。

微信 H5 访客可使用“发送照片”和“发送视频”调用手机的文件选择界面。请通过 HTTPS 访问，并在实际使用的微信和手机上验证；可选择的文件、视频内联播放及编码支持由微信和系统决定。HEIC/HEIF 等不在支持列表内的图片需先转换为 JPEG 或 PNG。

开启提醒后，客服新回复会播放本地提示音，不调用外部语音服务；播放仍受微信、浏览器、设备音量和后台运行限制。

访客可点击“我要投诉”提交最多 2000 字的投诉；投诉以标有“【投诉】”的消息保存在当前会话，客服可在后台会话列表和聊天记录中查看并回复。投诉不触发自动回复，也不单独创建投诉工单或处理状态。

后台点击“头像和名字”或“用户端设置”，可修改聊天消息上的客服名字和访客页面顶部头像；头像可上传最大 512 KB 的 JPEG、PNG、GIF、WebP 图片，也可填写图片 URL，保存后对访客生效。页面标题可单独设置；头像和名字为全站共用，修改后已有聊天记录也显示当前名字。

## Debian 自动部署

在全新的 Debian 12 或更新版本服务器上，先将域名的 A 记录指向服务器公网 IPv4，并开放 TCP 80 和 443。本脚本配置 IPv4 监听；如有 AAAA 记录，须先确保 IPv6 的证书验证和访问已另行配置，否则请移除该记录。需要 root 权限、可用的 systemd、网络连接，以及 MariaDB 的本机 root 管理权限。服务器没有 Git 时先执行 `sudo apt-get update && sudo apt-get install -y git`，然后执行：

```sh
git clone --branch fix/visitor-send-errors https://github.com/anxin6678/kefutai.git
cd kefutai
sudo bash scripts/deploy-debian.sh --domain chat.example.com --email admin@example.com
```

将域名和邮箱替换为自己的真实值。脚本非交互安装依赖、创建专用数据库和 PHP-FPM 池、配置 Nginx，并通过 Let's Encrypt 申请 HTTPS 证书；后台地址为 `https://域名/admin`。证书申请依赖公网域名和 80 端口，失败时脚本会报错并尝试恢复原有服务配置，不会提供明文的客服页面。证书由 Debian 的 Certbot 定时任务续期，需保持域名解析及 80 端口可用。

首次部署会生成随机后台密码和数据库密码，保存在仅 root 可读的 `/etc/kefutai/credentials`。查看后台密码：

```sh
sudo grep '^ADMIN_PASSWORD=' /etc/kefutai/credentials
```

请妥善保管密码，限制后台访问，并定期备份数据库。重复运行相同命令会以 fast-forward 方式更新 `/var/www/kefutai`，保留数据库和密码；可选 `--branch 分支名` 指定 Git 分支，已有部署必须使用原分支。脚本不会接管已有的同名数据库、数据库账号、非本脚本管理的站点或 PHP-FPM 配置，也不会覆盖已有仓库的未提交文件；如需迁移现有数据或域名，请先备份并手动规划。失败后可检查错误并重新运行，已经创建的数据库和凭据会保留。

## Debian 手动部署（Nginx + PHP-FPM + MariaDB）

### 1. 安装软件

```sh
sudo apt update
sudo apt install -y nginx mariadb-server php-fpm php-mysql php-mbstring php-xml composer git
```

确认 PHP 的 PDO MySQL、fileinfo 驱动和 mbstring 扩展已启用：

```sh
php -m | grep -E 'PDO|pdo_mysql|mbstring|fileinfo'
```

输出应包含 `PDO`、`pdo_mysql`、`mbstring` 和 `fileinfo`。若 CLI 与 FPM 的 PHP 版本不同，请确认 FPM 使用的版本也启用了这些扩展。

### 2. 创建数据库和专用账号

先生成数据库密码：

```sh
openssl rand -hex 32
```

打开 MariaDB 管理控制台：

```sh
sudo mariadb
```

将下面的密码占位符替换为刚生成的值：

```sql
CREATE DATABASE kefutai CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'kefutai'@'127.0.0.1' IDENTIFIED BY '替换为生成的数据库密码';
GRANT ALL PRIVILEGES ON kefutai.* TO 'kefutai'@'127.0.0.1';
EXIT;
```

应用使用单独的 `kefutai` 账号连接数据库，不要使用 MariaDB 的 root 账号。

### 3. 安装应用

```sh
sudo mkdir -p /var/www/kefutai
sudo git clone --branch fix/visitor-send-errors https://github.com/anxin6678/kefutai.git /var/www/kefutai
cd /var/www/kefutai
sudo composer install --no-dev --optimize-autoloader
sudo chown -R root:root /var/www/kefutai
sudo chmod -R a=rX,u+w /var/www/kefutai
```

如果不是从 GitHub 克隆，请将项目文件上传到 `/var/www/kefutai`。Nginx 网站根目录应设为 `/var/www/kefutai/public`。

### 4. 配置 PHP-FPM 数据库连接

生成后台强密码：

```sh
openssl rand -hex 32
```

用 `ls /etc/php/*/fpm/pool.d/` 确认 PHP 版本，然后编辑对应池配置，例如：

```sh
sudo nano /etc/php/8.2/fpm/pool.d/www.conf
```

在配置中加入以下环境变量，并替换两个密码：

```ini
env[ADMIN_PASSWORD] = "替换为生成的后台密码"
env[DB_DSN] = "mysql:host=127.0.0.1;dbname=kefutai;charset=utf8mb4"
env[DB_USER] = "kefutai"
env[DB_PASSWORD] = "替换为生成的数据库密码"
```

如果 PHP 版本不是 8.2，请使用实际版本的配置路径和服务名。PHP-FPM 的配置文件包含数据库凭据，应限制为 root 可读。

### 5. 配置 Nginx

创建站点配置：

```sh
sudo nano /etc/nginx/sites-available/kefutai
```

将 `chat.example.com` 替换为自己的域名，并按 `/run/php/` 中实际的 FPM socket 修改 `fastcgi_pass`：

```nginx
server {
    listen 80;
    server_name chat.example.com;
    root /var/www/kefutai/public;
    index index.php;

    location / {
        try_files $uri $uri/ /index.php?$query_string;
    }

    location /api/ {
        client_max_body_size 11m;
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME $document_root/index.php;
        fastcgi_param SCRIPT_NAME /index.php;
        fastcgi_pass unix:/run/php/php8.2-fpm.sock;
        fastcgi_buffering off;
        fastcgi_read_timeout 1h;
    }

    location = /index.php {
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME $document_root/index.php;
        fastcgi_param SCRIPT_NAME /index.php;
        fastcgi_pass unix:/run/php/php8.2-fpm.sock;
    }

    location ~ \.php$ {
        return 404;
    }

    location ~ /\.(?!well-known) {
        deny all;
    }
}
```

启用站点并重启服务：

```sh
sudo ln -s /etc/nginx/sites-available/kefutai /etc/nginx/sites-enabled/kefutai
sudo nginx -t
sudo systemctl enable --now mariadb php8.2-fpm nginx
sudo systemctl reload nginx
```

若 PHP 版本不同，将 `php8.2-fpm` 和 socket 名称换成实际版本。为域名配置 HTTPS（例如使用 Certbot），公网只开放 443。不要通过明文 HTTP 传输后台密码或聊天数据；后台 `/admin` 也应限制给可信人员使用。

### 6. 验证和备份

打开 `https://chat.example.com/` 和 `https://chat.example.com/admin`，用后台密码登录并测试收发消息。定期备份数据库：

```sh
sudo install -d -m 700 /var/backups/kefutai
mysqldump --single-transaction -h 127.0.0.1 -u kefutai -p kefutai \
  > "/var/backups/kefutai/kefutai-$(date +%F).sql"
```

命令会提示输入数据库密码。请限制备份文件访问权限，不要把备份提交到 Git 或公开下载。

## 从旧版数据迁移

- 如果旧数据是 `data/data.json`，MySQL 数据库首次初始化时会自动导入；也可在 PHP-FPM 配置中设置 `env[LEGACY_DATA_FILE]` 指向 JSON 文件。迁移后先检查聊天记录，再归档旧文件。
- 如果已按旧版说明运行 SQLite，可先导出 JSON，再让新 MySQL 实例导入：

  ```sh
  sudo apt install -y php-sqlite3
  sudo install -d -o www-data -g www-data -m 750 /var/lib/kefutai
  sudo php scripts/export-sqlite.php \
    /旧项目路径/data/kefutai.sqlite \
    /var/lib/kefutai/legacy-data.json
  sudo chown www-data:www-data /var/lib/kefutai/legacy-data.json
  sudo chmod 600 /var/lib/kefutai/legacy-data.json
  ```

  在 PHP-FPM 池配置中加入 `env[LEGACY_DATA_FILE] = /var/lib/kefutai/legacy-data.json`，然后重启 PHP-FPM。确认新数据库数据完整后再归档旧 SQLite 文件和 JSON 导出文件。导出文件含聊天记录及登录状态，务必限制访问。
  导出文件也包含媒体（以 Base64 编码），会比原始媒体更大；导出及首次导入会在内存中处理整个文件，数据较多时需为 CLI 和 PHP-FPM 分别配置足够的 `memory_limit`。

## 本地验证和测试

运行服务需要 PHP 8.2+、`pdo_mysql`、`mbstring`、`fileinfo` 和 Composer。自动化测试使用 SQLite 作为临时测试数据库，需额外启用 `pdo_sqlite`；Linux/macOS 测试 SSE 时还需要 Node.js 20+：

```sh
composer install
npm test
```

不要用 PHP 内置服务器处理公网流量；SSE 长连接应通过 Nginx/PHP-FPM 或 Apache 等并发运行环境提供。

## 数据库与安全

- 默认连接 `mysql:host=127.0.0.1;dbname=kefutai;charset=utf8mb4`，可用 `DB_DSN`、`DB_USER` 和 `DB_PASSWORD` 环境变量配置。
- 旧 GitHub Pages 方案会公开聊天记录，且访客 Token 曾可能暴露在公开页面；不要用于真实客服数据。如曾设置 `VISITOR_TOKEN`，请立即在 GitHub 撤销。
- 使用 HTTPS、强密码和专用最小权限数据库账号，限制后台访问并定期备份。
