<?php
declare(strict_types=1);

const SESSION_ID_PATTERN = '/^[a-f0-9]{64}$/';
const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
const MEDIA_SESSION_MAX_BYTES = 50 * 1024 * 1024;
const AVATAR_MAX_BYTES = 512 * 1024;

$root = dirname(__DIR__);
$databaseDsn = getenv('DB_DSN') ?: 'mysql:host=127.0.0.1;dbname=kefutai;charset=utf8mb4';
$databaseUser = getenv('DB_USER') ?: '';
$databasePassword = getenv('DB_PASSWORD') ?: '';
$adminPassword = getenv('ADMIN_PASSWORD') ?: '';
$db = null;
$pdo = null;

$autoload = $root . '/vendor/autoload.php';
if (is_file($autoload)) {
    require $autoload;
}

if (strlen($adminPassword) < 12) {
    http_response_code(500);
    header('Content-Type: text/plain; charset=utf-8');
    exit("请设置至少 12 个字符的 ADMIN_PASSWORD 环境变量。\n");
}

function defaults(): array
{
    return [
        'config' => [
            'title' => '丰收云客服',
            'tag' => '客服中心',
            'status' => '客服在线',
            'badge' => '官方客服',
            'welcome' => '您好，请问有什么可以帮您？',
            'notice' => '',
            'avatar' => '',
            'linkMode' => 'jump',
        ],
        'quick' => [],
        'auto' => ['enabled' => false, 'fallback' => false, 'cooldown' => 20, 'defaults' => [''], 'rules' => []],
        'groups' => [],
        'announcements' => [],
        'sessions' => [],
        'counter' => [],
        'lastAuto' => [],
        'tokens' => [],
        'failedLogins' => 0,
        'loginBlockedUntil' => 0,
    ];
}

