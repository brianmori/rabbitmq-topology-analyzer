import { useEffect, useEffectEvent } from "react";

const REPORT_OPEN_DELAY_MS = 250;
export const REPORT_WAIT_MESSAGE = "Waiting for the current analysis to finish…";

export function useReportOnOpen(ready: boolean, load: () => void) {
  const loadIfReady = useEffectEvent(() => {
    if (ready) load();
  });

  useEffect(() => {
    if (!ready) return;
    const timer = window.setTimeout(loadIfReady, REPORT_OPEN_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [ready]);
}
