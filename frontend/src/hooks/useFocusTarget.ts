import { useEffect, useState } from 'react';

import { motionMode } from '../lib/motion';
import { useHashParam } from '../lib/router';

const FLASH_MS = 1800;
/** Long enough for a cold load of the page's data; after that the item is not on the page (filtered, archived…). */
const GIVE_UP_MS = 10_000;

/**
 * `#/<page>?focus=<id>`: once the element marked `data-focus-id="<id>"` is on
 * the page, scroll it into view and flash it — nothing opens, nothing is
 * edited. The query is then dropped from the address (replaced, no history
 * step) so a reload or Back does not flash it again.
 *
 * Waits for the page's data with a MutationObserver; gives up quietly when the
 * item never shows. Motion: a smooth scroll and a fading ring when motion is
 * full, an instant jump and a still ring otherwise (CSS keys off data-motion).
 */
export function useFocusTarget(): void {
  /* Held, not read live: the query is cleaned from the address (by this hook, or a page that rewrites its own
     query, like Goals' filters), and that must not cancel the flash. A new `focus` replaces it. */
  const live = useHashParam('focus');
  const [id, setId] = useState(live);
  useEffect(() => {
    if (live) setId(live);
  }, [live]);

  useEffect(() => {
    if (!id) return undefined;
    const selector = `[data-focus-id="${CSS.escape(id)}"]`;
    let flashTimer = 0;
    let done = false;

    const clearQuery = () => {
      const [path, query = ''] = window.location.hash.split('?');
      const params = new URLSearchParams(query);
      params.delete('focus');
      const rest = params.toString();
      const target = `${path}${rest ? `?${rest}` : ''}`;
      if (window.location.hash !== target) window.history.replaceState(window.history.state, '', target);
    };

    /* A style rule, not a class: the page may re-render or replace the element while it flashes. */
    const style = document.createElement('style');
    style.textContent = `${selector} { outline: 3px solid var(--accent); outline-offset: 3px; animation: qw-flash ${FLASH_MS}ms var(--ease-out, ease-out) both; }
:root:is([data-motion='reduced'], [data-motion='off']) ${selector} { animation: none; }`;
    let shown: HTMLElement | null = null;

    const reveal = () => {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el || el === shown) return;
      const first = shown === null;
      shown = el;
      el.scrollIntoView({ block: 'center', behavior: first && motionMode() === 'full' ? 'smooth' : 'auto' });
      if (!first) return;
      done = true;
      window.clearTimeout(giveUp);
      document.head.appendChild(style);
      clearQuery();
      /* Keep watching a moment: a replaced element is scrolled to again. Then stop. */
      flashTimer = window.setTimeout(() => {
        observer.disconnect();
        style.remove();
      }, FLASH_MS);
    };

    const observer = new MutationObserver(reveal);
    observer.observe(document.body, { childList: true, subtree: true });
    const giveUp = window.setTimeout(() => {
      observer.disconnect();
      if (!done) clearQuery();
    }, GIVE_UP_MS);
    reveal();

    return () => {
      observer.disconnect();
      window.clearTimeout(giveUp);
      window.clearTimeout(flashTimer);
      style.remove();
    };
  }, [id]);
}
