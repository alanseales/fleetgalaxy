// The view switch, on both pages: Galaxy (/) and the CI timeline (/ci.html), as two links with the current one
// marked aria-current. The keys g and t switch too, unless a form field has focus.
// One file for both pages; index.html stays the approved mockup, so app.js's live layer loads this script there.
(() => {
  const VIEWS = [
    { href: '/', label: 'Galaxy', key: 'g', title: 'The live galaxy of sessions' },
    { href: '/ci.html', label: 'CI timeline', key: 't', title: 'CI runs, locks and pushes on a timeline' },
  ];
  const here = location.pathname.endsWith('/ci.html') ? '/ci.html' : '/';
  if (!document.querySelector('link[href="nav.css"]')) {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'nav.css';
    document.head.append(css);
  }
  const nav = document.createElement('nav');
  nav.className = 'views';
  nav.setAttribute('aria-label', 'Views');
  for (const v of VIEWS) {
    const a = document.createElement('a');
    a.href = v.href;
    a.title = `${v.title} (key: ${v.key})`;
    a.append(v.label);
    const k = document.createElement('kbd');
    k.setAttribute('aria-hidden', 'true');
    k.append(v.key);
    a.append(k);
    if (v.href === here) a.setAttribute('aria-current', 'page');
    nav.append(a);
  }
  document.querySelector('#hud h1, header.top > div:first-child')?.after(nav);
  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]')) return;
    const v = VIEWS.find((x) => x.key === e.key.toLowerCase());
    if (v && v.href !== here) location.href = v.href;
  });
})();
