// Wartość z dawnego .env.example. Jest publiczna, więc nie chroni sesji.
const PUBLIC_EXAMPLE_SECRET = 'wygeneruj_przez_openssl_rand_hex_32';

/** Wspólna reguła dla auth.ts (Node) i middleware.ts (edge). */
export function isUsableSessionSecret(
  secret: string | undefined
): secret is string {
  return !!secret && secret.length >= 32 && secret !== PUBLIC_EXAMPLE_SECRET;
}
