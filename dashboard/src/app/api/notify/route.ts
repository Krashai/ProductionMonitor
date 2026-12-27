import { emitRealtimeEvent, type RealtimeEvent } from '@/lib/events'
import { NextRequest, NextResponse } from 'next/server'
import { revalidateTag } from 'next/cache'
import { timingSafeEqual } from 'crypto'

const ALLOWED_TYPES: ReadonlyArray<RealtimeEvent['type']> = [
  'LINE_UPDATE',
  'PLAN_UPDATE',
  'REVALIDATE',
]

// Linie z seeda mają CUID, a dodane w panelu gatewaya UUID.
const LINE_ID_PATTERN =
  /^(c[a-z0-9]{20,30}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/

const NOTIFY_TOKEN = process.env.NOTIFY_TOKEN

if (!NOTIFY_TOKEN && process.env.NODE_ENV !== 'production') {
  console.warn(
    '[notify] NOTIFY_TOKEN is not set — /api/notify will accept any request (dev mode). Set it in production.',
  )
}

function verifyToken(req: NextRequest): boolean {
  if (!NOTIFY_TOKEN) {
    if (process.env.NODE_ENV === 'production') {
      // Fail-fast przy żądaniu: w produkcji bez tokenu odmawiamy obsługi —
      // throw daje 500 na każdą próbę. Sprawdzenie TUTAJ, nie w module scope,
      // bo `next build` ewaluuje moduł (collecting page data) zanim
      // NOTIFY_TOKEN zostanie wstrzyknięty w runtime przez compose.
      throw new Error(
        '[notify] NOTIFY_TOKEN must be set in production. Refusing to handle requests.',
      )
    }
    // Dev convenience: brak tokenu = przepuszczamy (warning na starcie).
    return true
  }

  const provided = req.headers.get('x-notify-token') ?? ''
  const expected = NOTIFY_TOKEN

  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

/**
 * POST /api/notify
 *
 * Odbiera powiadomienia od gateway i emituje je do klientów SSE.
 *
 * Niezawodność:
 * - Wymaga nagłówka X-Notify-Token zgodnego z env NOTIFY_TOKEN. Bez
 *   tego każdy w sieci wewnętrznej mógł fałszować zdarzenia lub
 *   masowo wywoływać refreshe.
 * - Unieważniamy cache ('halls-data') PRZED wysłaniem eventu. Inaczej
 *   klient dostaje event, wywołuje router.refresh(), a serwer wraca
 *   stare dane z unstable_cache aż do czasu revalidate — wyścig z
 *   widocznym opóźnieniem.
 */
export async function POST(req: NextRequest) {
  if (!verifyToken(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const body = await req.json()
    const { type, lineId } = body as { type?: string; lineId?: string }

    if (!type || !ALLOWED_TYPES.includes(type as RealtimeEvent['type'])) {
      return NextResponse.json({ error: 'Invalid event type' }, { status: 400 })
    }

    // Walidacja formatu chroni przed wstrzyknięciem do logów i zdarzeń.
    if (lineId !== undefined && !LINE_ID_PATTERN.test(lineId)) {
      return NextResponse.json({ error: 'Invalid lineId' }, { status: 400 })
    }

    // Najpierw unieważnienie cache, potem broadcast — kolejność istotna.
    revalidateTag('halls-data')

    emitRealtimeEvent({
      type: type as RealtimeEvent['type'],
      lineId,
      timestamp: new Date().toISOString(),
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Notify Error:', error)
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 })
  }
}

/**
 * Legacy: GET revalidate trigger.
 */
export async function GET(req: NextRequest) {
  if (!verifyToken(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  revalidateTag('halls-data')
  emitRealtimeEvent({ type: 'REVALIDATE', timestamp: new Date().toISOString() })
  return NextResponse.json({ message: 'Legacy revalidate triggered' })
}
