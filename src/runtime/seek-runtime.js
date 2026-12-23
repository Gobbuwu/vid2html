/*!
 * vid2html seek runtime. The only script allowed in a compiled bundle: static, hand-written, audited.
 *
 * window.seek(t) puts the page in its state at t seconds. The state depends on t alone, not on the
 * order of earlier calls or on the clock: there are no timers and no requestAnimationFrame here.
 *
 * - An element with data-t-start and/or data-t-end is shown while start <= t < end. A missing start
 *   means 0, a missing end means "until the end". At or after the last end in the document, elements
 *   that end there stay shown, so the last frame is never blank.
 * - Shown elements get data-active, hidden ones get the hidden attribute. CSS can use either.
 * - data-see="3 7" on a shown element: the elements with data-doc="3" and "7", which belong to an earlier
 *   scene, are on the screen again. Copies of them (data-seen) stand at its start until the next seek.
 *   The times inside a copy count; its own times do not, as they say when the earlier scene showed it.
 * - CSS animations are paused and set to t minus the start of the closest timed ancestor (or 0).
 *   CSS transitions are finished at once.
 */
(() => {
  'use strict';

  const TIMED = '[data-t-start],[data-t-end]';
  const animations = new Set();

  const readTime = (el, name, fallback) => {
    const raw = el.getAttribute(name);
    if (raw === null) return fallback;
    const value = raw.trim() === '' ? NaN : Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`seek-runtime: ${name}="${raw}" is not a time in seconds`);
    }
    return value;
  };

  const timesIn = (root) => Array.from(root.querySelectorAll(TIMED), (el) => ({
    el,
    start: readTime(el, 'data-t-start', 0),
    end: readTime(el, 'data-t-end', Infinity)
  }));

  const show = (timed, at, lastEnd) => {
    for (const { el, start, end } of timed) {
      const active = at >= start && (at < end || (end === lastEnd && at >= lastEnd));
      el.toggleAttribute('hidden', !active);
      el.toggleAttribute('data-active', active);
    }
  };

  const seekAnimations = (t) => {
    if (typeof document.getAnimations !== 'function') return;
    // getAnimations() leaves out animations that have run past their end, so keep the ones seen
    // before. An animation whose element was hidden is "idle" and must not be revived.
    for (const a of animations) if (a.playState === 'idle') animations.delete(a);
    for (const a of document.getAnimations()) animations.add(a);
    for (const a of animations) {
      if ('transitionProperty' in a) {
        a.finish();
        animations.delete(a);
        continue;
      }
      const target = a.effect && a.effect.target;
      const scene = target && target.closest('[data-t-start]');
      a.pause();
      a.currentTime = (t - (scene ? readTime(scene, 'data-t-start', 0) : 0)) * 1000;
    }
  };

  const seek = (time) => {
    const t = Number(time);
    if (!Number.isFinite(t)) throw new RangeError(`seek-runtime: seek(${String(time)}) needs a finite number`);
    for (const copy of document.querySelectorAll('[data-seen]')) copy.remove();
    const timed = timesIn(document);
    const lastEnd = timed.reduce((max, s) => (s.end !== Infinity && s.end > max ? s.end : max), 0);
    const at = Math.max(0, t);
    show(timed, at, lastEnd);
    for (const scene of document.querySelectorAll('[data-see]')) {
      if (scene.closest('[hidden]')) continue;
      const copies = scene.getAttribute('data-see').split(' ').filter((id) => /^\d+$/.test(id)).flatMap((id) => {
        const source = document.querySelector(`[data-doc="${id}"]`);
        if (!source) return [];
        const copy = source.cloneNode(true);
        for (const name of ['data-doc', 'data-t-start', 'data-t-end', 'data-active', 'hidden']) copy.removeAttribute(name);
        copy.setAttribute('data-seen', id);
        show(timesIn(copy), at, lastEnd);
        return [copy];
      });
      scene.prepend(...copies);
    }
    seekAnimations(at);
    return at;
  };

  Object.defineProperty(window, 'seek', { value: seek, writable: false, configurable: false, enumerable: true });

  const init = () => {
    // Author CSS such as "display: flex" would otherwise win over the hidden attribute.
    const style = document.createElement('style');
    style.textContent = '[data-t-start][hidden],[data-t-end][hidden]{display:none!important}';
    document.head.appendChild(style);
    seek(0);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
