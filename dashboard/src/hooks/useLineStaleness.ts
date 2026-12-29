'use client';

import { useEffect, useState } from 'react';

// Po tylu ms ciszy linia jest offline, nawet gdy w bazie zostało isOnline = true
// (martwy gateway nie zdąży go zmienić). Zdrowa linia może mieć tu sygnał sprzed
// ok. 41 s: zapis gatewaya co ok. 11 s plus dwa odświeżenia strony po 15 s, bo
// pamięć podręczna najpierw oddaje poprzednie dane.
const STALE_THRESHOLD_MS = 60_000;
const CHECK_INTERVAL_MS = 5_000;

export function useLineStaleness(lastSeenAt: string | null): boolean {
  // Pierwszy render musi być taki sam na serwerze i w przeglądarce,
  // więc wynik zależny od zegara liczymy dopiero w efekcie.
  const [isStale, setIsStale] = useState(false);

  useEffect(() => {
    const lastSeenMs = lastSeenAt ? new Date(lastSeenAt).getTime() : 0;
    const check = () => {
      setIsStale(!lastSeenMs || Date.now() - lastSeenMs > STALE_THRESHOLD_MS);
    };
    check();
    const interval = setInterval(check, CHECK_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [lastSeenAt]);

  return isStale;
}
