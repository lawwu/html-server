// Injected only into comparison previews. Each frame owns its scroll position.
// Echo user scrolling, never a position just applied on behalf of the other pane.
(() => {
  if (parent === window) return;
  let applied;
  addEventListener('message', ({ source, data }) => {
    if (source !== parent || data?.htmlServer !== 'compare-scroll' || !Number.isFinite(data.y)) return;
    scrollTo({ top: data.y, behavior: 'instant' });
    applied = scrollY; // the document can be shorter and clamp the requested position
  });
  addEventListener('scroll', () => {
    if (scrollY !== applied) parent.postMessage({ htmlServer: 'compare-scroll', y: scrollY }, '*');
    applied = undefined;
  });
})();
