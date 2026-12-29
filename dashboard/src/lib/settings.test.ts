import { beforeEach, expect, it, vi } from 'vitest';

const { findUnique, upsert, emitRealtimeEvent } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  upsert: vi.fn(),
  emitRealtimeEvent: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({ prisma: { appSetting: { findUnique, upsert } } }));
vi.mock('@/lib/events', () => ({ emitRealtimeEvent }));
// Jak w Next.js: wynik zostaje w pamięci, a rzucony błąd nie.
vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (load: () => Promise<unknown>) => {
    let saved: { value: unknown } | undefined;
    return async () => (saved ??= { value: await load() }).value;
  },
}));

import { getAppMode, setAppMode } from './settings';

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));

it('po chwilowej awarii bazy wraca do zapisanego trybu', async () => {
  findUnique.mockRejectedValueOnce(new Error('baza nie działa'));
  findUnique.mockResolvedValue({ value: 'NO_PLAN_MODE' });
  expect(await getAppMode()).toBe('PLAN_MODE');
  expect(await getAppMode()).toBe('NO_PLAN_MODE');
});

it('zmiana trybu powiadamia ekrany', async () => {
  await setAppMode('NO_PLAN_MODE');
  expect(emitRealtimeEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'REVALIDATE' }));
});
