// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const getReportingData = vi.hoisted(() => vi.fn());
vi.mock('@/app/actions', () => ({ getReportingData }));

import { ReportingDashboard } from './ReportingDashboard';

afterEach(cleanup);

const failures = {
  'błąd bazy': () => getReportingData.mockResolvedValueOnce({ factorySummary: null, halls: [] }),
  'brak połączenia z serwerem': () => getReportingData.mockRejectedValueOnce(new Error('sieć')),
};

it.each(Object.entries(failures))('%s pokazuje komunikat i pozwala ponowić', async (_, fail) => {
  fail();
  render(<ReportingDashboard />);
  expect(await screen.findByText(/Nie udało się przygotować raportu/)).toBeTruthy();

  getReportingData.mockResolvedValueOnce({
    factorySummary: {
      avgOee: 91.5, prevAvgOee: null, totalScrap: 0,
      healthDistribution: { green: 0, yellow: 0, red: 0, total: 0 },
    },
    halls: [],
  });
  fireEvent.click(screen.getByRole('button', { name: 'Spróbuj ponownie' }));
  expect(await screen.findByText('91.5%')).toBeTruthy();
  expect(screen.queryByText(/Nie udało się/)).toBeNull();
});
