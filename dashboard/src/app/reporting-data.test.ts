import { beforeEach, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  hall: { findMany: vi.fn() },
  productionPlan: { findMany: vi.fn() },
  machineStatusHistory: { findFirst: vi.fn(), findMany: vi.fn() },
  scrapEvent: { count: vi.fn() },
  $queryRaw: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({ prisma }));
vi.mock('@/lib/auth', () => ({ requirePlanningAccess: vi.fn() }));
vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (load: unknown) => load,
}));

import { getReportingData } from './actions';

const DAY = 24 * 60 * 60 * 1000;
const report = (days: number) => getReportingData(new Date(Date.now() - days * DAY), new Date());

beforeEach(() => {
  vi.stubEnv('REPORTS_ENABLED', 'true');
  prisma.hall.findMany.mockResolvedValue([
    { id: 'h1', name: 'HALA 1', lines: [{ id: 'l1', name: 'LP1', comments: [] }] },
  ]);
  // Plan obejmuje każdy badany okres, linia cały czas pracuje.
  prisma.productionPlan.findMany.mockResolvedValue([
    { startTime: new Date(Date.now() - 60 * DAY), endTime: new Date(Date.now() + DAY) },
  ]);
  prisma.machineStatusHistory.findFirst.mockResolvedValue({ status: true });
  prisma.machineStatusHistory.findMany.mockResolvedValue([]);
  prisma.scrapEvent.count.mockResolvedValue(0);
  prisma.$queryRaw.mockResolvedValue([]);
});

it('porównuje z poprzednim okresem, gdy jest jeszcze w historii', async () => {
  expect((await report(1)).factorySummary?.prevAvgOee).toBe(100);
});

it('nie porównuje z okresem, którego historia jest już skasowana', async () => {
  const { factorySummary } = await report(7);
  expect(factorySummary?.avgOee).toBe(100);
  expect(factorySummary?.prevAvgOee).toBeNull();
});

it('liczy odrzuty linii bez planu', async () => {
  prisma.productionPlan.findMany.mockResolvedValue([]);
  prisma.scrapEvent.count.mockResolvedValue(4);
  const { factorySummary, halls } = await report(1);
  expect(factorySummary?.totalScrap).toBe(4);
  expect(halls[0].topScrapLine).toEqual({ name: 'LP1', count: 4 });
  expect(halls[0].lines[0].stats.oee).toBeNull();
});

it('linia bez odrzutów nie jest liderem odrzutów', async () => {
  expect((await report(1)).halls[0].topScrapLine).toBeNull();
});

it('utrata połączenia przed okresem trafia do raportu jako brak danych', async () => {
  prisma.machineStatusHistory.findFirst.mockResolvedValue({ status: false, isOnline: false });
  const { stats, incidents } = (await report(1)).halls[0].lines[0];
  expect(stats.noDataTimeMs).toBe(stats.plannedTimeMs);
  expect(stats.oee).toBeNull();
  expect(incidents).toEqual([]);
});

it('przy wyłączonych raportach nie odpytuje bazy', async () => {
  vi.stubEnv('REPORTS_ENABLED', undefined);
  vi.clearAllMocks();
  expect(await report(7)).toEqual({ factorySummary: null, halls: [] });
  expect(prisma.hall.findMany).not.toHaveBeenCalled();
});
