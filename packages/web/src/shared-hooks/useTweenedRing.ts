import { useEffect, useRef, useState } from 'react';

type Ring = [number, number][];

const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const same = (a: Ring, b: Ring) => a.length === b.length && a.every((p, i) => Math.abs(p[0] - b[i][0]) < 1e-5 && Math.abs(p[1] - b[i][1]) < 1e-5);

export function useTweenedRing(ring: Ring, alreadyShown: () => Ring | null, ms = 900): Ring | null {
  const [frame, setFrame] = useState<{ target: Ring; ring: Ring } | null>(null);
  const previous = useRef(ring);
  const shown = useRef(alreadyShown);
  shown.current = alreadyShown;

  useEffect(() => {
    const from = previous.current;
    previous.current = ring;
    const seen = shown.current();
    if (from === ring || from.length !== ring.length || (seen && same(seen, ring)) || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const started = performance.now();
    let id = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - started) / ms);
      if (t >= 1) return setFrame(null);
      const k = ease(t);
      setFrame({ target: ring, ring: from.map((p, i) => [p[0] + (ring[i][0] - p[0]) * k, p[1] + (ring[i][1] - p[1]) * k]) });
      id = requestAnimationFrame(step);
    };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [ring, ms]);

  return frame?.target === ring ? frame.ring : null;
}
