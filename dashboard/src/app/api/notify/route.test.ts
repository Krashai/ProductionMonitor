import { beforeEach, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const { emitRealtimeEvent } = vi.hoisted(() => ({ emitRealtimeEvent: vi.fn() }))
vi.mock('@/lib/events', () => ({ emitRealtimeEvent }))
vi.mock('next/cache', () => ({ revalidateTag: vi.fn() }))

async function notify(lineId: string) {
  vi.stubEnv('NOTIFY_TOKEN', 'test')
  const { POST } = await import('./route')
  return POST(
    new NextRequest('http://localhost/api/notify', {
      method: 'POST',
      headers: { 'x-notify-token': 'test' },
      body: JSON.stringify({ type: 'LINE_UPDATE', lineId }),
    }),
  )
}

beforeEach(() => emitRealtimeEvent.mockClear())

it.each([
  ['CUID z seeda', 'cm4x8k2p90000abcd1234efgh'],
  ['UUID linii dodanej w panelu gatewaya', '3f2b8c1e-9d4a-4e6b-8f1c-2a7d5e9b0c34'],
])('przyjmuje zdarzenie linii: %s', async (_, lineId) => {
  expect((await notify(lineId)).status).toBe(200)
  expect(emitRealtimeEvent).toHaveBeenCalledWith(expect.objectContaining({ lineId }))
})

it('odrzuca dowolny inny tekst', async () => {
  expect((await notify('x\nfałszywy wpis w logu')).status).toBe(400)
  expect(emitRealtimeEvent).not.toHaveBeenCalled()
})
