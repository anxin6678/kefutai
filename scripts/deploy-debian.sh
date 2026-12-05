#!/usr/bin/env bash
set -Eeuo pipefail

usage() {
  cat <<'EOF'
用法：sudo bash scripts/deploy-debian.sh --domain chat.example.com --email admin@example.com [--branch 分支名]

域名必须已解析到本机，且公网 TCP 80 和 443 可访问。
脚本安装 Nginx、MariaDB、PHP-FPM 和 Let's Encrypt HTTPS 证书。
重复执行会更新当前分支，不会重置数据库或密码。
EOF
}

die() { printf '错误：%s\n' "$*" >&2; exit 1; }

original_args=("$@")
domain=''
email=''
branch='fix/visitor-send-errors'
while (($#)); do
  case "$1" in
    --domain|--email|--branch)
      (($# >= 2)) || die "$1 缺少参数"
      case "$1" in
        --domain) domain=$2 ;;
        --email) email=$2 ;;
        --branch) branch=$2 ;;
      esac
      shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1" ;;
  esac
done

[[ $EUID -eq 0 ]] || die '请使用 sudo 或 root 运行。'
[[ -r /etc/os-release ]] || die '无法识别操作系统。'
# shellcheck source=/dev/null
. /etc/os-release
[[ ${ID:-} == debian && ${VERSION_ID:-} =~ ^[0-9]+$ && ${VERSION_ID:-0} -ge 12 ]] || die '仅支持 Debian 12 及以上版本。'
[[ $domain =~ ^[A-Za-z0-9.-]+$ && $domain == *.* && ${#domain} -le 253 ]] || die '请使用 --domain 指定有效的域名。'
[[ ! $domain =~ ^[0-9.]+$ ]] || die '请使用域名，不支持直接使用 IP 地址申请证书。'
IFS='.' read -r -a labels <<< "$domain"
for label in "${labels[@]}"; do
  [[ $label =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$ && ${#label} -le 63 ]] || die '域名格式无效。'
done
[[ $domain != *. ]] || die '域名不能以点结尾。'
domain=${domain,,}
[[ $email =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]] || die '请使用 --email 指定证书到期通知邮箱。'
command -v systemctl >/dev/null || die '需要使用 systemd 管理服务。'
command -v flock >/dev/null || die '需要 flock 命令。'
if [[ ${KEFUTAI_DEPLOY_LOCKED:-} != 1 ]]; then
  flock -n -o -E 75 /run/lock/kefutai-deploy.lock env KEFUTAI_DEPLOY_LOCKED=1 bash "$0" "${original_args[@]}" || {
    status=$?
    if ((status == 75)); then die '另一个部署正在运行。'; fi
    exit "$status"
  }
  exit 0
fi

app=/var/www/kefutai
state=/etc/kefutai
credentials=$state/credentials
site=/etc/nginx/sites-available/kefutai
enabled=/etc/nginx/sites-enabled/kefutai
repo=https://github.com/anxin6678/kefutai.git
marker='# Managed by kefutai deploy-debian.sh'
pool_marker='; Managed by kefutai deploy-debian.sh'

[[ ! -L $state && ( ! -e $state || -d $state ) ]] || die "$state 不是可用的目录。"
if [[ -d $state && ! -e $state/domain && -n $(find "$state" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
  die "$state 已存在其他文件，不会覆盖。"
fi
if [[ -e $state/domain ]]; then
  [[ $(<"$state/domain") == "$domain" ]] || die "此安装已绑定其他域名；请先手动规划域名迁移。"
elif [[ -e $credentials || -e $state/provisioned ]]; then
  die '部署状态不完整，请检查 /etc/kefutai，不会覆盖现有数据。'
fi
if [[ -e $site || -L $site ]]; then
  if [[ ! -f $site || -L $site ]] || ! grep -Fxq "$marker" "$site"; then
    die "$site 已存在且不由本脚本管理。"
  fi
fi
if [[ -e $enabled || -L $enabled ]]; then
  [[ -L $enabled && $(readlink "$enabled") == "$site" ]] || die "$enabled 已存在且不指向本脚本的配置。"
fi
if [[ -e $app || -L $app ]]; then
  [[ -d $app/.git && ! -L $app ]] || die "$app 已存在且不是本脚本使用的 Git 仓库。"
  [[ $(git -C "$app" remote get-url origin) == "$repo" ]] || die "$app 的 origin 与预期仓库不符。"
  [[ $(git -C "$app" branch --show-current) == "$branch" ]] || die "$app 的分支不是 $branch。"
  [[ -z $(git -C "$app" status --porcelain --untracked-files=normal) ]] || die "$app 有未提交的文件，请先备份并处理。"
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates git curl openssl nginx mariadb-server php-cli php-fpm php-mysql php-mbstring php-xml composer certbot
git check-ref-format --branch "$branch" >/dev/null || die '分支名无效。'
php_version=$(php -r 'echo PHP_MAJOR_VERSION, ".", PHP_MINOR_VERSION;')
command -v "php-fpm$php_version" >/dev/null || die "找不到与 PHP $php_version 对应的 PHP-FPM。"
pool="/etc/php/$php_version/fpm/pool.d/kefutai.conf"
if [[ -e $pool || -L $pool ]]; then
  if [[ ! -f $pool || -L $pool ]] || ! grep -Fxq "$pool_marker" "$pool"; then
    die "$pool 已存在且不由本脚本管理。"
  fi
fi
systemctl enable --now mariadb "php$php_version-fpm" nginx

install -d -o root -g root -m 700 "$state"
if [[ ! -e $state/domain ]]; then
  printf '%s\n' "$domain" > "$state/domain"
  chmod 600 "$state/domain"
fi
if [[ ! -e $credentials ]]; then
  existing=$(mariadb --batch --skip-column-names -e "SELECT (SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='kefutai') + (SELECT COUNT(*) FROM mysql.user WHERE User='kefutai' AND Host='127.0.0.1');")
  [[ $existing == 0 ]] || die '数据库或数据库账号已存在，但没有本脚本的凭据；不会接管已有数据。'
  db_password=$(openssl rand -hex 32)
  admin_password=$(openssl rand -hex 32)
  (umask 077; printf 'DB_PASSWORD=%s\nADMIN_PASSWORD=%s\n' "$db_password" "$admin_password" > "$credentials")
fi
[[ -f $credentials && ! -L $credentials ]] || die '凭据文件无效。'
chmod 600 "$credentials"
db_password=$(sed -n 's/^DB_PASSWORD=//p' "$credentials")
admin_password=$(sed -n 's/^ADMIN_PASSWORD=//p' "$credentials")
[[ $db_password =~ ^[a-f0-9]{64}$ && $admin_password =~ ^[a-f0-9]{64}$ ]] || die '凭据文件格式无效。'
existing=$(mariadb --batch --skip-column-names -e "SELECT (SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='kefutai') + (SELECT COUNT(*) FROM mysql.user WHERE User='kefutai' AND Host='127.0.0.1');")
if [[ -e $state/provisioned && $existing != 2 ]]; then
  die '已有部署的数据库或账号缺失；不会创建空数据库，请先恢复备份。'
fi
mariadb <<SQL
CREATE DATABASE IF NOT EXISTS kefutai CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'kefutai'@'127.0.0.1' IDENTIFIED BY '$db_password';
GRANT ALL PRIVILEGES ON kefutai.* TO 'kefutai'@'127.0.0.1';
SQL
(umask 077; printf '[client]\nuser=kefutai\npassword=%s\nhost=127.0.0.1\nprotocol=tcp\n' "$db_password" > "$state/mysql-client.cnf")
mariadb --defaults-extra-file="$state/mysql-client.cnf" --batch --skip-column-names kefutai -e 'SELECT 1' >/dev/null || die '数据库凭据验证失败，不会修改现有密码。'
touch "$state/provisioned"
chmod 600 "$state/provisioned"

if [[ ! -e $app ]]; then
  git clone --branch "$branch" --single-branch "$repo" "$app"
else
  git -C "$app" pull --ff-only origin "$branch"
fi
COMPOSER_ALLOW_SUPERUSER=1 composer install --working-dir="$app" --no-dev --no-interaction --prefer-dist --optimize-autoloader --no-scripts --no-plugins

tmp=$(mktemp -d /run/kefutai-deploy.XXXXXXXX)
nginx_touched=0
pool_touched=0
had_site=0
had_enabled=0
had_pool=0
[[ ! -e $site ]] || { cp -p "$site" "$tmp/site.old"; had_site=1; }
[[ ! -L $enabled ]] || had_enabled=1
[[ ! -e $pool ]] || { cp -p "$pool" "$tmp/pool.old"; had_pool=1; }
cleanup() {
  local status=$?
  trap - EXIT
  if ((status != 0)); then
    if ((nginx_touched)); then
      if ((had_site)); then cp -p "$tmp/site.old" "$site"; else rm -f "$site"; fi
      if ((!had_enabled)); then rm -f "$enabled"; fi
      if nginx -t >/dev/null 2>&1; then systemctl reload nginx || true; fi
    fi
    if ((pool_touched)); then
      if ((had_pool)); then cp -p "$tmp/pool.old" "$pool"; else rm -f "$pool"; fi
      if "php-fpm$php_version" -t >/dev/null 2>&1; then systemctl restart "php$php_version-fpm" || true; fi
    fi
    printf '部署未完成；已尝试恢复原有服务配置。数据库和凭据保留，可修复问题后重新运行。\n' >&2
  fi
  rm -f "$tmp/site.old" "$tmp/pool.old" "$tmp/site.new" "$tmp/pool.new"
  rmdir "$tmp"
}
trap cleanup EXIT

cat > "$tmp/pool.new" <<EOF
$pool_marker
[kefutai]
user = www-data
group = www-data
listen = /run/php/kefutai.sock
listen.owner = www-data
listen.group = www-data
pm = dynamic
pm.max_children = 20
pm.start_servers = 2
pm.min_spare_servers = 1
pm.max_spare_servers = 4
clear_env = yes
env[ADMIN_PASSWORD] = "$admin_password"
env[DB_DSN] = "mysql:host=127.0.0.1;dbname=kefutai;charset=utf8mb4"
env[DB_USER] = "kefutai"
env[DB_PASSWORD] = "$db_password"
EOF
pool_touched=1
install -o root -g root -m 600 "$tmp/pool.new" "$pool"
"php-fpm$php_version" -t
systemctl restart "php$php_version-fpm"

if ((!had_site)); then
  cat > "$tmp/site.new" <<EOF
$marker
server {
    listen 80;
    server_name $domain;
    location ^~ /.well-known/acme-challenge/ { root $app/public; }
    location / { return 404; }
}
EOF
  nginx_touched=1
  install -m 644 "$tmp/site.new" "$site"
  if ((!had_enabled)); then ln -s "$site" "$enabled"; fi
  nginx -t
  systemctl reload nginx
fi
certbot certonly --webroot -w "$app/public" -d "$domain" --non-interactive --agree-tos --email "$email" --keep-until-expiring
systemctl enable --now certbot.timer

cat > "$tmp/site.new" <<EOF
$marker
server {
    listen 80;
    server_name $domain;
    location ^~ /.well-known/acme-challenge/ { root $app/public; }
    location / { return 301 https://$domain\$request_uri; }
}
server {
    listen 443 ssl;
    server_name $domain;
    ssl_certificate /etc/letsencrypt/live/$domain/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$domain/privkey.pem;
    root $app/public;
    index index.php;
    location / { try_files \$uri \$uri/ /index.php?\$query_string; }
    location /api/ {
        client_max_body_size 11m;
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME \$document_root/index.php;
        fastcgi_param SCRIPT_NAME /index.php;
        fastcgi_pass unix:/run/php/kefutai.sock;
        fastcgi_buffering off;
        fastcgi_read_timeout 1h;
    }
    location = /index.php {
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME \$document_root/index.php;
        fastcgi_param SCRIPT_NAME /index.php;
        fastcgi_pass unix:/run/php/kefutai.sock;
    }
    location ~ \\.php$ { return 404; }
    location ~ /\\.(?!well-known) { deny all; }
}
EOF
nginx_touched=1
install -m 644 "$tmp/site.new" "$site"
if ((!had_enabled)); then [[ -L $enabled ]] || ln -s "$site" "$enabled"; fi
nginx -t
systemctl reload nginx
curl --fail --silent --show-error --retry 5 --retry-connrefused --retry-delay 1 --max-time 10 --noproxy '*' --resolve "$domain:443:127.0.0.1" "https://$domain/api/config" >/dev/null
printf '部署成功： https://%s/  后台： https://%s/admin\n' "$domain" "$domain"
printf '后台密码保存在 root 专用文件 %s（ADMIN_PASSWORD）。\n' "$credentials"
