(() => {
  'use strict';

  // 原版卡片里若干浮层用 requestAnimationFrame 做定位；脱离 DSH 宿主 DOM 时
  // 偶发 null.getBoundingClientRect（纯视觉、无功能影响）。这里精准拦截这一类，
  // 其它异常照常抛出，便于发现问题。
  const _raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => _raf((t) => {
    try { cb(t); }
    catch (e) {
      if (e instanceof TypeError && /getBoundingClientRect/.test(e.message)) return;
      throw e;
    }
  });

  // ===== 1. React UMD -> CommonJS 模块映射 =====
  const React = window.React;
  const ReactDOM = window.ReactDOM;
  // jsx-runtime shim：原版只用 jsx/jsxs/Fragment
  const jsxRuntime = {
    Fragment: React.Fragment,
    jsx: (type, props, key) => React.createElement(type, { ...props, key }, ...(props && props.children != null ? [] : [])),
    jsxs: (type, props, key) => React.createElement(type, { ...props, key }),
  };
  // createElement 需要把 children 作为独立参数；用安全的实现覆盖
  function makeJsx(isStatic) {
    return (type, props, key) => {
      const p = Object.assign({}, props || {});
      if (key !== undefined) p.key = key;
      const children = p.children;
      delete p.children;
      return React.createElement(type, p, children);
    };
  }
  jsxRuntime.jsx = makeJsx(false);
  jsxRuntime.jsxs = makeJsx(true);

  const MODULES = {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    'react-dom': ReactDOM,
  };

  // ===== 2. __ModuleLoader__：加载原版 client.js =====
  const loaded = {};
  window.__ModuleLoader__ = {
    load({ id, factory }) {
      const require = (name) => {
        if (MODULES[name]) return MODULES[name];
        throw new Error('[bdy-connect] module not found: ' + name);
      };
      loaded[id] = factory(require);
      return loaded[id];
    },
  };

  // ===== 3. ctx 服务 shim =====
  // slot 系统：声明原版卡片用到的全部 slot，让原版组件都注册进来
  const slotRegistry = {}; // name -> [{ entry, Component }]
  const slotDeclarations = new Set([
    'settings.section', 'settings.section.icon',
    'conversation.input.right', 'conversation.composer.dock',
    'conversation.input.model.label', // 宿主模型选择器的徽标组件；由我们的 picker 传 provider/model props
    'conversation.chat.assistant-actions',
    'shell.quota-notice', 'main', 'sidebar.panellist',
  ]);

  function declareSlot(name) { slotDeclarations.add(name); }

  const slots = {
    inject(name, cb) {
      // 声明过的 slot 立即回调；未声明的保持惰性（返回 disposer 空实现）
      if (slotDeclarations.has(name)) return cb();
      // 延迟声明：注册监听，等 declareSlot 时触发
      (slotWaiters[name] ||= []).push(cb);
      return () => {};
    },
    register(entry, Component) {
      const name = entry.name;
      (slotRegistry[name] ||= []).push({ entry, Component });
      const rec = slotRegistry[name][slotRegistry[name].length - 1];
      renderSlots();
      return () => {
        const arr = slotRegistry[name] || [];
        const i = arr.indexOf(rec);
        if (i >= 0) arr.splice(i, 1);
        renderSlots();
      };
    },
  };
  const slotWaiters = {};
  function declareSlot2(name) {
    declareSlot(name);
    const waiters = slotWaiters[name] || [];
    for (const cb of waiters.splice(0)) try { cb(); } catch (e) { console.error(e); }
  }

  // locale：register 存表，bind 返回 t()
  const localeTables = {};
  const UI_LANG = (navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  const locale = {
    register(ns, table) {
      // 原版注册的是 { zh, en } 两张表；展平为选定语言的一张
      localeTables[ns] = (table && (table[UI_LANG] || table.zh || table.en)) || table || {};
      return () => {};
    },
    bind(ns) {
      return (key, params) => {
        const table = localeTables[ns] || {};
        let s = table[key];
        if (s === undefined) s = key;
        if (params) for (const [k, v] of Object.entries(params)) s = String(s).replaceAll('{' + k + '}', String(v));
        return s;
      };
    },
  };

  // settingsScope：读 /api/settings 的 config，set 更新内存并通知监听。
  // 保存由原版卡片自己的「放弃修改 / 保存」走 /__save 完成，外壳不另设保存按钮。
  let settingsConfig = {};
  const settingsListeners = new Set();
  const settingsScope = {
    subscribe(cb) {
      if (typeof cb === 'function') settingsListeners.add(cb);
      return () => settingsListeners.delete(cb);
    },
    notify() { for (const cb of settingsListeners) try { cb(); } catch (e) { console.error(e); } },
    getSnapshot() { return { value: settingsConfig, revision: 0, writable: true }; },
    async set(path, value) {
      // path 形如 'regions' / 'accounts' / 'webSearch' 等，value 是该字段新值
      const parts = Array.isArray(path) ? path : String(path).split('.');
      let obj = settingsConfig;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!obj[parts[i]] || typeof obj[parts[i]] !== 'object') obj[parts[i]] = {};
        obj = obj[parts[i]];
      }
      obj[parts[parts.length - 1]] = value;
      updateRegionButtons();
      settingsScope.notify();
      return { ok: true };
    },
  };
  // configForms：0.1.7 线用它提供 settingsScope
  const configForms = {
    whileServed(candidates, cb) {
      const served = new Set(['dsh-connect-workbuddy', 'include:dsh-connect-workbuddy', 'workbuddy']);
      cb(served);
      return () => {};
    },
    get(ns) { return settingsScope; },
  };

  const effects = [];
  const ctx = {
    slots,
    locale,
    get(name) {
      if (name === 'configForms') return configForms;
      if (name === 'layout') return { selectPanel() {} };
      if (name === 'pluginNavigation') return { openBundle() {} };
      return undefined;
    },
    effect(fn, label) {
      const r = fn();
      effects.push({ fn, r, label });
      return () => { if (typeof r === 'function') r(); };
    },
  };

  // ===== 4. 渲染原版注册的所有 slot 组件 =====
  // 模拟宿主：当前选中的 provider（决定 composer 读数显示哪个区域）
  let currentProvider = 'workbuddy';
  // 宿主在渲染 slot 时注入的 useProjection hook：返回当前模型选择投影
  function useProjection(name) {
    if (name === 'modelSelection') return { next: { provider: currentProvider } };
    return undefined;
  }

  const mountEl = document.getElementById('dsh-original-root');
  const slotMounts = {
    'settings.section': document.getElementById('dsh-original-root'),
    'conversation.input.right': document.getElementById('dsh-slot-input-right'),
    'conversation.composer.dock': document.getElementById('dsh-slot-dock'),
  };
  const roots = {};
  function mountFor(name) { return slotMounts[name]; }
  function renderSlots() {
    // 设置卡片
    const list = slotRegistry['settings.section'] || [];
    if (list.length && mountEl) {
      const entry = list[0];
      const injectProps = callInject(entry, undefined);
      const el = React.createElement(entry.Component, injectProps);
      (roots['settings.section'] ||= ReactDOM.createRoot(mountEl)).render(el);
    }
    // 捕获原版 model.label 组件（由我们的自定义 picker 传 props 渲染）
    const labelEntries = slotRegistry['conversation.input.model.label'] || [];
    if (labelEntries.length && !labelComponent) labelComponent = labelEntries[0].Component;

    // composer 各槽位（宿主注入 useProjection / onOpenSettings）
    for (const name of ['conversation.input.right', 'conversation.composer.dock']) {
      const mount = mountFor(name);
      if (!mount) continue;
      const entries = slotRegistry[name] || [];
      const children = entries.map((e, i) => {
        const props = callInject(e, name === 'conversation.composer.dock' ? 'session' : undefined);
        return React.createElement(React.Fragment, { key: i }, React.createElement(e.Component, props));
      });
      (roots[name] ||= ReactDOM.createRoot(mount)).render(children);
    }
    renderPicker();
  }
  function callInject(entry, arg) {
    let props = {};
    try { props = typeof entry.entry.inject === 'function' ? (entry.entry.inject(arg) || {}) : {}; }
    catch (e) { console.error('[bdy-connect] slot inject failed', e); }
    // 宿主注入的投影 hook 与跳设置回调
    if (props && typeof props === 'object') {
      if (props.useProjection === undefined) props.useProjection = useProjection;
      // 原版 ComposerCredits 点「设置」时要求 onOpenSettings() 返回 truthy，
      // 否则显示「这台宿主没有通往插件页面的入口」。我们的外壳确实有设置页，
      // 因此无条件覆盖为：切到设置视图 + 关弹窗 + 返回 true。
      props.onOpenSettings = () => {
        document.querySelector('.nav-item[data-view="settings"]')?.click();
        return true;
      };
    }
    return props;
  }

  // ===== 4b. 模拟宿主的模型选择器（真正可点选，驱动原版 model.label 徽标 + useProjection）=====
  let currentModel = null;            // 当前选中的模型对象 {id,name,creditMultiplier,...}
  let labelComponent = null;          // 原版 WorkBuddyModelLabel 组件引用
  let currentEffortByModel = {};      // 每模型当前推理等级 {modelId: effort}
  function modelCatalog() {
    const regions = settingsConfig.regions || {};
    return regions[currentProvider === 'workbuddy-global' ? 'global' : 'cn']?.lastCatalog || [];
  }
  // 区域按钮按配置里的 enabled 动态禁用：未启用的区域没有模型目录，
  // 点进去只会得到空下拉，不如直接禁用并说明原因。
  function updateRegionButtons() {
    document.querySelectorAll('.region-btn').forEach((btn) => {
      const key = btn.dataset.provider === 'workbuddy-global' ? 'global' : 'cn';
      const r = settingsConfig.regions?.[key];
      const hasCatalog = Array.isArray(r?.lastCatalog) && r.lastCatalog.length > 0;
      const enabled = r?.enabled !== false && hasCatalog;
      btn.disabled = !enabled;
      btn.title = enabled ? '' : (key === 'global' ? '国际版未启用或无模型目录：请在原版设置里启用国际版并刷新模型' : '国内版未启用或无模型目录');
    });
  }
  function formatRate(m) {
    const rate = typeof m.creditMultiplier === 'number' ? m.creditMultiplier : m.promos?.[0]?.discount?.multiplier;
    return typeof rate === 'number' ? 'x' + rate.toFixed(2) : '';
  }
  function effortsOf(m) {
    const list = m?.reasoning?.supportedEfforts;
    return Array.isArray(list) && list.length ? list : ['low', 'medium', 'high'];
  }
  function effortOf(m) {
    return currentEffortByModel[m?.id] || m?.reasoning?.defaultEffort || 'high';
  }
  // 用原版 WorkBuddyModelLabel 渲染一行的标签（名称+倍率+促销徽标+拥堵图标）
  function originalBadge(m, placement) {
    if (!labelComponent || !m) return null;
    return React.createElement(labelComponent, {
      provider: { id: currentProvider },
      model: { id: m.id, name: m.name, badge: m.promos?.[0] },
      placement,
    });
  }
  function PickerUI() {
    // 单一状态：一次只展开一个菜单，避免两个菜单同时打开互相遮挡（竞态）
    const [openMenu, setOpenMenu] = React.useState(null); // 'model' | 'effort' | null
    const [search, setSearch] = React.useState('');
    const toggle = (which) => setOpenMenu((cur) => (cur === which ? null : which));
    const allModels = modelCatalog();
    const q = search.trim().toLowerCase();
    const models = q ? allModels.filter((m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)) : allModels;
    const sel = currentModel || allModels[0];
    const efforts = effortsOf(sel);
    const effort = effortOf(sel);
    const badgeEl = originalBadge(sel, 'trigger');
    return React.createElement('div', { className: 'model-picker' },
      React.createElement('div', { className: 'model-picker-row' },
        React.createElement('button', {
          type: 'button', className: 'model-picker-trigger', onClick: () => toggle('model'),
          'aria-expanded': openMenu === 'model',
        },
          badgeEl || React.createElement('span', { className: 'model-picker-name' }, sel ? sel.name : '选择模型…'),
          React.createElement('span', { className: 'model-picker-caret' + (openMenu === 'model' ? ' up' : '') })
        )
      ),
      openMenu === 'model' ? React.createElement('div', { className: 'model-picker-menu' },
        React.createElement('div', { className: 'model-search' },
          React.createElement('input', {
            type: 'text', className: 'model-search-input', placeholder: '搜索模型…',
            value: search, onChange: (e) => setSearch(e.target.value), 'aria-label': '搜索模型',
          })
        ),
        React.createElement('div', { className: 'model-picker-group' }, 'WorkBuddy'),
        models.length ? models.map((m) => React.createElement('button', {
          type: 'button', key: m.id,
          className: 'model-picker-option' + (sel && sel.id === m.id ? ' active' : ''),
          onClick: () => {
            currentModel = m; setOpenMenu(null); renderSlots();
            // 这里选的模型就是对外唯一出口：持久化到原版配置，写入 CB 时读同一份。
            if (currentProvider === 'workbuddy' && m?.id) {
              fetch('/api/outlet-model', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ modelId: m.id }),
              }).then((r) => r.json()).then((j) => { if (!j.ok) toast('出口模型未保存：' + (j.error || '未知错误')); }).catch(() => {});
            }
          },
        },
          React.createElement('span', { className: 'mpo-label' }, originalBadge(m, 'menu') || React.createElement('span', {}, m.name)),
          sel && sel.id === m.id ? React.createElement('span', { className: 'mpo-check' }) : null
        )) : React.createElement('div', { className: 'model-picker-empty' },
          allModels.length === 0
            ? (currentProvider === 'workbuddy-global' ? '国际版未启用或无模型目录' : '该区域无模型目录')
            : '没有匹配的模型')
      ) : null,
      // 推理等级：可点选下拉（与模型菜单互斥）
      React.createElement('div', { className: 'effort-wrap' },
        React.createElement('button', {
          type: 'button', className: 'model-picker-effort', onClick: () => toggle('effort'),
          'aria-expanded': openMenu === 'effort',
        }, '推理等级 ', effort, React.createElement('span', { className: 'inline-chevron' + (openMenu === 'effort' ? ' up' : '') })),
        openMenu === 'effort' ? React.createElement('div', { className: 'effort-menu' },
          ...efforts.map((e) => React.createElement('button', {
            type: 'button', key: e,
            className: 'effort-option' + (e === effort ? ' active' : ''),
            onClick: () => { currentEffortByModel[sel.id] = e; setOpenMenu(null); },
          }, e))
        ) : null
      )
    );
  }
  function providerForModel(id) {
    // 目录里的 id 都是国内版模型；国际版区域另行切换。这里只按区域按钮的选择保留。
    return currentProvider;
  }
  function renderPicker() {
    const mount = document.getElementById('dsh-model-picker');
    if (!mount) return;
    (roots['model-picker'] ||= ReactDOM.createRoot(mount)).render(React.createElement(PickerUI));
  }
  function renderModelLabel() {
    const mount = document.getElementById('dsh-slot-model-label');
    if (!mount || !labelComponent) return;
    const m = currentModel || modelCatalog()[0];
    if (!m) { (roots['model-label'] ||= ReactDOM.createRoot(mount)).render(null); return; }
    const provider = { id: currentProvider };
    const model = { id: m.id, name: m.name, badge: m.promos?.[0] };
    (roots['model-label'] ||= ReactDOM.createRoot(mount)).render(
      React.createElement(labelComponent, { provider, model, placement: 'trigger' })
    );
  }

  function toast(msg) {
    const el = document.getElementById('dsh-toast');
    if (!el) return;
    el.textContent = msg; el.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove('show'), 2600);
  }

  // ===== 5. 启动 =====
  async function boot() {
    // 先读配置
    try {
      const all = await fetch('/api/all').then((r) => r.json());
      settingsConfig = all.settings && all.settings.config ? JSON.parse(JSON.stringify(all.settings.config)) : {};
      // 默认选中已保存的目标模型，或目录第一个
      const rc = (settingsConfig.regions || {}).cn || {};
      const catalog = rc.lastCatalog || [];
      currentModel = catalog.find((m) => m.id === rc.pool?.targetModelId) || catalog[0] || null;
      updateRegionButtons();
    } catch (e) { console.error('[bdy-connect] load config failed', e); }
    // 声明 settings.section slot（让 inject 立即回调）
    declareSlot2('settings.section');
    declareSlot2('settings.section.icon');
    // 加载原版 client（它调用 __ModuleLoader__.load 并拿到 exports）
    const script = document.createElement('script');
    script.src = '/dsh-client.js';
    script.onerror = () => toast('原版 client 加载失败');
    script.onload = () => {
      const mod = loaded['dsh-connect-workbuddy'];
      if (!mod || typeof mod.apply !== 'function') { toast('原版 client 未正确导出 apply'); return; }
      // 运行原版 apply，注册 WorkBuddyCard 到 settings.section
      mod.apply(ctx);
      renderSlots();
    };
    document.head.appendChild(script);
  }

  window.addEventListener('DOMContentLoaded', () => {
    // 模拟宿主的模型选择：切换区域 → useProjection 变化 → 原版读数重渲染
    document.querySelectorAll('.region-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        currentProvider = btn.dataset.provider;
        document.querySelectorAll('.region-btn').forEach((b) => b.classList.toggle('active', b === btn));
        // 切换区域时恢复该区域已保存的出口模型，只有未保存时才回退目录第一项
        const rc = (settingsConfig.regions || {})[currentProvider === 'workbuddy-global' ? 'global' : 'cn'] || {};
        const catalog = rc.lastCatalog || [];
        currentModel = catalog.find((m) => m.id === rc.pool?.targetModelId) || catalog[0] || null;
        renderSlots();
      });
    });
    boot();
  });
})();
