import { useEffect, useRef } from 'react';

export function useWindowEvent<K extends keyof WindowEventMap>(type: K, handle: (event: WindowEventMap[K]) => void): void {
  const latest = useRef(handle);
  latest.current = handle;
  useEffect(() => {
    const listen = (event: WindowEventMap[K]) => latest.current(event);
    window.addEventListener(type, listen);
    return () => window.removeEventListener(type, listen);
  }, [type]);
}
