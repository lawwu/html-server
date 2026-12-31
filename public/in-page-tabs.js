// Injected with public/in-page-links.js. Many pages have tabs whose script never touches the
// address, so no link can open one. Give those tabs a #name:
// - a click on a tab puts its name in the address, unless the page's own script did;
// - an address that names a tab opens it, by clicking it, unless the page already has.
// A tab is an element that says so: role="tab", data-tab, a class such as "tab" or
// "tab-btn", or a radio button in a group named for tabs. Its name is the panel it opens where
// it says which (href="#x", aria-controls, data-tab, onclick="show('x')"), else its id or text.
(() => {
  const TABS = '[role=tab], button[data-tab], a[data-tab], li[data-tab], div[data-tab], span[data-tab], button[class*=tab i], a[class*=tab i], li[class*=tab i], div[class*=tab i], span[class*=tab i], input[type=radio][id][name*=tab i]';
  const CLASS = /(?:^|[\s_-])(?:nav-?)?(?:tab|tab[\s_-]?(?:btn|button|link|item)|tablinks?)(?:--\w+)?(?:\s|$)/i;
  const isTab = (el) => {
    const href = el.getAttribute('href');
    if (href && !href.startsWith('#')) return false; // a link to another page
    if (el.matches('[role=tab], input')) return true;
    if (el.matches('[role=tabpanel], [role=tablist]')) return false;
    // Panels often carry the same names, but only a tab is clicked to choose one.
    const choice = el.matches('button, a') || el.hasAttribute('onclick') || getComputedStyle(el).cursor === 'pointer';
    return choice && (el.hasAttribute('data-tab') || CLASS.test(el.className));
  };
  const nameOf = (el) => {
    const name = el.getAttribute('href')?.slice(1) || el.getAttribute('aria-controls') || el.dataset.tab
      || /\(.*?(['"])([\w-]+)\1/.exec(el.getAttribute('onclick') ?? '')?.[2] || el.id
      || el.textContent.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 80);
    // These two mean something to the site around the page (public/view-spec.js).
    return /^(?:comments|main-content)$/.test(name) ? 'tab-' + name : name;
  };
  const tabs = () => [...document.querySelectorAll(TABS)].filter(isTab);
  const here = () => { const id = location.hash.slice(1); try { return decodeURIComponent(id); } catch { return id; } };
  const chosen = (el) => el.checked || el.getAttribute('aria-selected') === 'true' || /(?:^|[\s_-])(?:active|selected|current)(?:\s|$)/i.test(el.className);

  function open() {
    const name = here(), all = name ? tabs() : [];
    const tab = all.find((el) => nameOf(el) === name);
    if (!tab) return;
    // A tab inside another tab's panel: that one first.
    const around = [];
    for (let el = tab.parentElement; el; el = el.parentElement) {
      const outer = el.id && all.find((t) => t !== tab && nameOf(t) === el.id);
      if (outer) around.unshift(outer);
    }
    for (const el of [...around, tab]) if (!chosen(el)) { opening = true; try { el.click(); } finally { opening = false; } }
  }

  let calls = 0, opening = false;
  addEventListener('html-server-address', () => { calls++; }); // public/in-page-history.js
  function chose(tab) {
    const before = location.href, made = calls;
    setTimeout(() => {
      if (location.href !== before || calls !== made) return; // the page keeps its own address
      const name = nameOf(tab), now = here();
      // Leave an address in words of the page's own ("#view=2") alone.
      if (!name || name === now || (now && !document.getElementById(now) && !tabs().some((el) => nameOf(el) === now))) return;
      try { history.replaceState(history.state, '', '#' + encodeURIComponent(name)); } catch { /* the page still works */ }
    }, 30);
  }
  // As the click starts, before the page can stop it or redraw the tab.
  addEventListener('click', (e) => {
    if (opening) return;
    const tab = e.target.closest?.(TABS);
    if (tab && isTab(tab)) chose(tab);
  }, true);
  // Arrow keys choose a tab without a click.
  addEventListener('keyup', (e) => {
    const tab = document.activeElement;
    if (/^(?:Arrow|Home|End)/.test(e.key) && tab?.matches('[role=tab][aria-selected=true]')) chose(tab);
  });
  addEventListener('hashchange', () => setTimeout(open));
  if (document.readyState === 'complete') open();
  else addEventListener('load', () => setTimeout(open)); // once the page's own scripts are ready
})();
