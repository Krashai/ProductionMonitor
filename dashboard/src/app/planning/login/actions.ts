'use server';

import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  PLANNING_COOKIE_NAME,
  PLANNING_SESSION_DURATION_MS,
  signSession,
  verifyPassword,
} from '@/lib/auth';
import {
  isLoginBlocked,
  recordLoginFailure,
  resetLoginFailures,
} from '@/lib/login-limit';

/**
 * Server action wywoływany z formularza /planning/login.
 * Po sukcesie ustawia HMAC-podpisane cookie sesji i przekierowuje na /planning.
 * Po błędzie wraca do /planning/login z parametrem ?error=invalid,
 * a po serii błędów z tego samego adresu ?error=blocked.
 */
export async function loginPlanning(formData: FormData) {
  // X-Real-IP ustawia nginx, a przy wejściu bezpośrednio na port 3001
  // zostaje adres dopisany przez Next.js do X-Forwarded-For.
  const requestHeaders = await headers();
  const client =
    requestHeaders.get('x-real-ip') ??
    requestHeaders.get('x-forwarded-for') ??
    'unknown';
  if (isLoginBlocked(client)) {
    redirect('/planning/login?error=blocked');
  }

  const password = String(formData.get('password') ?? '');

  if (!password || !verifyPassword(password)) {
    recordLoginFailure(client);
    console.warn(`Nieudane logowanie do /planning z ${client}`);
    redirect('/planning/login?error=invalid');
  }

  resetLoginFailures(client);

  const expiresAt = Date.now() + PLANNING_SESSION_DURATION_MS;
  const token = signSession(expiresAt);

  // Flaga Secure: domyślnie true w produkcji (HTTPS). Gdy dashboard jest
  // wystawiony po zwykłym HTTP (np. nginx :80 dla sieci operatorów),
  // ustaw PLANNING_COOKIE_INSECURE=true — inaczej przeglądarka odrzuci
  // cookie sesji i logowanie nie zadziała.
  const secureCookie =
    process.env.NODE_ENV === 'production' &&
    process.env.PLANNING_COOKIE_INSECURE !== 'true';

  const cookieStore = await cookies();
  cookieStore.set(PLANNING_COOKIE_NAME, token, {
    httpOnly: true,
    secure: secureCookie,
    sameSite: 'lax',
    maxAge: Math.floor(PLANNING_SESSION_DURATION_MS / 1000),
    path: '/',
  });

  redirect('/planning');
}

/**
 * Wylogowanie — czyści cookie sesji, wraca na monitor.
 */
export async function logoutPlanning() {
  const cookieStore = await cookies();
  cookieStore.delete(PLANNING_COOKIE_NAME);
  redirect('/');
}
