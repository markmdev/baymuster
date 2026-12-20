import { useCallback, useRef, useState } from 'react';

export function useBottomEdge<T extends HTMLElement>(): [(element: T | null) => void, number] {
  const [bottom, setBottom] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const attach = useCallback((element: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element) return setBottom(0);
    const measure = () => setBottom(element.offsetTop + element.offsetHeight);
    measure();
    observer.current = new ResizeObserver(measure);
    observer.current.observe(element);
  }, []);
  return [attach, bottom];
}
