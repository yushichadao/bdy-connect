(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const TITLES = {
    routes: ['接入路线', 'CLI 路线 / 本地 OpenAI 接口'],
    composer: ['会话入口', '原版注入到输入框/状态栏的组件'],
    settings: ['连接器设置', '运行原版连接器设置卡片'],
    about: ['关于', '版本与来源'],
  };

  // 每个页面独立记住自己的滚动位置，切换时互不干扰
  const scrollPos = new Map();
  function activateView(view) {
    const current = document.querySelector('.view.active');
    if (current) scrollPos.set(current.dataset.view, window.scrollY);
    const btn = document.querySelector(`.nav-item[data-view="${view}"]`);
    document.querySelectorAll('.nav-item').forEach((x) => x.classList.toggle('active', x === btn));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.dataset.view === view));
    const t = TITLES[view] || TITLES.settings;
    const title = $('#view-title'); if (title) title.textContent = t[0];
    const sub = $('#view-sub'); if (sub) sub.textContent = t[1];
    const target = scrollPos.get(view) ?? 0;
    requestAnimationFrame(() => window.scrollTo(0, target));
  }

  async function load() {
    // nav 切换
    $('#nav').addEventListener('click', (e) => {
      const b = e.target.closest('.nav-item'); if (!b) return;
      activateView(b.dataset.view);
    });
    // 可收藏链接：?v=single-outlet 直接打开「接入路线」并高亮当前出口
    const qv = new URLSearchParams(location.search).get('v');
    if (qv === 'single-outlet' || qv === 'routes') activateView('routes');

    try {
      const r = await fetch('/api/routes').then((x) => x.json());
      const cli = r.cli || {}, api = r.openai || {};
      const cliState = cli.cliInstalled && cli.mcpRegistered
        ? `<div class="route-status ok"><span class="dot"></span>已就绪 · 真实 CLI + MCP（codebuddy_ask）</div>`
        : cli.cliInstalled
          ? `<div class="route-status bad"><span class="dot"></span>CLI 已安装，MCP 未注册</div>`
          : `<div class="route-status bad"><span class="dot"></span>CodeBuddy CLI 未安装</div>`;
      const cliGuide = cli.cliInstalled
        ? (cli.mcpRegistered
            ? `<p class="hint" style="margin-top:10px"><code>codebuddy_ask</code> 由 MCP server 真正 spawn 本机 CLI 跑一轮（复刻原版逻辑，不依赖 DSH）。重启 WorkBuddy Code 后工具生效。目录规则/权限模式/限流与原版一致：默认只读（dontAsk），要改文件传 <code>permission_mode</code>。</p>`
            : `<p class="hint" style="margin-top:10px">CLI 已装但 MCP 未注册；运行面板的 MCP 注册后重启 WorkBuddy Code。</p>`)
        : `<p class="hint" style="margin-top:10px">想用 CLI 路线：到 <a href="https://www.codebuddy.cn/cli/" target="_blank" rel="noopener">codebuddy.cn/cli</a> 安装（<code>npm install -g @tencent-ai/codebuddy-code</code>），面板会自动探测并注册 MCP。<br>不想装也没关系：直接用下面的 <b>本地 OpenAI 接口</b>，<b>WorkbuddyConnector</b> 照常可用，CLI 路线可以不管。</p>`;
      $('#route-cli').innerHTML = cliState + cliGuide;
      $('#route-openai').innerHTML = `
        <div class="route-status ${api.reachable ? 'ok' : 'bad'}"><span class="dot"></span>${api.reachable ? `已就绪 · ${api.baseUrl}` : '未就绪'}</div>
        <div class="outlet-box" id="outlet-box">
          <div class="outlet-box-label">WorkBuddy Code 里唯一的 API</div>
          <div class="outlet-box-name">WorkbuddyConnector</div>
          <div class="outlet-box-meta">真实模型由插件路由决定，CB 侧无需关心</div>
        </div>
        <button class="btn btn-quiet" id="write-model">${api.modelWritten ? '更新 WorkBuddy Code 单一出口' : '写入 WorkBuddy Code 单一出口'}</button>`;
      $('#write-model').addEventListener('click', async () => {
        try {
          const res = await fetch('/api/routes/write-model', { method: 'POST' });
          const j = await res.json();
          alert(res.ok && j.ok ? '已写入 WorkbuddyConnector（单一出口），重启 WorkBuddy Code 生效' : ('写入失败：' + (j.error || res.status)));
        } catch (e) { alert('写入失败：' + e.message); }
      });
    } catch (e) { /* routes 增强项，失败不影响原版设置 */ }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load);
  else load();
})();
