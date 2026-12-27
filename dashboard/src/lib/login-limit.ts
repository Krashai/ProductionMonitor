/**
 * Blokuje adres po serii nieudanych logowań. Stan w pamięci wystarcza:
 * dashboard działa jako jeden proces.
 */

export const MAX_FAILURES = 10;
export const WINDOW_MS = 5 * 60 * 1000;

const failures = new Map<string, number[]>();

function prune(now: number): void {
  for (const [client, times] of failures) {
    const recent = times.filter((t) => t > now - WINDOW_MS);
    if (recent.length > 0) failures.set(client, recent);
    else failures.delete(client);
  }
}

export function isLoginBlocked(client: string, now = Date.now()): boolean {
  prune(now);
  return (failures.get(client)?.length ?? 0) >= MAX_FAILURES;
}

export function recordLoginFailure(client: string, now = Date.now()): void {
  failures.set(client, [...(failures.get(client) ?? []), now]);
}

export function resetLoginFailures(client: string): void {
  failures.delete(client);
}
