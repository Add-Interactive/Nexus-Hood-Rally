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

  /* v7: the shell remembers where you were — active section + each
     section's active tab persist across reloads (the useful core of the
     retired v3 layout presets, #98, in shell form). */
  const NAV_KEY = 'nhr-shell-nav';
  const loadNav = () => { try { return JSON.parse(localStorage.getItem(NAV_KEY) || '{}'); } catch { return {}; } };
  const saveNav = () => {
    const nav = loadNav();
    nav.section = document.querySelector('.sm-item.active')?.dataset.section || nav.section;
    document.querySelectorAll('.view-panel').forEach(v => {
      const t = v.querySelector('.tab-btn.active');
      if (t) (nav.tabs = nav.tabs || {})[v.dataset.view] = t.dataset.tab;
    });
    localStorage.setItem(NAV_KEY, JSON.stringify(nav));
  };
  function activateSection(sec) {
    document.querySelectorAll('.sm-item').forEach(b => b.classList.toggle('active', b.dataset.section === sec));
    // v11: the phone bottom tab bar mirrors the side menu's active section
    document.querySelectorAll('.mb-item').forEach(b => b.classList.toggle('active', b.dataset.section === sec));
    document.querySelectorAll('.view-panel').forEach(p => p.classList.toggle('active', p.dataset.view === sec));
    saveNav();
  }
  function activateTab(panel) {
    const view = panel.closest('.view-panel');
    view.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === panel.id));
    view.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p === panel));
    saveNav();
  }
  // restore the remembered place (defaults in the HTML win if nothing saved)
  (function restoreNav() {
    const nav = loadNav();
    if (nav.tabs) for (const [view, panelId] of Object.entries(nav.tabs)) {
      const panel = document.getElementById(panelId);
      if (panel && panel.closest('.view-panel')?.dataset.view === view) activateTab(panel);
    }
    if (nav.section && document.querySelector(`.sm-item[data-section="${nav.section}"]`)) activateSection(nav.section);
  })();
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
  // v11: bottom tab bar buttons drive the exact same section switching
  document.querySelectorAll('.mb-item').forEach(b => b.addEventListener('click', () => {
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

  /* v11 mobile table reflow: under the phone breakpoint (mobile.css) every
     data table renders as label:value cards, the label being the column's
     own <th> text. Copy each table's headers onto its cells as data-label —
     one generic pass for every renderer, re-run (debounced) whenever the
     DOM changes, since app.js/pro.js rebuild tbody HTML on every refresh.
     The correlation matrix is excluded: it is inherently 2-D and keeps its
     table form (its wrap scrolls internally instead). At desktop widths the
     data-label attributes are inert — no CSS reads them there. */
  function labelTables() {
    document.querySelectorAll('table:not(.corr-table)').forEach(tbl => {
      const heads = [...tbl.querySelectorAll('thead th')].map(th => th.textContent.trim());
      if (!heads.length) return;
      tbl.querySelectorAll('tbody tr').forEach(tr => {
        [...tr.children].forEach((cell, i) => {
          if (cell.tagName === 'TD' && heads[i] != null && cell.dataset.label !== heads[i]) cell.dataset.label = heads[i];
        });
      });
    });
  }
  labelTables();
  let labelTimer = null;
  new MutationObserver(() => { clearTimeout(labelTimer); labelTimer = setTimeout(labelTables, 120); })
    .observe(document.body, { childList: true, subtree: true });
})();
