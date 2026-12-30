---
name: verify
description: Sprawdza zmianę w ProductionMonitor przez uruchomienie testów i działającej aplikacji. Użyj przed uznaniem za gotową każdej zmiany w dashboard/ lub gateway/, przed PR i po naprawie błędu. Niepotrzebny przy zmianach samej dokumentacji.
---

# Weryfikacja zmiany

Celem jest dowód, że zmiana działa, oraz próba jej zepsucia. Sam udany build nim nie jest: `next build` pomija błędy typów i lintera.

## 1. Testy zmienionej części

| Część | Polecenia |
| --- | --- |
| `dashboard/` | `npm test` i `npx tsc --noEmit --incremental false` |
| `gateway/backend/` | `python3.11 -m venv /tmp/pm-venv`, instalacja `requirements.txt`, potem `/tmp/pm-venv/bin/python -m unittest discover -s tests` |
| `gateway/frontend/` | `npm run build` |

Naprawiony błąd powinien mieć test, który bez poprawki nie przechodzi.

Linter dashboardu zgłasza 60 zastanych błędów, więc porównuj tylko pliki, które zmieniasz: `npx eslint <pliki>`. Linter w `gateway/frontend` nie działa.

## 2. Działająca aplikacja

`scripts/start-dashboard.sh` stawia dashboard na `http://localhost:3100` z jednorazową bazą i danymi testowymi. Podaje też hasło, adres bazy i miejsce logu. Na koniec uruchom go z argumentem `stop`.

Raporty są domyślnie wyłączone. Aby je sprawdzić, uruchom skrypt z `REPORTS_ENABLED=true`.

Obejrzyj zmienione strony w przeglądarce (Playwright) i sprawdź konsolę oraz log aplikacji. Na co zwrócić uwagę:

- Widok linii działa w obu trybach, `PLAN_MODE` i `NO_PLAN_MODE` (przełącznik na `/config`). HALA 1 ma linie pracujące, stojącą, offline i bez planu.
- Wallboard wisi na ekranach hali, więc sprawdź 1920×1080 i odświeżanie bez przeładowania strony. Zdarzenie wyślesz tak: `curl -X POST localhost:3100/api/notify -H 'X-Notify-Token: test' -H 'Content-Type: application/json' -d '{"type":"REVALIDATE"}'`.
- Daty są zapisywane w UTC, a pokazywane w czasie `Europe/Warsaw`.

Gateway uruchomisz na tej samej bazie: w `gateway/backend` ustaw `DATABASE_URL` podany przez skrypt, `GATEWAY_ADMIN_PASSWORD=test` i `GATEWAY_SECRET_KEY` (min. 32 znaki), potem uruchom `uvicorn app.main:app --port 8000`. Linie testowe mają adres `127.0.0.1`, więc komunikaty o odrzuconym połączeniu są normalne. Odczyt sprawdzisz symulatorem: `snap7.server.Server` z zarejestrowanym blokiem DB, uruchomiony przez `start(1102)`. Blok ustaw dokładnie tak długi, jak wymagają tagi, bo sterownik odrzuca odczyt poza końcem. Nie używaj adresów z `config/settings.json.bak`: to prawdziwe sterowniki.

## 3. Próba zepsucia

Dobierz przypadki do zmiany, na przykład: puste dane, plan przechodzący przez północ, nakładające się plany, powtórzone kliknięcie, zerwane połączenie, wartości skrajne z PLC, wejście bez logowania.

## 4. Wynik

Napisz, co uruchomiłeś i co zobaczyłeś, a przy zmianie widoku dołącz zrzut ekranu. Jeśli czegoś nie dało się sprawdzić, na przykład odczytu z prawdziwego sterownika, powiedz to wprost.

Gdy weryfikacja przepuści błąd, dopisz tutaj, co by go wykryło.
