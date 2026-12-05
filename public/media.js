function createMediaElement(media, sid) {
  if (!media || !/^[a-f0-9]{64}$/.test(media.id) || !['image', 'video'].includes(media.kind)) return null;
  const element = document.createElement(media.kind === 'image' ? 'img' : 'video');
  element.className = 'chat-media';
  element.src = '/api/media/' + media.id + (sid ? '?sid=' + encodeURIComponent(sid) : '');
  if (media.kind === 'image') {
    element.alt = '聊天图片';
    element.loading = 'lazy';
  } else {
    element.controls = true;
    element.preload = 'metadata';
    element.playsInline = true;
    element.setAttribute('webkit-playsinline', '');
    element.setAttribute('x5-playsinline', '');
  }
  element.addEventListener('error', () => {
    const message = document.createElement('span');
    message.textContent = media.kind === 'image'
      ? '图片无法加载，请检查连接后刷新。'
      : '视频无法播放，请检查连接或确认浏览器支持该格式。';
    message.setAttribute('role', 'status');
    element.after(message);
  }, { once: true });
  return element;
}

async function uploadMedia(file, url) {
  if (!file.size || file.size > 10 * 1024 * 1024) throw new Error('请选择不超过 10 MB 的文件。');
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
  if (!response.ok) {
    let message = '上传失败：HTTP ' + response.status;
    if ((response.headers.get('content-type') || '').includes('application/json')) {
      const body = await response.json();
      if (body.error) message = body.error;
    }
    throw new Error(message);
  }
}
