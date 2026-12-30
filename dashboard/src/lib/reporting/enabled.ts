/**
 * Raporty są tymczasowo wyłączone, żeby nie obciążały Raspberry Pi.
 * Włącza je REPORTS_ENABLED=true w `.env` i `docker compose up -d dashboard-app`.
 * Czytane przy każdym żądaniu, więc nie wymaga ponownego budowania obrazu.
 */
export const reportsEnabled = () => process.env.REPORTS_ENABLED === 'true';
