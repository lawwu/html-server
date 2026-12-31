// Injected at the start of an HTML page that gets public/in-page-links.js, before its own scripts run:
// - the page may have a <base> (a share link, a moved page) or be a srcdoc, where the browser
//   reads history.replaceState(…, '#tab-2') against that instead of the page's own address:
//   the tab would leave its share link for an address its reader can't open. Read it
//   against the address on show, as it is everywhere else;
// - neither call fires an event, so say when one was made: public/in-frame.js passes the
//   page's #place on to the tab around it.
(() => {
  for (const name of ['pushState', 'replaceState']) {
    const own = history[name];
    history[name] = function (...args) {
      if (args[2] != null && /^(?:[?#]|$)/.test(String(args[2]))) {
        try { args[2] = new URL(args[2], location.href).href; } catch { /* the browser says what's wrong */ }
      }
      own.apply(this, args);
      dispatchEvent(new Event('html-server-address'));
    };
  }
})();
