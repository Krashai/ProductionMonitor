// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LineStatus } from './LineStatus';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
afterEach(cleanup);

const now = () => new Date().toISOString();
const isGreen = (container: HTMLElement) => container.querySelector('.bg-emerald-500') !== null;

it('działająca linia świeci na zielono', () => {
  const { container } = render(<LineStatus status isOnline lastSeenAt={now()} />);
  expect(isGreen(container)).toBe(true);
  expect(screen.queryByText('Brak połączenia')).toBeNull();
});

it.each([
  ['odłączony sterownik', false, now()],
  ['martwy gateway', true, '2020-01-01T00:00:00Z'],
])('%s: brak połączenia zamiast zielonego', (_, isOnline, lastSeenAt) => {
  const { container } = render(<LineStatus status isOnline={isOnline} lastSeenAt={lastSeenAt} />);
  expect(isGreen(container)).toBe(false);
  expect(screen.getByText('Brak połączenia')).toBeTruthy();
});