function database(): PDO
{
    global $databaseDsn, $databasePassword, $databaseUser, $db, $pdo, $root;
    if ($pdo instanceof PDO) {
        return $pdo;
    }
    $driver = strtolower((string) strtok($databaseDsn, ':'));
    if (!in_array($driver, ['mysql', 'sqlite'], true) || !in_array($driver, PDO::getAvailableDrivers(), true)) {
        throw new RuntimeException('数据库驱动不可用，请检查 DB_DSN 及 PHP PDO 扩展。');
    }
    if ($driver === 'sqlite') {
        $databaseFile = substr($databaseDsn, strlen('sqlite:'));
        $dir = dirname($databaseFile);
        if (!is_dir($dir) && !mkdir($dir, 0770, true) && !is_dir($dir)) {
            throw new RuntimeException('无法创建数据库目录。');
        }
    }
    $pdo = new PDO($databaseDsn, $databaseUser ?: null, $databasePassword ?: null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_TIMEOUT => 10,
        PDO::ATTR_EMULATE_PREPARES => false,
    ]);
    if ($driver === 'sqlite') {
        $pdo->exec('PRAGMA foreign_keys = ON');
        $pdo->exec('PRAGMA journal_mode = WAL');
        $pdo->exec('PRAGMA busy_timeout = 10000');
        $pdo->exec('CREATE TABLE IF NOT EXISTS app_settings (setting_key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        $pdo->exec('CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            group_name TEXT NOT NULL DEFAULT \'\',
            created INTEGER NOT NULL,
            updated INTEGER NOT NULL,
            unread INTEGER NOT NULL DEFAULT 0,
            ended INTEGER NOT NULL DEFAULT 0
        )');
        $pdo->exec('CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            sender TEXT NOT NULL,
            text TEXT NOT NULL,
            created INTEGER NOT NULL,
            UNIQUE(session_id, position)
        )');
        $pdo->exec('CREATE TABLE IF NOT EXISTS presence (
            session_id TEXT PRIMARY KEY,
            expires_at INTEGER NOT NULL
        )');
        $pdo->exec('CREATE TABLE IF NOT EXISTS media (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            mime TEXT NOT NULL,
            content BLOB NOT NULL,
            UNIQUE(session_id, position)
        )');
        $pdo->exec("INSERT OR IGNORE INTO app_settings (setting_key, value) VALUES ('__write_lock', '1')");
    } else {
        $pdo->exec("CREATE TABLE IF NOT EXISTS app_settings (
            setting_key VARCHAR(100) PRIMARY KEY,
            value LONGTEXT NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
        $pdo->exec("CREATE TABLE IF NOT EXISTS sessions (
            id VARCHAR(64) PRIMARY KEY,
            name VARCHAR(100) NOT NULL,
            group_name TEXT NOT NULL,
            created BIGINT NOT NULL,
            updated BIGINT NOT NULL,
            unread INT NOT NULL DEFAULT 0,
            ended TINYINT(1) NOT NULL DEFAULT 0
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
        $pdo->exec("CREATE TABLE IF NOT EXISTS messages (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
            session_id VARCHAR(64) NOT NULL,
            position INT NOT NULL,
            sender VARCHAR(20) NOT NULL,
            text TEXT NOT NULL,
            created BIGINT NOT NULL,
            UNIQUE KEY messages_session_position (session_id, position),
            CONSTRAINT messages_session_fk FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
        $pdo->exec("CREATE TABLE IF NOT EXISTS presence (
            session_id VARCHAR(64) PRIMARY KEY,
            expires_at BIGINT NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
        $pdo->exec("CREATE TABLE IF NOT EXISTS media (
            id VARCHAR(64) PRIMARY KEY,
            session_id VARCHAR(64) NOT NULL,
            position INT NOT NULL,
            mime VARCHAR(100) NOT NULL,
            content MEDIUMBLOB NOT NULL,
            UNIQUE KEY media_session_position (session_id, position),
            CONSTRAINT media_session_fk FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
        $pdo->exec("INSERT IGNORE INTO app_settings (setting_key, value) VALUES ('__write_lock', '1')");
    }

    $settingsCount = (int) $pdo->query("SELECT COUNT(*) FROM app_settings WHERE setting_key <> '__write_lock'")->fetchColumn();
    if ($settingsCount === 0) {
        $legacyFile = getenv('LEGACY_DATA_FILE') ?: $root . '/data/data.json';
        if ($legacyFile !== '' && is_file($legacyFile)) {
            $contents = file_get_contents($legacyFile);
            if ($contents === false) {
                throw new RuntimeException('无法读取旧版 JSON 数据文件。');
            }
            $saved = json_decode($contents, true, 512, JSON_THROW_ON_ERROR);
            if (!is_array($saved)) {
                throw new RuntimeException('旧版 JSON 数据文件格式无效。');
            }
            $db = array_merge(defaults(), $saved);
            $pdo->beginTransaction();
            saveDb();
            if (isset($saved['avatarData'])) {
                if (!is_string($saved['avatarData']) || !validAvatar($saved['avatarData'])) {
                    throw new RuntimeException('旧版头像数据格式无效。');
                }
                saveAvatar($saved['avatarData']);
            }
            if (isset($saved['media']) && !is_array($saved['media'])) {
                throw new RuntimeException('旧版媒体数据格式无效。');
            }
            foreach (($saved['media'] ?? []) as $media) {
                if (!is_array($media)) {
                    throw new RuntimeException('旧版媒体数据格式无效。');
                }
                $bytes = is_string($media['content'] ?? null) ? base64_decode($media['content'], true) : false;
                $sid = $media['session_id'] ?? '';
                $position = $media['position'] ?? null;
                $mime = $media['mime'] ?? '';
                if (!is_string($media['id'] ?? null) || !preg_match(SESSION_ID_PATTERN, $media['id'])
                    || !is_string($sid) || !isset($db['sessions'][$sid]) || !is_int($position)
                    || !isset($db['sessions'][$sid]['messages'][$position]) || $bytes === false
                    || $bytes === '' || strlen($bytes) > MEDIA_MAX_BYTES || mediaMime($bytes) !== $mime) {
                    throw new RuntimeException('旧版媒体数据格式无效。');
                }
                insertMedia($media['id'], $sid, $position, $mime, $bytes);
            }
            $pdo->commit();
        }
    }
    return $pdo;
}

function loadDb(): array
{
    $pdo = database();
    $db = defaults();
    $settings = $pdo->query("SELECT setting_key, value FROM app_settings WHERE setting_key <> '__avatar'")->fetchAll();
    foreach ($settings as $setting) {
        if ($setting['setting_key'] !== '__write_lock') {
            $db[$setting['setting_key']] = json_decode($setting['value'], true, 512, JSON_THROW_ON_ERROR);
        }
    }
    $sessions = $pdo->query('SELECT id, name, group_name, created, updated, unread, ended FROM sessions ORDER BY updated DESC')->fetchAll();
    foreach ($sessions as $row) {
        $sid = $row['id'];
        $db['sessions'][$sid] = [
            'id' => $sid,
            'name' => $row['name'],
            'group' => $row['group_name'],
            'created' => (int) $row['created'],
            'updated' => (int) $row['updated'],
            'unread' => (int) $row['unread'],
            'ended' => (bool) $row['ended'],
            'messages' => [],
        ];
    }
    foreach ($pdo->query('SELECT messages.session_id, messages.sender, messages.text, messages.created, media.id AS media_id, media.mime AS media_mime
        FROM messages LEFT JOIN media ON media.session_id = messages.session_id AND media.position = messages.position
        ORDER BY messages.session_id, messages.position') as $row) {
        if (isset($db['sessions'][$row['session_id']])) {
            $message = [
                'from' => $row['sender'],
                'text' => $row['text'],
                't' => (int) $row['created'],
            ];
            if ($row['media_id'] !== null) {
                $message['media'] = ['id' => $row['media_id'], 'kind' => str_starts_with($row['media_mime'], 'image/') ? 'image' : 'video'];
            }
            $db['sessions'][$row['session_id']]['messages'][] = $message;
        }
    }
    return $db;
}

function saveDb(): void
{
    global $db;
    $pdo = database();
    $settings = [
        'config' => $db['config'],
        'quick' => $db['quick'],
        'auto' => $db['auto'],
        'groups' => $db['groups'],
        'announcements' => $db['announcements'],
        'counter' => $db['counter'],
        'lastAuto' => $db['lastAuto'],
        'tokens' => $db['tokens'],
        'failedLogins' => $db['failedLogins'],
        'loginBlockedUntil' => $db['loginBlockedUntil'],
    ];
    $driver = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME);
    $settingSql = $driver === 'mysql'
        ? 'INSERT INTO app_settings (setting_key, value) VALUES (:key, :value)
            ON DUPLICATE KEY UPDATE value = VALUES(value)'
        : 'INSERT INTO app_settings (setting_key, value) VALUES (:key, :value)
            ON CONFLICT(setting_key) DO UPDATE SET value = excluded.value';
    $settingStatement = $pdo->prepare($settingSql);
    foreach ($settings as $key => $value) {
        $settingStatement->execute([
            ':key' => $key,
            ':value' => json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR),
        ]);
    }

    $existingIds = $pdo->query('SELECT id FROM sessions')->fetchAll(PDO::FETCH_COLUMN);
    $deleteSession = $pdo->prepare('DELETE FROM sessions WHERE id = ?');
    foreach ($existingIds as $id) {
        if (!isset($db['sessions'][$id])) {
            $deleteSession->execute([$id]);
        }
    }

    $sessionSql = $driver === 'mysql'
        ? 'INSERT INTO sessions (id, name, group_name, created, updated, unread, ended)
            VALUES (:id, :name, :group_name, :created, :updated, :unread, :ended)
            ON DUPLICATE KEY UPDATE name = VALUES(name), group_name = VALUES(group_name),
            created = VALUES(created), updated = VALUES(updated), unread = VALUES(unread), ended = VALUES(ended)'
        : 'INSERT INTO sessions (id, name, group_name, created, updated, unread, ended)
            VALUES (:id, :name, :group_name, :created, :updated, :unread, :ended)
            ON CONFLICT(id) DO UPDATE SET name = excluded.name, group_name = excluded.group_name,
            created = excluded.created, updated = excluded.updated, unread = excluded.unread, ended = excluded.ended';
    $sessionStatement = $pdo->prepare($sessionSql);
    $deleteExtraMessages = $pdo->prepare('DELETE FROM messages WHERE session_id = ? AND position >= ?');
    $messageSql = $driver === 'mysql'
        ? 'INSERT INTO messages (session_id, position, sender, text, created)
            VALUES (:session_id, :position, :sender, :text, :created)
            ON DUPLICATE KEY UPDATE sender = VALUES(sender), text = VALUES(text), created = VALUES(created)'
        : 'INSERT INTO messages (session_id, position, sender, text, created)
            VALUES (:session_id, :position, :sender, :text, :created)
            ON CONFLICT(session_id, position) DO UPDATE SET sender = excluded.sender, text = excluded.text, created = excluded.created';
    $messageStatement = $pdo->prepare($messageSql);
    foreach ($db['sessions'] as $sid => $session) {
        $sessionStatement->execute([
            ':id' => $sid,
            ':name' => $session['name'],
            ':group_name' => $session['group'],
            ':created' => $session['created'],
            ':updated' => $session['updated'],
            ':unread' => $session['unread'],
            ':ended' => (int) $session['ended'],
        ]);
        $messages = $session['messages'] ?? [];
        $deleteExtraMessages->execute([$sid, count($messages)]);
        foreach ($messages as $position => $message) {
            $messageStatement->execute([
                ':session_id' => $sid,
                ':position' => $position,
                ':sender' => $message['from'],
                ':text' => $message['text'],
                ':created' => $message['t'],
            ]);
        }
    }
}

function beginDbRequest(): void
{
    global $db;
    $pdo = database();
    if ($pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql') {
        $pdo->beginTransaction();
        $pdo->query("SELECT value FROM app_settings WHERE setting_key = '__write_lock' FOR UPDATE")->fetchColumn();
    } else {
        $pdo->exec('BEGIN IMMEDIATE');
    }
    $db = loadDb();
}

function endDbRequest(): void
{
    global $pdo;
    if ($pdo instanceof PDO && $pdo->inTransaction()) {
        $pdo->commit();
    }
}

function rollbackDbRequest(): void
{
    global $pdo;
    if ($pdo instanceof PDO && $pdo->inTransaction()) {
        $pdo->rollBack();
    }
}

register_shutdown_function('endDbRequest');

function jsonResponse(int $status, mixed $value): never
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
    exit;
}

function readJsonBody(): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false || strlen($raw) > 1_000_000) {
        jsonResponse(413, ['error' => 'request too large']);
    }
    try {
        $value = $raw === '' ? [] : json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
    } catch (JsonException) {
        jsonResponse(400, ['error' => 'invalid JSON']);
    }
    if (!is_array($value)) {
        jsonResponse(400, ['error' => 'JSON object or array required']);
    }
    return $value;
}

