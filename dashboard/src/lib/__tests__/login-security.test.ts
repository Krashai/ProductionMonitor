import { describe, expect, it } from 'vitest';
import {
  MAX_FAILURES,
  WINDOW_MS,
  isLoginBlocked,
  recordLoginFailure,
  resetLoginFailures,
} from '../login-limit';
import { isUsableSessionSecret } from '../session-secret';

describe('limit logowania', () => {
  it('blokuje tylko adres z serią błędów i odblokowuje go po upływie okna', () => {
    for (let i = 0; i < MAX_FAILURES; i++) {
      expect(isLoginBlocked('10.0.0.5', 1000)).toBe(false);
      recordLoginFailure('10.0.0.5', 1000);
    }
    expect(isLoginBlocked('10.0.0.5', 1000)).toBe(true);
    expect(isLoginBlocked('10.0.0.6', 1000)).toBe(false);
    expect(isLoginBlocked('10.0.0.5', 1000 + WINDOW_MS)).toBe(false);
  });

  it('udane logowanie zeruje licznik', () => {
    for (let i = 0; i < MAX_FAILURES; i++) recordLoginFailure('10.0.0.7', 1000);
    resetLoginFailures('10.0.0.7');
    expect(isLoginBlocked('10.0.0.7', 1000)).toBe(false);
  });
});

describe('sekret sesji', () => {
  it('odrzuca brak, za krótki i publiczny przykład', () => {
    expect(isUsableSessionSecret(undefined)).toBe(false);
    expect(isUsableSessionSecret('krotki')).toBe(false);
    expect(isUsableSessionSecret('wygeneruj_przez_openssl_rand_hex_32')).toBe(false);
    expect(isUsableSessionSecret('a'.repeat(64))).toBe(true);
  });
});
