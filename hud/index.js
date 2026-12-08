/* Multi-Agent Handoff Persistent Workbench HUD for Antigravity (BetterGravity 3.x)
 * Stays permanently mounted across conversation switches and Antigravity restarts.
 * Polls live OrchestratorBus status from http://127.0.0.1:18765/api/status.
 */
(function () {
  'use strict';

  const STORAGE_POS_KEY = 'maoh_hud_position_v1';
  const STORAGE_COLLAPSED_KEY = 'maoh_hud_collapsed_v1';
  const STATUS_ENDPOINT = 'http://127.0.0.1:18765/api/status';
  const POLL_INTERVAL_MS = 3000;

  const CSS = `
    #maoh-hud-root {
      position: fixed;
      top: 52px;
      right: 22px;
      z-index: 9998;
      width: 320px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      color: #F3F0FF;
      background: rgba(20, 18, 40, 0.82);
      backdrop-filter: blur(16px) saturate(135%);
      -webkit-backdrop-filter: blur(16px) saturate(135%);
      border: 1px solid rgba(184, 169, 255, 0.30);
      border-radius: 12px;
      box-shadow: 0 10px 30px rgba(6, 5, 18, 0.48), 0 0 16px rgba(132, 94, 224, 0.14);
      user-select: none;
      transition: width 0.2s ease, opacity 0.2s ease;
      font-size: 12px;
      line-height: 1.45;
    }
    #maoh-hud-root.is-collapsed {
      width: auto;
      min-width: 220px;
    }
    .maoh-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 11px;
      cursor: grab;
      border-bottom: 1px solid rgba(184, 169, 255, 0.16);
    }
    #maoh-hud-root.is-collapsed .maoh-header {
      border-bottom: none;
    }
    .maoh-header:active { cursor: grabbing; }
    .maoh-title-wrap {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }
    .maoh-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
      background: #22c55e;
      box-shadow: 0 0 8px rgba(34, 197, 94, 0.7);
    }
    .maoh-dot.running {
      background: #38bdf8;
      box-shadow: 0 0 10px rgba(56, 189, 248, 0.9);
      animation: maoh-pulse 1.4s infinite ease-in-out;
    }
    .maoh-dot.warn {
      background: #f59e0b;
      box-shadow: 0 0 8px rgba(245, 158, 11, 0.8);
    }
    .maoh-dot.err {
      background: #ef4444;
      box-shadow: 0 0 10px rgba(239, 68, 68, 0.9);
    }
    @keyframes maoh-pulse {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.3); opacity: 0.65; }
    }
    .maoh-headline {
      font-weight: 600;
      font-size: 12px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .maoh-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .maoh-btn {
      background: rgba(255, 255, 255, 0.07);
      border: 1px solid rgba(184, 169, 255, 0.22);
      color: #E2DAFF;
      border-radius: 6px;
      width: 22px;
      height: 22px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: 11px;
      padding: 0;
    }
    .maoh-btn:hover {
      background: rgba(56, 189, 248, 0.22);
      border-color: rgba(56, 189, 248, 0.55);
      color: #fff;
    }
    .maoh-body {
      padding: 9px 11px 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    #maoh-hud-root.is-collapsed .maoh-body {
      display: none;
    }
    .maoh-sub {
      color: rgba(226, 218, 255, 0.72);
      font-size: 11px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .maoh-agents {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
    }
    .maoh-agent-pill {
      padding: 6px 8px;
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(184, 169, 255, 0.16);
      min-width: 0;
    }
    .maoh-agent-name {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      font-weight: 600;
      font-size: 11px;
    }
    .maoh-badge-ok { color: #4ade80; font-family: ui-monospace, Consolas, monospace; font-size: 10px; }
    .maoh-badge-off { color: #94a3b8; font-family: ui-monospace, Consolas, monospace; font-size: 10px; }
    .maoh-logs {
      border-top: 1px solid rgba(184, 169, 255, 0.14);
      padding-top: 6px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-height: 115px;
      overflow-y: auto;
    }
    .maoh-log-item {
      font-size: 11px;
      color: rgba(226, 218, 255, 0.82);
      line-height: 1.35;
    }
    .maoh-log-item code {
      color: #38bdf8;
      font-family: ui-monospace, Consolas, monospace;
      font-size: 10px;
    }
  `;

  let styleEl = null;
  let rootEl = null;
  let pollTimer = null;
  let collapsed = false;

  function loadJsonStorage(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function saveJsonStorage(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch (_) {}
  }

  function mount() {
    if (document.getElementById('maoh-hud-root')) return;

    collapsed = Boolean(loadJsonStorage(STORAGE_COLLAPSED_KEY, false));

    styleEl = document.createElement('style');
    styleEl.id = 'maoh-hud-style';
    styleEl.textContent = CSS;
    document.head.appendChild(styleEl);

    rootEl = document.createElement('div');
    rootEl.id = 'maoh-hud-root';
    if (collapsed) rootEl.classList.add('is-collapsed');

    const savedPos = loadJsonStorage(STORAGE_POS_KEY, null);
    if (savedPos && typeof savedPos.left === 'number' && typeof savedPos.top === 'number') {
      rootEl.style.left = Math.max(6, Math.min(window.innerWidth - 240, savedPos.left)) + 'px';
      rootEl.style.top = Math.max(6, Math.min(window.innerHeight - 60, savedPos.top)) + 'px';
      rootEl.style.right = 'auto';
    }

    rootEl.innerHTML = `
      <div class="maoh-header" data-maoh-drag>
        <div class="maoh-title-wrap">
          <span class="maoh-dot" id="maohDot"></span>
          <span class="maoh-headline" id="maohHeadline">执行者：待命中 | 交接：0/4</span>
        </div>
        <div class="maoh-actions">
          <button class="maoh-btn" id="maohRefreshBtn" title="立即刷新协同状态" type="button">↻</button>
          <button class="maoh-btn" id="maohToggleBtn" title="折叠/展开面板" type="button">${collapsed ? '+' : '−'}</button>
        </div>
      </div>
      <div class="maoh-body">
        <div class="maoh-sub" id="maohGoal">兜底链：Antigravity ⇄ DeepSeek Harness (就绪)</div>
        <div class="maoh-agents" id="maohAgents">
          <div class="maoh-agent-pill">
            <div class="maoh-agent-name"><span>Antigravity</span><span class="maoh-badge-ok">ON</span></div>
            <div class="maoh-sub">MCP + Hooks</div>
          </div>
          <div class="maoh-agent-pill">
            <div class="maoh-agent-name"><span>DeepSeek</span><span class="maoh-badge-ok">ON</span></div>
            <div class="maoh-sub">dsh headless</div>
          </div>
        </div>
        <div class="maoh-logs" id="maohLogs">
          <div class="maoh-log-item" style="color:rgba(196,186,236,0.6)">跨对话常驻监控中 · 等待交接事件...</div>
        </div>
      </div>
    `;

    document.body.appendChild(rootEl);
    bindInteractions();
    void pollStatus();
    pollTimer = setInterval(pollStatus, POLL_INTERVAL_MS);
  }

  function bindInteractions() {
    const toggleBtn = rootEl.querySelector('#maohToggleBtn');
    const refreshBtn = rootEl.querySelector('#maohRefreshBtn');
    const header = rootEl.querySelector('[data-maoh-drag]');

    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      collapsed = !collapsed;
      rootEl.classList.toggle('is-collapsed', collapsed);
      toggleBtn.textContent = collapsed ? '+' : '−';
      saveJsonStorage(STORAGE_COLLAPSED_KEY, collapsed);
    });

    refreshBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void pollStatus();
    });

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    header.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      const rect = rootEl.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      rootEl.style.left = origLeft + 'px';
      rootEl.style.top = origTop + 'px';
      rootEl.style.right = 'auto';
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging || !rootEl) return;
      const nextLeft = Math.max(4, Math.min(window.innerWidth - 160, origLeft + (e.clientX - startX)));
      const nextTop = Math.max(4, Math.min(window.innerHeight - 44, origTop + (e.clientY - startY)));
      rootEl.style.left = nextLeft + 'px';
      rootEl.style.top = nextTop + 'px';
    });

    window.addEventListener('mouseup', () => {
      if (!dragging || !rootEl) return;
      dragging = false;
      const rect = rootEl.getBoundingClientRect();
      saveJsonStorage(STORAGE_POS_KEY, { left: Math.round(rect.left), top: Math.round(rect.top) });
    });
  }

  async function pollStatus() {
    if (!rootEl) return;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1800);
      const res = await fetch(STATUS_ENDPOINT, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      renderData(data, true);
    } catch (_) {
      renderOfflineFallback();
    }
  }

  function renderOfflineFallback() {
    const dot = rootEl.querySelector('#maohDot');
    if (dot) dot.className = 'maoh-dot warn';
  }

  function renderData(data, online) {
    if (!rootEl || !data) return;
    const state = data.live_state || {};
    const dot = rootEl.querySelector('#maohDot');
    const headline = rootEl.querySelector('#maohHeadline');
    const goal = rootEl.querySelector('#maohGoal');
    const agentsEl = rootEl.querySelector('#maohAgents');
    const logsEl = rootEl.querySelector('#maohLogs');

    const st = state.status || 'idle';
    if (dot) {
      dot.className =
        'maoh-dot' +
        (st === 'running' ? ' running' : st === 'needs_human_intervention' ? ' err' : !online ? ' warn' : '');
    }

    const actor = state.current_agent_name || state.current_agent_id || '待命中';
    const hops = state.hop_count ?? 0;
    const maxHops = state.max_hops ?? 4;
    if (headline) {
      headline.textContent = `执行者：${actor} | 交接：${hops}/${maxHops}`;
    }

    if (goal) {
      goal.textContent = state.original_goal
        ? `[${state.task_id || 'task'}] ${state.original_goal}`
        : '兜底链：Antigravity ⇄ DeepSeek Harness (在线)';
    }

    if (agentsEl && Array.isArray(data.agents)) {
      const enabledAgents = data.agents.filter((a) => a.enabled);
      if (enabledAgents.length > 0) {
        agentsEl.innerHTML = enabledAgents
          .map((a) => {
            const ok = a.health ? a.health.healthy : true;
            const shortName = a.name.replace(' Harness', '');
            return `
              <div class="maoh-agent-pill">
                <div class="maoh-agent-name">
                  <span>${shortName}</span>
                  <span class="${ok ? 'maoh-badge-ok' : 'maoh-badge-off'}">${ok ? 'OK' : 'ERR'}</span>
                </div>
                <div class="maoh-sub">${a.transport} · P${a.priority}</div>
              </div>
            `;
          })
          .join('');
      }
    }

    const events = data.recent_events || state.recent_events || [];
    if (logsEl && events.length > 0) {
      logsEl.innerHTML = [...events]
        .reverse()
        .slice(0, 4)
        .map((e) => `<div class="maoh-log-item"><code>[${e.event_type}]</code> ${e.summary || ''}</div>`)
        .join('');
    }
  }

  function unmount() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    if (rootEl) rootEl.remove();
    rootEl = null;
    if (styleEl) styleEl.remove();
    styleEl = null;
  }

  if (document.body) {
    mount();
  } else {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  }

  if (typeof plugin !== 'undefined' && plugin && typeof plugin.onDispose === 'function') {
    plugin.onDispose(unmount);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { onEnable: mount, onDisable: unmount };
  }
})();
