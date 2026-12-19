import { useEffect, useState } from 'react';
import type { MaterialCapabilities } from './materialReadiness';

export function useMaterialCapabilities() {
  const [capabilities, setCapabilities] = useState<MaterialCapabilities>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let disposed = false;
    let request: AbortController | undefined;
    const refresh = async () => {
      request?.abort();
      const current = new AbortController();
      request = current;
      const timeout = window.setTimeout(() => current.abort(), 5000);
      try {
        const response = await fetch('http://127.0.0.1:8765/materials/capabilities', { signal: current.signal });
        if (!response.ok) throw new Error('Material capability request failed');
        const result: MaterialCapabilities = await response.json();
        if (!disposed && request === current) {
          setCapabilities(result);
          setFailed(false);
        }
      } catch {
        if (!disposed && request === current) {
          setCapabilities(undefined);
          setFailed(true);
        }
      } finally {
        window.clearTimeout(timeout);
      }
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      request?.abort();
      window.removeEventListener('focus', refresh);
    };
  }, []);
  return { capabilities, failed };
}
