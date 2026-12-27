/**
 * Reguły planu produkcji wspólne dla formularza, wykresu i importu.
 * Czyste funkcje, bez bazy.
 */

import type { ImportConflict, ImportOverlap, ImportRow } from './import-types';

export const MAX_PLANNED_SPEED = 10000; // m/min

interface TimeRange {
  startTime: Date | string;
  endTime: Date | string;
}

const ms = (value: Date | string): number => new Date(value).getTime();

/** Plany, które tylko się stykają (koniec = początek), nie kolidują. */
export function rangesOverlap(a: TimeRange, b: TimeRange): boolean {
  return ms(a.startTime) < ms(b.endTime) && ms(a.endTime) > ms(b.startTime);
}

export function isValidSpeed(speed: number): boolean {
  return Number.isFinite(speed) && speed > 0 && speed <= MAX_PLANNED_SPEED;
}

/** Zwraca komunikat błędu albo null, gdy plan jest poprawny. */
export function validatePlan(
  plan: TimeRange & { plannedSpeed: number }
): string | null {
  const start = ms(plan.startTime);
  const end = ms(plan.endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return 'Nieprawidłowa data planu.';
  }
  if (end <= start) return 'Koniec musi być po rozpoczęciu.';
  if (!isValidSpeed(plan.plannedSpeed)) {
    return `Prędkość musi być większa od 0 i nie większa niż ${MAX_PLANNED_SPEED} m/min.`;
  }
  return null;
}

/**
 * Dzieli import na wiersze wolne i kolidujące. Do usunięcia trafiają tylko
 * istniejące plany, które nachodzą na wiersz z pliku na tej samej linii.
 */
export function splitImportConflicts<T extends ImportConflict>(
  rows: ImportRow[],
  existing: T[]
): { newRows: ImportRow[]; conflictingNew: ImportRow[]; conflictingExisting: T[] } {
  const collides = (row: ImportRow, plan: T) =>
    row.lineId === plan.lineId && rangesOverlap(row, plan);

  return {
    newRows: rows.filter((r) => !existing.some((p) => collides(r, p))),
    conflictingNew: rows.filter((r) => existing.some((p) => collides(r, p))),
    conflictingExisting: existing.filter((p) => rows.some((r) => collides(r, p))),
  };
}

/** Znajduje wiersze pliku, które nachodzą na wcześniejszy wiersz tej samej linii. */
export function findOverlapsInFile(rows: ImportRow[]): ImportOverlap[] {
  const sorted = [...rows].sort((a, b) => ms(a.startTime) - ms(b.startTime));
  // Wiersz, który na danej linii kończy się najpóźniej.
  const latest = new Map<string, ImportRow>();
  const overlaps: ImportOverlap[] = [];

  for (const row of sorted) {
    const previous = latest.get(row.lineId);
    if (previous && rangesOverlap(previous, row)) {
      overlaps.push({ first: previous, second: row });
    }
    if (!previous || ms(row.endTime) > ms(previous.endTime)) {
      latest.set(row.lineId, row);
    }
  }
  return overlaps;
}
