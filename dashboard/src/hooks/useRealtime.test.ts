// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useRealtimeUpdates } from './useRealtime';

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

class FakeEventSource {
  static last: FakeEventSource;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() {
    FakeEventSource.last = this;
  }
  close() {}
}

const lineUpdate = () =>
  act(() => FakeEventSource.last.onmessage?.({ data: '{"type":"LINE_UPDATE"}' }));
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('EventSource', FakeEventSource);
  router.refresh.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('łączy serię zdarzeń w jedno odświeżenie', () => {
  renderHook(() => useRealtimeUpdates());
  lineUpdate();
  wait(200);
  lineUpdate();
  wait(499);
  expect(router.refresh).not.toHaveBeenCalled();
  wait(1);
  expect(router.refresh).toHaveBeenCalledTimes(1);
});

it('odświeża co najwyżej po 2 s, gdy zdarzenia nie ustają', () => {
  renderHook(() => useRealtimeUpdates());
  for (let i = 0; i < 30; i++) {
    lineUpdate();
    wait(200);
  }
  expect(router.refresh.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(router.refresh.mock.calls.length).toBeLessThanOrEqual(3);
});
