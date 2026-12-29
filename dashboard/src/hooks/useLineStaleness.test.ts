// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLineStaleness } from './useLineStaleness';
import { FALLBACK_POLL_MS } from './useRealtime';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const staleAfter = (seconds: number) => {
  const lastSeenAt = new Date().toISOString();
  const { result } = renderHook(() => useLineStaleness(lastSeenAt));
  act(() => vi.advanceTimersByTime(seconds * 1000));
  return result.current;
};

it('zdrowa linia nie znika między odświeżeniami strony', () => {
  // Najstarszy możliwy sygnał: zapis gatewaya co ok. 11 s, pamięć podręczna
  // oddająca dane z poprzedniego odświeżenia i czekanie na następne.
  expect(staleAfter(11 + (2 * FALLBACK_POLL_MS) / 1000)).toBe(false);
});

it('po ustaniu sygnału linia jest offline najpóźniej po 65 s', () => {
  expect(staleAfter(65)).toBe(true);
});

it('linia bez żadnego sygnału jest offline', () => {
  expect(renderHook(() => useLineStaleness(null)).result.current).toBe(true);
});
