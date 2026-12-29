import { EventEmitter } from 'events';

// Emiter trzymamy globalnie, także na produkcji: Next.js może wczytać ten moduł
// osobno dla akcji serwerowych i osobno dla /api/events, a kanał musi być jeden.
const globalForEvents = global as unknown as {
  eventEmitter: EventEmitter;
};

export const eventEmitter = globalForEvents.eventEmitter || new EventEmitter();

globalForEvents.eventEmitter = eventEmitter;

/**
 * Typy zdarzeń przesyłanych w systemie
 */
export type RealtimeEvent = {
  type: 'LINE_UPDATE' | 'PLAN_UPDATE' | 'REVALIDATE';
  lineId?: string;
  timestamp: string;
};

/**
 * Funkcja do emitowania zdarzeń do wszystkich połączonych klientów SSE
 */
export function emitRealtimeEvent(event: RealtimeEvent) {
  eventEmitter.emit('data-update', event);
}
