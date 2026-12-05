<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli' || $argc !== 3) {
    fwrite(STDERR, "用法: php scripts/export-sqlite.php <旧 SQLite 文件> <导出 JSON 文件>\n");
    exit(2);
}
if (!in_array('sqlite', PDO::getAvailableDrivers(), true)) {
    fwrite(STDERR, "需要启用 PDO SQLite 扩展。\n");
    exit(1);
}

$sourceFile = $argv[1];
$targetFile = $argv[2];
if (!is_file($sourceFile) || file_exists($targetFile)) {
    fwrite(STDERR, "SQLite 源文件不存在，或 JSON 目标文件已存在；为避免覆盖请使用新的目标路径。\n");
    exit(1);
}

try {
    $pdo = new PDO('sqlite:' . $sourceFile, null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
    $columns = $pdo->query('PRAGMA table_info(app_settings)')->fetchAll(PDO::FETCH_COLUMN, 1);
    $keyColumn = in_array('setting_key', $columns, true) ? 'setting_key' : 'key';
    $settings = [];
    foreach ($pdo->query('SELECT "' . $keyColumn . '", value FROM app_settings') as $row) {
        if ($row[$keyColumn] !== '__write_lock') {
            $settings[$row[$keyColumn]] = json_decode($row['value'], true, 512, JSON_THROW_ON_ERROR);
        }
    }

    $data = [
        'config' => $settings['config'] ?? [],
        'quick' => $settings['quick'] ?? [],
        'auto' => $settings['auto'] ?? [],
        'groups' => $settings['groups'] ?? [],
        'announcements' => $settings['announcements'] ?? [],
        'counter' => $settings['counter'] ?? [],
        'lastAuto' => $settings['lastAuto'] ?? [],
        'tokens' => $settings['tokens'] ?? [],
        'failedLogins' => $settings['failedLogins'] ?? 0,
        'loginBlockedUntil' => $settings['loginBlockedUntil'] ?? 0,
        'sessions' => [],
    ];
    if (isset($settings['__avatar'])) {
        $data['avatarData'] = $settings['__avatar'];
    }
    foreach ($pdo->query('SELECT id, name, group_name, created, updated, unread, ended FROM sessions') as $row) {
        $sid = $row['id'];
        $data['sessions'][$sid] = [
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
    foreach ($pdo->query('SELECT session_id, sender, text, created FROM messages ORDER BY session_id, position') as $row) {
        if (isset($data['sessions'][$row['session_id']])) {
            $data['sessions'][$row['session_id']]['messages'][] = [
                'from' => $row['sender'],
                'text' => $row['text'],
                't' => (int) $row['created'],
            ];
        }
    }
    $hasMedia = $pdo->query("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'media'")->fetchColumn();
    if ($hasMedia) {
        $data['media'] = [];
        foreach ($pdo->query('SELECT id, session_id, position, mime, content FROM media') as $row) {
            $content = is_resource($row['content']) ? stream_get_contents($row['content']) : $row['content'];
            if (!is_string($content)) {
                throw new RuntimeException('无法读取媒体数据。');
            }
            $data['media'][] = [
                'id' => $row['id'],
                'session_id' => $row['session_id'],
                'position' => (int) $row['position'],
                'mime' => $row['mime'],
                'content' => base64_encode($content),
            ];
        }
    }

    $directory = dirname($targetFile);
    if (!is_dir($directory) && !mkdir($directory, 0700, true) && !is_dir($directory)) {
        throw new RuntimeException('无法创建 JSON 目标目录。');
    }
    $json = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
    if (file_put_contents($targetFile, $json, LOCK_EX) === false) {
        throw new RuntimeException('无法写入导出的 JSON 文件。');
    }
    chmod($targetFile, 0600);
    fwrite(STDOUT, "导出完成：{$targetFile}\n");
} catch (Throwable $error) {
    fwrite(STDERR, '导出失败：' . $error->getMessage() . "\n");
    exit(1);
}
