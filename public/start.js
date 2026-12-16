import { bindUpload } from './upload.js';
import { browserSignIn } from './signin.js';

const auth = browserSignIn();
const syncHint = () => { document.querySelector('[data-publish-signin]').hidden = auth.signedIn; };
syncHint();
auth.subscribe(syncHint);

// Keep success links (including private share links) and retries available until
// the user closes the dialog. Then render the library, including its new explorer.
const showLibrary = () => location.assign('/');
bindUpload((dialog) => dialog.addEventListener('close', showLibrary, { once: true }));

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const compact = matchMedia('(max-width: 760px)');

function rotate(strip) {
  const windows = strip.querySelector('.windows');
  const slides = [...windows.children];
  const controls = strip.querySelector('.strip-actions');
  const play = controls.querySelector('[data-play]');
  const status = strip.querySelector('[role=status]');
  const frame = windows.querySelector('iframe');
  let index = 0, timer, visible = false, hovering = false, playing = !reduced.matches;
  const columns = () => compact.matches ? 1 : Number(windows.dataset.columns);
  const delay = strip.dataset.strip === 'popular' ? 10000 : 8000;

  function schedule() {
    clearTimeout(timer);
    if (!playing || !visible || hovering || document.hidden || controls.hidden) return;
    timer = setTimeout(() => {
      if (!document.querySelector('dialog[open]')) turn(1);
      schedule();
    }, delay);
  }
  function setPlaying(value) {
    playing = value;
    play.classList.toggle('paused', !playing);
    play.title = playing ? 'Pause rotation' : 'Play rotation';
    play.setAttribute('aria-label', play.title);
    schedule();
  }
  function render() {
    const n = columns();
    index -= index % n;
    controls.hidden = slides.length <= n;
    controls.querySelector('.strip-count').textContent = `${index / n + 1} / ${Math.ceil(slides.length / n)}`;
    slides.forEach((slide, i) => {
      slide.hidden = i < index || i >= index + n;
      const view = slide.querySelector('.window-view');
      // Hidden pages shouldn't keep running their scripts. Set src before
      // insertion so that rotating never adds an entry to the Back stack.
      if (slide.hidden) view.replaceChildren();
      else if (!view.firstElementChild) {
        const next = frame.cloneNode();
        next.src = slide.dataset.url + '?preview=1';
        view.append(next);
      }
    });
  }
  function turn(direction, manual = false) {
    const n = columns();
    const count = Math.ceil(slides.length / n);
    index = ((index / n + direction + count) % count) * n;
    render();
    if (manual) {
      setPlaying(false);
      status.textContent = slides.slice(index, index + n).map((s) => s.querySelector('a').textContent).join(', ');
    }
  }
  controls.querySelector('[data-prev]').onclick = () => turn(-1, true);
  controls.querySelector('[data-next]').onclick = () => turn(1, true);
  play.onclick = () => setPlaying(!playing);
  strip.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key) || event.metaKey || event.altKey || event.ctrlKey) return;
    event.preventDefault();
    turn(event.key === 'ArrowLeft' ? -1 : 1, true);
    if (windows.contains(event.target)) slides[index].querySelector('a').focus({ preventScroll: true });
  });
  strip.addEventListener('focusin', (e) => { if (e.target !== play) setPlaying(false); });
  windows.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') { hovering = true; schedule(); } });
  windows.addEventListener('pointerleave', () => { hovering = false; schedule(); });
  document.addEventListener('visibilitychange', schedule);
  reduced.addEventListener('change', () => { if (reduced.matches) setPlaying(false); });
  compact.addEventListener('change', () => { render(); schedule(); });
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    schedule();
  }, { threshold: 0.15 }).observe(strip);
  render();
  setPlaying(playing);
}
document.querySelectorAll('[data-strip]').forEach(rotate);
