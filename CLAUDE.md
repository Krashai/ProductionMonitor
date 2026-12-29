# ProductionMonitor

Monitoring linii produkcyjnych. `gateway/` (FastAPI + React) czyta sterowniki Siemens S7 i zapisuje do wspólnej bazy TimescaleDB. `dashboard/` (Next.js 15, Prisma) czyta tę bazę, pokazuje stan linii na ekranach hali i zarządza planem produkcji. Interfejs, komentarze i commity są po polsku.

## Praca

- Zanim uznasz zmianę w kodzie za gotową, użyj skilla `verify`.
- Małe zmiany rób od razu. Osobny plan pisz przy dużych funkcjach i zmianach schematu bazy.
- Gdy popełnisz błąd, którego kod sam nie podpowiada, dopisz regułę do „Pułapek” zamiast poprawiać go tylko w rozmowie. Usuń regułę, która przestała być potrzebna.

## Pułapki

- Schemat bazy wdraża `dashboard/init-db.sh` przez `prisma db push`; migracji nie ma.
- `gateway/backend/app/db/models.py` i `dashboard/prisma/schema.prisma` opisują wspólne tabele. Zmieniaj oba razem.
- Historia statusów i braków jest celowo kasowana po 7 dniach (`dashboard/prisma/init_timescale.sql`). To wystarcza, więc nie wydłużaj retencji i nie projektuj raportów z dłuższego okresu.
- W `/api/notify` najpierw `revalidateTag('halls-data')`, potem wysłanie zdarzenia. Odwrotna kolejność pokazuje stare dane.
- Zbocze sygnału braków wykrywa gateway. Dashboard ufa wpisom `ScrapEvent` i nie liczy ich ponownie.
- Wpis historii z `isOnline = false` znaczy „brak danych”, a jego `status` i `speed` są tylko wypełnieniem. Licząc czas pracy lub postoju z historii, użyj `buildStateIntervals` (`dashboard/src/lib/reporting/oee.ts`).
- Próg `MIN_DISPLAY_SPEED` dotyczy tylko wyświetlania. W bazie zostają surowe wartości.
- Kolumny dat bez strefy (`startTime`, `lastSeenAt`) zawierają UTC. Z Pythona zapisuj je bez `tzinfo`, bo inaczej Postgres przeliczy je na czas lokalny.
- Próg offline (60 s) jest w trzech miejscach: `useLineStaleness.ts`, `oee.ts` i `worker.py`. Zmieniaj je razem. Musi być dłuższy niż dwa odświeżenia strony (`FALLBACK_POLL_MS`). Inaczej sprawne linie migają jako odłączone.
- `update.sh` zna nazwy kontenerów i usług z `docker-compose.yml`, strony dashboardu i wymagane wartości `.env`. Zmieniając je, popraw też skrypt i uruchom `scripts/test-update.sh`.
- Backend gatewaya wymaga Pythona 3.11, jak w Dockerfile. Na 3.13 `python-snap7==1.3` się nie importuje.

## Granice

- System działa na produkcji, na Raspberry Pi. Bez wyraźnej zgody nie łącz się ze sterownikami (`10.3.0.x`) ani z produkcyjną bazą i niczego nie wdrażaj.
- Zmianę schematu, która może usunąć dane, najpierw uzgodnij.
- Nie commituj `.env` ani haseł.

Szczegóły, gdy są potrzebne: `gateway/AGENT_CONTEXT.md`, `dashboard/AGENT_CONTEXT.md`, `docs/P0-FRONTEND-RELIABILITY.md`, `dashboard/REVERSE_PROXY.md`.
