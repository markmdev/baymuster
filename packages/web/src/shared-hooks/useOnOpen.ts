import { useEffect, useRef } from 'react';

export function useOnOpen(open: (stillOpen: () => boolean) => void): void {
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    let live = true;
    latest.current(() => live);
    return () => { live = false; };
  }, []);
}
