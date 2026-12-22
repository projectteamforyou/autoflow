import { useEffect, useMemo, useState } from "react";

const PAGE = 60;

/**
 * The first part of a long list, growing as the user scrolls towards its end. Put `sentinel` as the ref of an
 * element right after the list. `resetKey`: a new search, filter or order starts again from the first page
 * (an edit of one item does not). Without IntersectionObserver the whole list is shown.
 */
export function useGrowingList<T>(list: T[], resetKey: string): { shown: T[]; sentinel: (el: HTMLElement | null) => void } {
  const [state, setState] = useState({ key: resetKey, limit: PAGE });
  const limit = typeof IntersectionObserver === "undefined" ? Infinity : state.key === resetKey ? state.limit : PAGE;
  const [el, setEl] = useState<HTMLElement | null>(null);
  const more = limit < list.length;
  useEffect(() => {
    if (!el || !more) return;
    // Observed afresh after each page: a sentinel that is still in view reports again and the next page follows.
    const io = new IntersectionObserver((entries) => entries.some((x) => x.isIntersecting) && setState({ key: resetKey, limit: limit + PAGE }), { rootMargin: "1200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [el, more, limit, resetKey]);
  const shown = useMemo(() => (more ? list.slice(0, limit) : list), [list, limit, more]);
  return { shown, sentinel: setEl };
}
