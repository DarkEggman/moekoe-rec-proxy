(() => {
  const RPC = 'http://127.0.0.1:6530';
  const statusEl = document.getElementById('status');
  const statusText = document.getElementById('statusText');
  const refreshBtn = document.getElementById('refresh');
  const copyBtn = document.getElementById('copyRpc');
  const versionEl = document.getElementById('version');

  function setStatus(state, text) {
    statusEl.dataset.state = state;
    statusText.textContent = text;
  }

  async function readHealth() {
    try {
      const res = await fetch(RPC + '/__proxy/health', {
        cache: 'no-store',
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) return null;
      const j = await res.json();
      return j && j.ok ? j : null;
    } catch {
      return null;
    }
  }

  async function readHost() {
    const api = window.electronAPI;
    if (!api?.nativeHost?.getStatus) return null;
    try {
      const r = await api.nativeHost.getStatus('rec-proxy');
      return r?.success ? (r.host || {}) : null;
    } catch {
      return null;
    }
  }

  async function refresh() {
    setStatus('checking', '正在检查…');
    // 先看本地 health：弹窗里 fetch 总是可用，不依赖 electronAPI
    const j = await readHealth();
    if (j) {
      const pool = Number(j.poolSize || 0);
      const recRequests = Number(j.recRequests || 0);
      if (!recRequests) {
        setStatus('warn', '代理已启动，但还没收到推荐请求 — 检查 API 模式与 RPC 地址 6530');
      } else if (j.building) {
        setStatus('ok', '已收到推荐请求，候选池生成中…');
      } else {
        setStatus('ok', '代理运行中 · 候选池 ' + pool + ' 首' + (j.hasAuth ? '' : '（登录后更准）'));
      }
      return;
    }
    // health 不通时，能读 host 状态就给更精确的提示
    const h = await readHost();
    if (h) {
      if (!h.supported) { setStatus('warn', '当前系统不支持（仅 Windows）'); return; }
      if (!h.authorized) { setStatus('warn', '第 1 步未完成：本地程序未授权'); return; }
      if (!h.running) { setStatus('warn', '已授权，代理未启动 — 重载插件或重启 MoeKoe'); return; }
      setStatus('ok', '代理正在运行');
      return;
    }
    setStatus('unknown', '未检测到代理 — 按下面 3 步检查后点「刷新状态」');
  }

  async function copyRpc() {
    let ok = false;
    try {
      await navigator.clipboard.writeText(RPC);
      ok = true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = RPC;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      ta.remove();
    }
    copyBtn.textContent = ok ? '已复制' : '请手动复制';
    setTimeout(() => { copyBtn.textContent = '复制'; }, 1600);
  }

  try {
    versionEl.textContent = 'v' + chrome.runtime.getManifest().version;
  } catch { /* 忽略 */ }
  refreshBtn.addEventListener('click', refresh);
  copyBtn.addEventListener('click', copyRpc);
  refresh();
})();
