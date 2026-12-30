import { expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  hall: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({ prisma }));
vi.mock('@/lib/auth', () => ({ requirePlanningAccess: vi.fn() }));
vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (load: unknown) => load,
}));

import { getHallsWithLines } from './actions';

it('dołącza ostatni wpis linii bez wczytywania całej historii', async () => {
  prisma.hall.findMany.mockResolvedValue([
    { id: 'h1', name: 'HALA 1', lines: [{ id: 'l1', name: 'LP1' }, { id: 'l2', name: 'LP2' }] },
  ]);
  const time = new Date('2026-12-29T12:00:00Z');
  prisma.$queryRaw.mockResolvedValue([{ lineId: 'l2', time, status: true, speed: 42 }]);

  const [hall] = await getHallsWithLines();

  // Zagnieżdżone `history` z `take: 1` wczytuje w Prismie wszystkie wpisy.
  expect(prisma.hall.findMany.mock.calls[0][0].include.lines.select).not.toHaveProperty('history');
  expect(hall.lines[0].history).toEqual([]);
  expect(hall.lines[1].history).toEqual([
    { lineId: 'l2', time: time.toISOString(), status: true, speed: 42 },
  ]);
});
