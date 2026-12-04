# 丰收云客服 · PHP + MySQL

访客打开 `/` 时会看到使用提示，可选择开启新消息提醒后开始咨询，也可跳过。访客可按需在微信中手动添加浮窗；客服回复时页面标题会闪烁，并显示可关闭的全屏页面提醒。浏览器通知、提示音和设备支持时的震动需用户主动开启，实际后台提醒受浏览器权限、微信、设备设置和连接状态影响；网页不能替用户切换微信浮窗，也不能锁定设备或强制进入浏览器全屏。不支持语音、视频或附件。后端使用 PHP，MySQL/MariaDB 保存设置、会话和消息。此版本适合单机、小规模使用，尚未经过生产安全审计。

## Debian 12 部署（Nginx + PHP-FPM + MariaDB）

### 1. 安装软件

```sh
sudo apt update
sudo apt install -y nginx mariadb-server php-fpm php-mysql php-mbstring php-xml composer git
```

确认 PHP 的 PDO MySQL 驱动已启用：

```sh
php -m | grep -E 'PDO|pdo_mysql|mbstring'
```

输出应包含 `PDO`、`pdo_mysql` 和 `mbstring`。若 CLI 与 FPM 的 PHP 版本不同，请确认 FPM 使用的版本也启用了 `pdo_mysql`。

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

## 本地验证和测试

运行服务需要 PHP 8.2+、`pdo_mysql`、`mbstring` 和 Composer。自动化测试使用 SQLite 作为临时测试数据库，需额外启用 `pdo_sqlite`；Linux/macOS 测试 SSE 时还需要 Node.js 20+：

```sh
composer install
npm test
```

不要用 PHP 内置服务器处理公网流量；SSE 长连接应通过 Nginx/PHP-FPM 或 Apache 等并发运行环境提供。

## 数据库与安全

- 默认连接 `mysql:host=127.0.0.1;dbname=kefutai;charset=utf8mb4`，可用 `DB_DSN`、`DB_USER` 和 `DB_PASSWORD` 环境变量配置。
- 旧 GitHub Pages 方案会公开聊天记录，且访客 Token 曾可能暴露在公开页面；不要用于真实客服数据。如曾设置 `VISITOR_TOKEN`，请立即在 GitHub 撤销。
- 使用 HTTPS、强密码和专用最小权限数据库账号，限制后台访问并定期备份。
