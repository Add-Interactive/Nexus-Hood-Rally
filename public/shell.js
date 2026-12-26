'use strict';
/* ================= v6 app shell: side menu + tabs, no page scroll =================
   Navigation is pure view switching: a side-menu section activates one
   .view-panel, a tab activates one .tab-panel inside it. Nothing scrolls the
   page, nothing reloads. window.nhrGoto(widgetId) is the single jump entry
   point — the legacy scrollToWidget() call sites (row actions, palette,
   empty-state buttons) all land here, so "go to X" now means "switch to the
   section + tab that contains X and flash it". */
(function () {
  const shell = document.getElementById('appShell');

  function activateSection(sec) {
    document.querySelectorAll('.sm-item').forEach(b => b.classList.toggle('active', b.dataset.section === sec));
    document.querySelectorAll('.view-panel').forEach(p => p.classList.toggle('active', p.dataset.view === sec));
  }
  function activateTab(panel) {
    const view = panel.closest('.view-panel');
    view.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === panel.id));
    view.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p === panel));
  }
  function gotoWidget(id) {
    const el = document.getElementById(id);
    if (!el) return;
    const view = el.closest('.view-panel');
    const panel = el.closest('.tab-panel');
    if (view) activateSection(view.dataset.view);
    if (panel) activateTab(panel);
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
    // hidden-until-now canvases were drawn at width 0 — redraw the chart
    if (state.selected && typeof window.loadChart === 'function') setTimeout(() => window.loadChart(), 30);
  }
  window.nhrGoto = gotoWidget;
  window.scrollToWidget = gotoWidget; // legacy call sites in app.js / pro.js

  document.querySelectorAll('.sm-item').forEach(b => b.addEventListener('click', () => {
    activateSection(b.dataset.section);
    if (state.selected && typeof window.loadChart === 'function') setTimeout(() => window.loadChart(), 30);
  }));
  document.querySelectorAll('.tab-btn').forEach(b => b.addEventListener('click', () => {
    const panel = document.getElementById(b.dataset.tab);
    if (panel) activateTab(panel);
    if (state.selected && typeof window.loadChart === 'function') setTimeout(() => window.loadChart(), 30);
  }));

  // collapsible side menu (icon rail), persisted like the old layout choice
  const collapseBtn = document.getElementById('menuCollapseBtn');
  if (localStorage.getItem('nhr-shell-rail') === '1') shell.classList.add('rail');
  collapseBtn?.addEventListener('click', () => {
    shell.classList.toggle('rail');
    localStorage.setItem('nhr-shell-rail', shell.classList.contains('rail') ? '1' : '');
    if (state.selected && typeof window.loadChart === 'function') setTimeout(() => window.loadChart(), 60);
  });

  // Account -> Settings tab: the settings dialog is the real settings UI
  document.getElementById('openSettingsBtn')?.addEventListener('click', () => document.getElementById('settingsBtn')?.click());
})();
