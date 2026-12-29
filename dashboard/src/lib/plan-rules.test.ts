import { describe, expect, test } from 'vitest';
import {
  findOverlapsInFile,
  rangesOverlap,
  splitImportConflicts,
  validatePlan,
} from './plan-rules';
import type { ImportConflict, ImportRow } from './import-types';

const at = (day: number, hour: number) => new Date(2026, 4, day, hour);
const range = (day: number, from: number, to: number) => ({
  startTime: at(day, from),
  endTime: at(day, to),
});
const row = (id: string, lineId: string, day: number, from: number, to: number): ImportRow => ({
  id, lineId, lineName: lineId, resource: lineId, productIndex: id, plannedSpeed: 10,
  ...range(day, from, to),
});
const plan = (id: string, lineId: string, day: number, from: number, to: number): ImportConflict => ({
  id, lineId, lineName: lineId, productIndex: id, ...range(day, from, to),
});
const ids = (items: { id: string }[]) => items.map((i) => i.id);

test('stykające się plany nie kolidują', () => {
  expect(rangesOverlap(range(4, 8, 16), range(4, 16, 20))).toBe(false);
  expect(rangesOverlap(range(4, 8, 16), range(4, 15, 20))).toBe(true);
});

test('validatePlan odrzuca złe czasy i prędkości', () => {
  expect(validatePlan({ ...range(4, 8, 16), plannedSpeed: 50 })).toBeNull();
  expect(validatePlan({ ...range(4, 8, 8), plannedSpeed: 50 })).toMatch(/Koniec/);
  expect(validatePlan({ startTime: new Date(NaN), endTime: at(4, 8), plannedSpeed: 50 })).toMatch(/data/);
  for (const plannedSpeed of [0, -5, NaN, 10001]) {
    expect(validatePlan({ ...range(4, 8, 16), plannedSpeed })).toMatch(/Prędkość/);
  }
});

describe('splitImportConflicts', () => {
  test('nie rusza planów, które leżą w zakresie dat pliku, ale z niczym nie kolidują', () => {
    const rows = [row('pon', 'A', 4, 8, 16), row('pt', 'B', 8, 8, 16)];
    const existing = [
      plan('sroda-A', 'A', 6, 8, 16),
      plan('pon-B', 'B', 4, 8, 16),
      plan('pon-A', 'A', 4, 12, 20),
    ];
    const result = splitImportConflicts(rows, existing);
    expect(ids(result.conflictingExisting)).toEqual(['pon-A']);
    expect(ids(result.conflictingNew)).toEqual(['pon']);
    expect(ids(result.newRows)).toEqual(['pt']);
  });
});

describe('findOverlapsInFile', () => {
  test('wykrywa nakładanie na tej samej linii, także z planem sprzed kilku wierszy', () => {
    const rows = [
      row('dlugi', 'A', 4, 6, 20),
      row('krotki', 'A', 4, 7, 8),
      row('pozny', 'A', 4, 18, 22),
      row('styk', 'A', 4, 22, 23),
      row('inna', 'B', 4, 6, 20),
    ];
    expect(findOverlapsInFile(rows).map((o) => [o.first.id, o.second.id])).toEqual([
      ['dlugi', 'krotki'],
      ['dlugi', 'pozny'],
    ]);
  });
});
