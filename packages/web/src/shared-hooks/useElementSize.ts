import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

export type Size = { width: number; height: number };

const useBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export function useElementSize<T extends Element>(fixed?: Size): [RefObject<T>, Size | null] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState<Size | null>(fixed ?? null);
  const isFixed = Boolean(fixed);
  useBeforePaint(() => {
    const el = ref.current;
    if (isFixed || !el) return;
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isFixed]);
  return [ref, size];
}
