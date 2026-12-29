// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const addDowntimeComment = vi.hoisted(() => vi.fn(async () => ({ success: true })));
vi.mock('@/app/actions', () => ({ addDowntimeComment, updateDowntimeComment: vi.fn() }));
vi.mock('@/hooks/useRealtime', () => ({
  useRealtimeUpdates: () => ({ status: 'connected', lastEventAt: null }),
}));
vi.mock('./KPICard', () => ({
  KPICard: ({ label, value }: { label: string; value: number }) => <p>{`${label}: ${value}`}</p>,
}));

import { LineDiagnostics } from './LineDiagnostics';

const at = (hhmm: string) => new Date(`2026-01-10T${hhmm}:00Z`).toISOString();
const plan = (id: string, start: string, end: string) => ({
  id, productIndex: id, plannedSpeed: 80, startTime: at(start), endTime: at(end),
});
const show = (plans: unknown[], history: [string, boolean, number, boolean?][], lastSeenAt = '12:00') =>
  render(
    <LineDiagnostics
      lineId="l1"
      initialPlans={plans}
      initialHistory={history.map(([time, status, speed, isOnline = true]) => ({ time: at(time), status, speed, isOnline }))}
      initialComments={[]}
      from={at('00:00')}
      to={at('20:00')}
      lastSeenAt={at(lastSeenAt)}
    />,
  );
const segments = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>('.bg-emerald-500, .bg-rose-500, .bg-slate-300')]
    .filter((el) => el.style.width)
    .map((el) => [el.className.includes('bg-rose-500') ? 'postój' : el.className.includes('bg-slate-300') ? 'brak danych' : 'praca', Math.round(parseFloat(el.style.width))]);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at('12:00'));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('oś czasu kończy się na teraz, a przyszłe plany są widoczne', () => {
  const { container } = show(
    [plan('TERAZ', '10:00', '14:00'), plan('PÓŹNIEJ', '15:00', '18:00')],
    [['09:00', true, 80], ['11:00', false, 0]],
  );
  // Plan trwa 4 h: godzina pracy, godzina postoju, reszta pusta.
  expect(segments(container)).toEqual([['praca', 25], ['postój', 25]]);
  expect(screen.getByText('PÓŹNIEJ')).toBeTruthy();
});

it('dostępność zależy tylko od statusu, tak jak w raporcie', () => {
  show([plan('P', '10:00', '12:00')], [['09:00', true, 0]]);
  expect(screen.getByText('Dostępność: 100')).toBeTruthy();
});

it('nakładające się plany nie liczą czasu podwójnie', () => {
  show(
    [plan('A', '08:00', '12:00'), plan('B', '10:00', '12:00')],
    [['07:00', true, 80], ['10:00', false, 0]],
  );
  expect(screen.getByText('Dostępność: 50')).toBeTruthy();
});

it('kliknięcie postoju opisuje cały postój', () => {
  const { container } = show(
    [plan('P', '08:00', '14:00')],
    [['07:00', true, 80], ['09:00', false, 0], ['10:30', true, 80]],
  );
  const stop = [...container.querySelectorAll<HTMLElement>('.bg-rose-500')].find((el) => el.style.width)!;
  fireEvent.mouseDown(stop);
  fireEvent.mouseUp(stop);
  fireEvent.change(screen.getByPlaceholderText('Wpisz przyczynę...'), { target: { value: 'awaria' } });
  fireEvent.click(screen.getByRole('button', { name: /Zatwierdź opis/ }));
  expect(addDowntimeComment).toHaveBeenCalledWith({
    lineId: 'l1', startTime: new Date(at('09:00')), endTime: new Date(at('10:30')), comment: 'awaria',
  });
});

it('czas bez połączenia jest osobny na osi i nie da się go opisać jako postój', () => {
  const { container } = show(
    [plan('P', '08:00', '12:00')],
    [['07:00', true, 80], ['09:00', false, 0, false], ['11:00', false, 0]],
  );
  expect(segments(container)).toEqual([['praca', 25], ['brak danych', 50], ['postój', 25]]);
  expect(screen.getByText('Dostępność: 50')).toBeTruthy();
  expect(screen.getByText('Wydajność: 100')).toBeTruthy();
  expect(screen.getByText('Przestoje: 1')).toBeTruthy();
  const gap = [...container.querySelectorAll<HTMLElement>('.bg-slate-300')].find((el) => el.style.width)!;
  fireEvent.mouseDown(gap);
  fireEvent.mouseUp(gap);
  expect(screen.queryByPlaceholderText('Wpisz przyczynę...')).toBeNull();
});

it('po wyłączeniu gatewaya oś pokazuje brak danych od ostatniego sygnału', () => {
  const { container } = show([plan('P', '08:00', '12:00')], [['07:00', true, 80]], '10:00');
  expect(segments(container)).toEqual([['praca', 50], ['brak danych', 50]]);
  expect(screen.getByText('Wydajność: 100')).toBeTruthy();
});

it('plan w całości bez danych nie pokazuje zera', () => {
  show([plan('P', '08:00', '12:00')], [['07:00', false, 0, false]]);
  expect(screen.getByText('Dostępność: null')).toBeTruthy();
  expect(screen.getByText('Wydajność: null')).toBeTruthy();
});
