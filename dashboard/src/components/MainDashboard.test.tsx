// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MainDashboard } from './MainDashboard';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/hooks/useRealtime', () => ({
  useRealtimeUpdates: () => ({ status: 'connected', lastEventAt: null }),
}));

const halls = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: `h${i + 1}`, name: `HALA ${i + 1}`, lines: [] }));
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const currentHall = () => screen.getByRole('heading', { level: 2 }).textContent;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('zmienia halę co 10 s mimo ciągłego odświeżania danych', () => {
  const { rerender } = render(<MainDashboard halls={halls(3)} mode="PLAN_MODE" showReports={false} />);
  for (let i = 0; i < 12; i++) {
    wait(1000);
    rerender(<MainDashboard halls={halls(3)} mode="PLAN_MODE" showReports={false} />);
  }
  expect(currentHall()).toBe('HALA 2');
});

it('hala wybrana ręcznie jest widoczna pełne 10 s', () => {
  render(<MainDashboard halls={halls(3)} mode="PLAN_MODE" showReports={false} />);
  wait(9000);
  fireEvent.click(screen.getByRole('button', { name: 'HALA 3' }));
  wait(9000);
  expect(currentHall()).toBe('HALA 3');
  wait(1500);
  expect(currentHall()).toBe('HALA 1');
});

it('pokazuje istniejącą halę, gdy ostatnia zniknęła z bazy', () => {
  const { rerender } = render(<MainDashboard halls={halls(3)} mode="PLAN_MODE" showReports={false} />);
  fireEvent.click(screen.getByRole('button', { name: 'HALA 3' }));
  rerender(<MainDashboard halls={halls(2)} mode="PLAN_MODE" showReports={false} />);
  expect(currentHall()).toBe('HALA 1');
});

it('pokazuje link do raportów tylko wtedy, gdy są włączone', () => {
  const { rerender } = render(<MainDashboard halls={halls(1)} mode="PLAN_MODE" showReports={false} />);
  expect(screen.queryByRole('link', { name: 'Raporty' })).toBeNull();
  rerender(<MainDashboard halls={halls(1)} mode="PLAN_MODE" showReports />);
  expect(screen.getByRole('link', { name: 'Raporty' })).toBeTruthy();
});