function mediaMime(string $bytes): ?string
{
    $mime = (new finfo(FILEINFO_MIME_TYPE))->buffer($bytes);
    return in_array($mime, ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime'], true) ? $mime : null;
}

function validAvatar(string $encoded): bool
{
    $bytes = base64_decode($encoded, true);
    if ($bytes === false || $bytes === '' || strlen($bytes) > AVATAR_MAX_BYTES) {
        return false;
    }
    $mime = mediaMime($bytes);
    $image = @getimagesizefromstring($bytes);
    return in_array($mime, ['image/jpeg', 'image/png', 'image/gif', 'image/webp'], true)
        && is_array($image) && ($image['mime'] ?? '') === $mime;
}

function saveAvatar(string $encoded): void
{
    $pdo = database();
    $sql = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql'
        ? "INSERT INTO app_settings (setting_key, value) VALUES ('__avatar', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)"
        : "INSERT INTO app_settings (setting_key, value) VALUES ('__avatar', ?) ON CONFLICT(setting_key) DO UPDATE SET value = excluded.value";
    $pdo->prepare($sql)->execute([json_encode($encoded, JSON_THROW_ON_ERROR)]);
}

function serveAvatar(): never
{
    $encoded = database()->query("SELECT value FROM app_settings WHERE setting_key = '__avatar'")->fetchColumn();
    if ($encoded === false) {
        http_response_code(404);
        exit;
    }
    $bytes = base64_decode(json_decode($encoded, true, 512, JSON_THROW_ON_ERROR), true);
    if ($bytes === false || !($mime = mediaMime($bytes)) || !str_starts_with($mime, 'image/')) {
        throw new RuntimeException('头像数据无效。');
    }
    header('Content-Type: ' . $mime);
    header('Cache-Control: no-store');
    header('Content-Length: ' . strlen($bytes));
    echo $bytes;
    exit;
}

function insertMedia(string $id, string $sid, int $position, string $mime, string $bytes): void
{
    $statement = database()->prepare('INSERT INTO media (id, session_id, position, mime, content) VALUES (?, ?, ?, ?, ?)');
    $statement->bindValue(1, $id);
    $statement->bindValue(2, $sid);
    $statement->bindValue(3, $position, PDO::PARAM_INT);
    $statement->bindValue(4, $mime);
    $statement->bindValue(5, $bytes, PDO::PARAM_LOB);
    $statement->execute();
}

function sendMedia(string $sid, string $from): never
{
    global $db;
    if (!preg_match(SESSION_ID_PATTERN, $sid) || !isset($db['sessions'][$sid])) {
        jsonResponse(404, ['error' => '会话不存在']);
    }
    if (!str_starts_with(strtolower($_SERVER['CONTENT_TYPE'] ?? ''), 'application/octet-stream')) {
        jsonResponse(415, ['error' => '媒体上传类型无效']);
    }
    if ((int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > MEDIA_MAX_BYTES) {
        jsonResponse(413, ['error' => '文件不能超过 10 MB']);
    }
    $input = fopen('php://input', 'rb');
    if ($input === false) {
        throw new RuntimeException('无法读取媒体上传内容。');
    }
    $bytes = stream_get_contents($input, MEDIA_MAX_BYTES + 1);
    fclose($input);
    if ($bytes === false) {
        throw new RuntimeException('无法读取媒体上传内容。');
    }
    if (strlen($bytes) > MEDIA_MAX_BYTES) {
        jsonResponse(413, ['error' => '文件不能超过 10 MB']);
    }
    $mime = mediaMime($bytes);
    if ($mime === null) {
        jsonResponse(415, ['error' => '仅支持 JPEG、PNG、GIF、WebP 图片及 MP4、WebM、MOV 视频']);
    }
    $total = database()->prepare('SELECT COALESCE(SUM(LENGTH(content)), 0) FROM media WHERE session_id = ?');
    $total->execute([$sid]);
    if ((int) $total->fetchColumn() + strlen($bytes) > MEDIA_SESSION_MAX_BYTES) {
        jsonResponse(413, ['error' => '此会话的媒体文件已达到 50 MB 上限']);
    }
    $session = $db['sessions'][$sid];
    if ($from === 'visitor') {
        $session['ended'] = false;
    } else {
        $session['unread'] = 0;
    }
    $id = bin2hex(random_bytes(32));
    insertMedia($id, $sid, count($session['messages']), $mime, $bytes);
    addMessage($session, $from, str_starts_with($mime, 'image/') ? '[图片]' : '[视频]');
    jsonResponse(200, ['ok' => true]);
}

function serveMedia(string $id): never
{
    $statement = database()->prepare('SELECT session_id, mime, content FROM media WHERE id = ?');
    $statement->execute([$id]);
    $media = $statement->fetch();
    $sid = $_GET['sid'] ?? '';
    if (!$media || (adminToken() === null && (!is_string($sid) || !hash_equals($media['session_id'], $sid)))) {
        jsonResponse(404, ['error' => 'not found']);
    }
    $bytes = is_resource($media['content']) ? stream_get_contents($media['content']) : $media['content'];
    if (!is_string($bytes)) {
        throw new RuntimeException('无法读取媒体内容。');
    }
    endDbRequest();
    $size = strlen($bytes);
    $start = 0;
    $end = $size - 1;
    $range = $_SERVER['HTTP_RANGE'] ?? '';
    if ($range !== '') {
        if (!preg_match('/^bytes=(\d*)-(\d*)$/', $range, $matches) || ($matches[1] === '' && $matches[2] === '')) {
            header("Content-Range: bytes */$size");
            http_response_code(416);
            exit;
        }
        if ($matches[1] === '') {
            $length = (int) $matches[2];
            $start = max(0, $size - $length);
        } else {
            $start = (int) $matches[1];
            if ($matches[2] !== '') {
                $end = min($end, (int) $matches[2]);
            }
        }
        if ($start >= $size || $start > $end) {
            header("Content-Range: bytes */$size");
            http_response_code(416);
            exit;
        }
        http_response_code(206);
        header("Content-Range: bytes $start-$end/$size");
    }
    header('Content-Type: ' . $media['mime']);
    header('Cache-Control: private, no-store');
    header('Accept-Ranges: bytes');
    header('Content-Length: ' . ($end - $start + 1));
    echo substr($bytes, $start, $end - $start + 1);
    exit;
}

function nowMs(): int
{
    return (int) floor(microtime(true) * 1000);
}

function presenceMap(): array
{
    $pdo = database();
    $pdo->prepare('DELETE FROM presence WHERE expires_at < ?')->execute([time()]);
    return $pdo->query('SELECT session_id, expires_at FROM presence')->fetchAll(PDO::FETCH_KEY_PAIR);
}

function updatePresence(string $sid, bool $online): void
{
    if ($online) {
        $sql = database()->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql'
            ? 'INSERT INTO presence (session_id, expires_at) VALUES (?, ?)
                ON DUPLICATE KEY UPDATE expires_at = VALUES(expires_at)'
            : 'INSERT INTO presence (session_id, expires_at) VALUES (?, ?)
                ON CONFLICT(session_id) DO UPDATE SET expires_at = excluded.expires_at';
        $statement = database()->prepare($sql);
        $statement->execute([$sid, time() + 30]);
    } else {
        database()->prepare('DELETE FROM presence WHERE session_id = ?')->execute([$sid]);
    }
}

function isOnline(string $sid): bool
{
    $presence = presenceMap();
    return isset($presence[$sid]) && (int) $presence[$sid] >= time();
}

function sessionSummary(array $session): array
{
    $messages = $session['messages'] ?? [];
    return [
        'id' => $session['id'],
        'name' => $session['name'],
        'group' => $session['group'],
        'updated' => $session['updated'],
        'unread' => $session['unread'],
        'ended' => $session['ended'],
        'online' => isOnline($session['id']),
        'last' => $messages === [] ? null : $messages[count($messages) - 1],
    ];
}

function newSession(string $sid): array
{
    global $db;
    $key = date('n') . '/' . date('d');
    $db['counter'][$key] = ($db['counter'][$key] ?? 0) + 1;
    $time = nowMs();
    $session = [
        'id' => $sid,
        'name' => $key . '---' . str_pad((string) $db['counter'][$key], 4, '0', STR_PAD_LEFT),
        'group' => '',
        'created' => $time,
        'updated' => $time,
        'unread' => 0,
        'ended' => false,
        'messages' => [],
    ];
    if ($db['config']['welcome']) {
        $session['messages'][] = ['from' => 'agent', 'text' => $db['config']['welcome'], 't' => $time];
    }
    $db['sessions'][$sid] = $session;
    saveDb();
    return $session;
}

function addMessage(array &$session, string $from, string $text): array
{
    global $db;
    $message = ['from' => $from, 'text' => $text, 't' => nowMs()];
    $session['messages'][] = $message;
    $session['updated'] = $message['t'];
    if ($from === 'visitor') {
        $session['unread']++;
    }
    $db['sessions'][$session['id']] = $session;
    saveDb();
    return $message;
}

function autoReply(array &$session, string $text): void
{
    global $db;
    $auto = $db['auto'];
    if (empty($auto['enabled'])) {
        return;
    }
    $now = time();
    $last = $db['lastAuto'][$session['id']] ?? 0;
    if ($now - $last < (int) ($auto['cooldown'] ?? 0)) {
        return;
    }
    $replies = null;
    foreach (($auto['rules'] ?? []) as $rule) {
        if (!empty($rule['kw']) && str_contains($text, $rule['kw'])) {
            $replies = $rule['replies'] ?? [$rule['reply'] ?? ''];
            break;
        }
    }
    if ($replies === null && !empty($auto['fallback'])) {
        $replies = $auto['defaults'] ?? [];
    }
    $replies = array_values(array_filter($replies ?? [], static fn($reply) => (string) $reply !== ''));
    if ($replies === []) {
        return;
    }
    $db['lastAuto'][$session['id']] = $now;
    foreach ($replies as $reply) {
        addMessage($session, 'agent', (string) $reply);
    }
}

function sse(string $event, mixed $data): void
{
    echo 'event: ' . $event . "\ndata: " . json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR) . "\n\n";
    @ob_flush();
    flush();
}

function startSse(): void
{
    set_time_limit(0);
    ini_set('output_buffering', 'off');
    ini_set('zlib.output_compression', '0');
    while (ob_get_level() > 0) {
        ob_end_flush();
    }
    header('Content-Type: text/event-stream; charset=utf-8');
    header('Cache-Control: no-cache, no-transform');
    header('X-Accel-Buffering: no');
    header('Connection: keep-alive');
    echo ": connected\n\n";
    flush();
}

function visitorEvents(string $sid): never
{
    global $db;
    beginDbRequest();
    $session = $db['sessions'][$sid] ?? newSession($sid);
    $config = $db['config'];
    endDbRequest();
    updatePresence($sid, true);
    startSse();
    sse('init', ['messages' => $session['messages'], 'config' => $config]);
    $messageCount = count($session['messages']);
    $lastPing = time();
    $lastPresence = time();
    while (!connection_aborted()) {
        sleep(1);
        $current = loadDb();
        $session = $current['sessions'][$sid] ?? null;
        if ($session === null) {
            sse('deleted', new stdClass());
            break;
        }
        if (count($session['messages']) > $messageCount) {
            foreach (array_slice($session['messages'], $messageCount) as $message) {
                sse('message', $message);
            }
            $messageCount = count($session['messages']);
        }
        if ($current['config'] !== $config) {
            $config = $current['config'];
            sse('config', $config);
        }
        if (time() - $lastPresence >= 10) {
            updatePresence($sid, true);
            $lastPresence = time();
        }
        if (time() - $lastPing >= 25) {
            echo ": ping\n\n";
            flush();
            $lastPing = time();
        }
    }
    updatePresence($sid, false);
    exit;
}

function adminEvents(): never
{
    global $db;
    $previous = [];
    foreach ($db['sessions'] as $sid => $session) {
        $previous[$sid] = ['count' => count($session['messages']), 'summary' => sessionSummary($session)];
    }
    startSse();
    $lastPing = time();
    while (!connection_aborted()) {
        sleep(1);
        $current = loadDb();
        presenceMap();
        foreach ($previous as $sid => $_) {
            if (!isset($current['sessions'][$sid])) {
                sse('deleted', ['sid' => $sid]);
                unset($previous[$sid]);
            }
        }
        foreach ($current['sessions'] as $sid => $session) {
            $summary = sessionSummary($session);
            $count = count($session['messages']);
            if (!isset($previous[$sid])) {
                sse('presence', $summary);
                $previous[$sid] = ['count' => 0, 'summary' => $summary];
            }
            if ($count > $previous[$sid]['count']) {
                for ($i = $previous[$sid]['count']; $i < $count; $i++) {
                    sse('message', ['sid' => $sid, 'message' => $session['messages'][$i], 'position' => $i, 'session' => $summary]);
                }
            }
            if ($summary !== $previous[$sid]['summary']) {
                sse('presence', $summary);
            }
            $previous[$sid] = ['count' => $count, 'summary' => $summary];
        }
        if (time() - $lastPing >= 25) {
            echo ": ping\n\n";
            flush();
            $lastPing = time();
        }
    }
    exit;
}

function adminToken(): ?string
{
    global $db;
    $cookies = [];
    foreach (explode(';', $_SERVER['HTTP_COOKIE'] ?? '') as $part) {
        $pair = explode('=', trim($part), 2);
        if (count($pair) === 2) {
            $cookies[$pair[0]] = $pair[1];
        }
    }
    $raw = $cookies['kf_admin'] ?? '';
    $hash = hash('sha256', $raw);
    return isset($db['tokens'][$hash]) && $db['tokens'][$hash] >= time() ? $hash : null;
}

function validateOrigin(): void
{
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    if ($origin === '') {
        return;
    }
    $originHost = parse_url($origin, PHP_URL_HOST);
    $originPort = parse_url($origin, PHP_URL_PORT);
    $originScheme = parse_url($origin, PHP_URL_SCHEME);
    $originAuthority = $originHost . ($originPort ? ':' . $originPort : '');
    $requestHost = $_SERVER['HTTP_HOST'] ?? '';
    if (!is_string($originHost) || !in_array($originScheme, ['http', 'https'], true) || strcasecmp($originAuthority, $requestHost) !== 0) {
        jsonResponse(403, ['error' => 'invalid origin']);
    }
}

function apiRequest(string $path, string $method): never
{
    global $db, $adminPassword;
    if ($method !== 'GET' && $method !== 'HEAD') {
        validateOrigin();
        $mediaUpload = $path === '/api/visitor/media' || preg_match('#^/api/admin/session/[a-f0-9]{64}/media$#', $path);
        if ($path !== '/api/admin/logout' && !$mediaUpload && !str_starts_with(strtolower($_SERVER['CONTENT_TYPE'] ?? ''), 'application/json')) {
            jsonResponse(415, ['error' => 'application/json required']);
        }
    }

    if (preg_match('#^/api/media/([a-f0-9]{64})$#', $path, $match) && $method === 'GET') {
        beginDbRequest();
        serveMedia($match[1]);
    }
    if ($path === '/api/config' && $method === 'GET') {
        beginDbRequest();
        jsonResponse(200, $db['config']);
    }
    if ($path === '/api/avatar' && $method === 'GET') {
        serveAvatar();
    }
    if ($path === '/api/visitor/events' && $method === 'GET') {
        $sid = $_GET['sid'] ?? '';
        if (!is_string($sid) || !preg_match(SESSION_ID_PATTERN, $sid)) {
            jsonResponse(400, ['error' => 'bad sid']);
        }
        visitorEvents($sid);
    }
    if (in_array($path, ['/api/visitor/send', '/api/visitor/complaint'], true) && $method === 'POST') {
        beginDbRequest();
        $body = readJsonBody();
        $sid = $body['sid'] ?? null;
        $text = $body['text'] ?? null;
        if (!is_string($sid) || !preg_match(SESSION_ID_PATTERN, $sid) || !isset($db['sessions'][$sid]) || !is_string($text) || trim($text) === '') {
            jsonResponse(400, ['error' => 'bad request']);
        }
        $complaint = $path === '/api/visitor/complaint';
        if ($complaint && mb_strlen(trim($text)) > 2000) {
            jsonResponse(400, ['error' => '投诉内容不能超过 2000 字']);
        }
        $session = $db['sessions'][$sid];
        $session['ended'] = false;
        $message = addMessage($session, 'visitor', ($complaint ? "【投诉】\n" : '') . mb_substr(trim($text), 0, 2000));
        if (!$complaint) {
            autoReply($session, $message['text']);
        }
        jsonResponse(200, ['ok' => true]);
    }
    if ($path === '/api/visitor/media' && $method === 'POST') {
        beginDbRequest();
        $sid = $_GET['sid'] ?? '';
        sendMedia(is_string($sid) ? $sid : '', 'visitor');
    }
    if ($path === '/api/admin/login' && $method === 'POST') {
        beginDbRequest();
        if (time() < (int) $db['loginBlockedUntil']) {
            jsonResponse(429, ['error' => '登录尝试过多，请稍后再试']);
        }
        $body = readJsonBody();
        $password = is_string($body['password'] ?? null) ? $body['password'] : '';
        if (!hash_equals($adminPassword, $password)) {
            $db['failedLogins']++;
            if ($db['failedLogins'] >= 5) {
                $db['loginBlockedUntil'] = time() + 60;
                $db['failedLogins'] = 0;
            }
            saveDb();
            jsonResponse(401, ['error' => '密码错误']);
        }
        $db['failedLogins'] = 0;
        $token = bin2hex(random_bytes(24));
        $db['tokens'][hash('sha256', $token)] = time() + 28800;
        foreach ($db['tokens'] as $key => $expiry) {
            if ($expiry < time()) {
                unset($db['tokens'][$key]);
            }
        }
        saveDb();
        $secure = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') ? '; Secure' : '';
        header('Set-Cookie: kf_admin=' . $token . '; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800' . $secure);
        jsonResponse(200, ['ok' => true]);
    }
    if (!str_starts_with($path, '/api/admin/')) {
        jsonResponse(404, ['error' => 'not found']);
    }

    beginDbRequest();
    $token = adminToken();
    if ($token === null) {
        jsonResponse(401, ['error' => 'unauthorized']);
    }
    if ($path === '/api/admin/logout' && $method === 'POST') {
        unset($db['tokens'][$token]);
        saveDb();
        header('Set-Cookie: kf_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
        jsonResponse(200, ['ok' => true]);
    }
    if ($path === '/api/admin/events' && $method === 'GET') {
        endDbRequest();
        adminEvents();
    }
    if ($path === '/api/admin/state' && $method === 'GET') {
        $sessions = array_values($db['sessions']);
        usort($sessions, static fn($a, $b) => $b['updated'] <=> $a['updated']);
        jsonResponse(200, [
            'sessions' => array_map('sessionSummary', $sessions),
            'config' => $db['config'],
            'quick' => $db['quick'],
            'auto' => $db['auto'],
            'groups' => $db['groups'],
            'announcements' => $db['announcements'],
        ]);
    }
    if (preg_match('#^/api/admin/session/([a-f0-9]{64})/media$#', $path, $match) && $method === 'POST') {
        sendMedia($match[1], 'agent');
    }
    if ($path === '/api/admin/qr' && $method === 'GET') {
        $value = $_GET['url'] ?? '';
        $parts = is_string($value) ? parse_url($value) : false;
        if (!is_string($value) || !$parts || !in_array(strtolower($parts['scheme'] ?? ''), ['http', 'https'], true) || empty($parts['host']) || isset($parts['user']) || isset($parts['pass']) || strlen($value) > 1024) {
            jsonResponse(400, ['error' => '仅支持不含凭据的 HTTP 或 HTTPS 链接（最长 1024 字节）']);
        }
        if (!class_exists(\chillerlan\QRCode\QRCode::class)) {
            throw new RuntimeException('二维码组件未安装，请运行 composer install。');
        }
        $options = new \chillerlan\QRCode\QROptions([
            'outputType' => \chillerlan\QRCode\QRCode::OUTPUT_MARKUP_SVG,
            'scale' => 8,
            'svgAddXmlHeader' => false,
            'outputBase64' => false,
        ]);
        header('Content-Type: image/svg+xml; charset=utf-8');
        header('Cache-Control: no-store');
        echo (new \chillerlan\QRCode\QRCode($options))->render($value);
        exit;
    }
    if (preg_match('#^/api/admin/session/([\w-]+)$#', $path, $match)) {
        $sid = $match[1];
        if (!isset($db['sessions'][$sid])) {
            jsonResponse(404, ['error' => 'not found']);
        }
        $session = $db['sessions'][$sid];
        if ($method === 'GET') {
            $session['unread'] = 0;
            $db['sessions'][$sid] = $session;
            saveDb();
            jsonResponse(200, $session + ['online' => isOnline($sid)]);
        }
        if ($method === 'DELETE') {
            unset($db['sessions'][$sid]);
            saveDb();
            jsonResponse(200, ['ok' => true]);
        }
        if ($method === 'PUT') {
            $body = readJsonBody();
            if (is_string($body['group'] ?? null)) {
                $session['group'] = $body['group'];
            }
            if (is_string($body['name'] ?? null)) {
                $session['name'] = mb_substr($body['name'], 0, 60);
            }
            if (($body['ended'] ?? false) === true) {
                $session['ended'] = true;
                addMessage($session, 'system', '会话已结束');
            }
            $db['sessions'][$sid] = $session;
            saveDb();
            jsonResponse(200, sessionSummary($session));
        }
    }
    if (preg_match('#^/api/admin/session/([\w-]+)/reply$#', $path, $match) && $method === 'POST') {
        $body = readJsonBody();
        $sid = $match[1];
        $text = $body['text'] ?? null;
        if (!isset($db['sessions'][$sid]) || !is_string($text) || trim($text) === '') {
            jsonResponse(400, ['error' => 'bad request']);
        }
        $session = $db['sessions'][$sid];
        $session['unread'] = 0;
        $message = addMessage($session, 'agent', mb_substr($text, 0, 2000));
        jsonResponse(200, ['ok' => true, 'message' => $message, 'position' => count($session['messages']) - 1, 'session' => sessionSummary($session)]);
    }
    if ($path === '/api/admin/broadcast' && $method === 'POST') {
        $body = readJsonBody();
        $text = $body['text'] ?? '';
        if (!is_string($text) || $text === '') {
            jsonResponse(400, ['error' => 'empty']);
        }
        $count = 0;
        foreach ($db['sessions'] as $sid => $session) {
            if (!empty($body['onlineOnly']) && !isOnline($sid)) {
                continue;
            }
            addMessage($session, 'agent', mb_substr($text, 0, 2000));
            $count++;
        }
        jsonResponse(200, ['sent' => $count]);
    }
    if ($path === '/api/admin/config' && $method === 'PUT') {
        $body = readJsonBody();
        if (array_key_exists('avatarUpload', $body)) {
            if (!is_string($body['avatarUpload']) || !validAvatar($body['avatarUpload'])) {
                jsonResponse(400, ['error' => '头像须为不超过 512 KB 的 JPEG、PNG、GIF 或 WebP 图片']);
            }
            saveAvatar($body['avatarUpload']);
            $body['avatar'] = '/api/avatar?v=' . hash('sha256', $body['avatarUpload']);
        } elseif (is_string($body['avatar'] ?? null) && $body['avatar'] !== $db['config']['avatar']) {
            database()->exec("DELETE FROM app_settings WHERE setting_key = '__avatar'");
        }
        foreach ($db['config'] as $key => $value) {
            if (is_string($body[$key] ?? null)) {
                $db['config'][$key] = mb_substr($body[$key], 0, 500);
            }
        }
        saveDb();
        jsonResponse(200, $db['config']);
    }
    if ($path === '/api/admin/quick' && $method === 'PUT') {
        $body = readJsonBody();
        $db['quick'] = array_slice(array_values(array_filter(array_map('strval', is_array($body) ? $body : []), static fn($value) => $value !== '')), 0, 100);
        saveDb();
        jsonResponse(200, $db['quick']);
    }
    if ($path === '/api/admin/auto' && $method === 'PUT') {
        $body = readJsonBody();
        $db['auto'] = [
            'enabled' => !empty($body['enabled']),
            'fallback' => !empty($body['fallback']),
            'cooldown' => max(0, (int) ($body['cooldown'] ?? 0)),
            'defaults' => array_slice(array_map('strval', is_array($body['defaults'] ?? null) ? $body['defaults'] : []), 0, 10),
            'rules' => array_slice(array_map(static fn($rule) => [
                'kw' => (string) ($rule['kw'] ?? ''),
                'replies' => array_map('strval', is_array($rule['replies'] ?? null) ? $rule['replies'] : []),
            ], is_array($body['rules'] ?? null) ? $body['rules'] : []), 0, 100),
        ];
        saveDb();
        jsonResponse(200, $db['auto']);
    }
    if ($path === '/api/admin/groups' && $method === 'PUT') {
        $body = readJsonBody();
        $groups = array_values(array_unique(array_filter(array_map(static fn($value) => trim((string) $value), is_array($body) ? $body : []), static fn($value) => $value !== '')));
        $db['groups'] = array_slice($groups, 0, 50);
        foreach ($db['sessions'] as &$session) {
            if ($session['group'] !== '' && !in_array($session['group'], $db['groups'], true)) {
                $session['group'] = '';
            }
        }
        unset($session);
        saveDb();
        jsonResponse(200, $db['groups']);
    }
    if ($path === '/api/admin/announcements' && $method === 'PUT') {
        $body = readJsonBody();
        $db['announcements'] = array_slice(array_map(static fn($item) => [
            'title' => (string) ($item['title'] ?? ''),
            'body' => (string) ($item['body'] ?? ''),
            't' => $item['t'] ?? nowMs(),
        ], is_array($body) ? $body : []), 0, 50);
        saveDb();
        jsonResponse(200, $db['announcements']);
    }
    jsonResponse(404, ['error' => 'not found']);
}

try {
    header('X-Content-Type-Options: nosniff');
    header('Referrer-Policy: no-referrer');
    $requestPath = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
    if (str_starts_with($requestPath, '/api/')) {
        apiRequest($requestPath, $_SERVER['REQUEST_METHOD'] ?? 'GET');
    }

    $publicPath = $requestPath === '/' ? '/index.html' : ($requestPath === '/admin' ? '/admin.html' : $requestPath);
    $file = realpath(__DIR__ . $publicPath);
    $extension = $file === false ? '' : strtolower(pathinfo($file, PATHINFO_EXTENSION));
    if ($file === false || !str_starts_with($file, realpath(__DIR__) . DIRECTORY_SEPARATOR) || !is_file($file) || !in_array($extension, ['html', 'js', 'css', 'svg', 'png', 'jpg', 'jpeg', 'ico', 'mp3'], true)) {
        http_response_code(404);
        exit('Not found');
    }
    $types = ['html' => 'text/html; charset=utf-8', 'js' => 'text/javascript; charset=utf-8', 'css' => 'text/css; charset=utf-8', 'svg' => 'image/svg+xml', 'png' => 'image/png', 'mp3' => 'audio/mpeg'];
    header('Content-Type: ' . ($types[pathinfo($file, PATHINFO_EXTENSION)] ?? 'application/octet-stream'));
    readfile($file);
} catch (Throwable $error) {
    error_log('请求处理失败: ' . $error->getMessage());
    rollbackDbRequest();
    if (!headers_sent()) {
        jsonResponse(500, ['error' => '服务器处理失败']);
    }
}
