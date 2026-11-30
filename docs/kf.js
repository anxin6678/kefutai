// Shared GitHub-backed storage. Sessions = issues (label "session"), messages = comments, config = issue #1.
const CFG = window.KF_CONFIG || {};
const DEFAULT_STATE = {
  config: {
    title: '若退出请重新进入！！！', tag: '企业微信', status: '客服在线', badge: '官方客服',
    welcome: '你好呀！是来领取退费资金的吗？', notice: '右上角三个点，请主动添加微信浮窗 方面后续进入！！！',
    avatar: '', linkMode: 'jump',
  },
  quick: [],
  auto: { enabled: false, fallback: false, defaults: [], rules: [] },
  groups: [],
  announcements: [],
};
const KF = {
  async gh(token, method, path, body) {
    const r = await fetch(`https://api.github.com/repos/${CFG.repo}${path}`, {
      method, cache: 'no-cache',
      headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 304) return null;
    if (!r.ok) { const e = new Error('GitHub ' + r.status); e.status = r.status; throw e; }
    return r.status === 204 ? {} : r.json();
  },
  async loadState(token) {
    try {
      const i = await KF.gh(token, 'GET', '/issues/1');
      return { ...DEFAULT_STATE, ...JSON.parse(i.body || '{}'), config: { ...DEFAULT_STATE.config, ...(JSON.parse(i.body || '{}').config || {}) } };
    } catch (e) { if (e.status === 404) return DEFAULT_STATE; throw e; }
  },
  parse(c) { const m = /^\[(V|A)\]\n([\s\S]*)$/.exec(c.body); return m ? { id: c.id, from: m[1] === 'V' ? 'visitor' : 'agent', text: m[2], t: Date.parse(c.created_at) } : null; },
  esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  time(t) { const d = new Date(t); return `${d.getFullYear()}/${d.getMonth() + 1}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; },
};
