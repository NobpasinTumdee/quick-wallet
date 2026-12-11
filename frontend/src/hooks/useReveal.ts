import { useCallback, useEffect, useRef, useState } from 'react';

import { REVEAL_MS } from '../lib/walletFields';

/**
 * Which masked values are showing right now. Each reveal is per id and per
 * tap, and masks itself again after REVEAL_MS, when the page is hidden (tab
 * switch, phone locked, app backgrounded) and when the component unmounts.
 */
export function useReveal(ms: number = REVEAL_MS) {
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
  const timers = useRef(new Map<string, number>());

  const hide = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) window.clearTimeout(timer);
    timers.current.delete(id);
    setShown((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const hideAll = useCallback(() => {
    timers.current.forEach((timer) => window.clearTimeout(timer));
    timers.current.clear();
    setShown((prev) => (prev.size ? new Set() : prev));
  }, []);

  const reveal = useCallback(
    (id: string) => {
      const old = timers.current.get(id);
      if (old !== undefined) window.clearTimeout(old);
      timers.current.set(id, window.setTimeout(() => hide(id), ms));
      setShown((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
    },
    [hide, ms],
  );

  const toggle = useCallback(
    (id: string) => {
      if (shown.has(id)) hide(id);
      else reveal(id);
    },
    [shown, hide, reveal],
  );

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') hideAll();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', hideAll);
    const pending = timers.current;
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', hideAll);
      pending.forEach((timer) => window.clearTimeout(timer));
      pending.clear();
    };
  }, [hideAll]);

  return { isShown: (id: string) => shown.has(id), toggle, reveal, hide, hideAll };
}
