import os
import requests
import time
import threading
import asyncio
import traceback
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import snap7
from app.core.models import PLCConfig
from app.plc.utils import compute_read_window, decode_tag_value
from app.api.websocket import manager as ws_manager
from app.db.session import SessionLocal
from app.db.models import Line, MachineStatusHistory, ScrapEvent

NOTIFY_TOKEN = os.getenv("NOTIFY_TOKEN")
NOTIFY_URL = "http://dashboard-app:3000/api/notify"

# Fire-and-forget pool dla notify: HTTP POST nie może blokować pętli PLC.
# Wcześniej synchroniczny request z timeout=0.5s mógł zatrzymać poll na 2-4s
# przy wolnym dashboardzie — całkowicie podkopując poll_rate=1s.
# max_workers=4 wystarczy na nasz wolumen eventów (publish-on-change, nie poll).
_NOTIFY_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="notify")

def _send_notify(payload: dict, headers: dict):
    """Wykonuje POST z retry tylko dla 5xx/network errors. 4xx wychodzi natychmiast
    (401/400 nie naprawi retry). Każdy fail logowany — operator dowie się o ciszy."""
    for attempt in (1, 2):
        try:
            resp = requests.post(NOTIFY_URL, json=payload, headers=headers, timeout=1.0)
            if 500 <= resp.status_code < 600:
                # transient — spróbuj drugi raz
                if attempt == 2:
                    print(
                        f"notify {payload.get('type')} line={payload.get('lineId')} HTTP {resp.status_code} after retry",
                        flush=True,
                    )
                continue
            if resp.status_code >= 400:
                # 4xx — nie naprawi się przez retry (np. 401 brak tokenu)
                print(
                    f"notify {payload.get('type')} line={payload.get('lineId')} HTTP {resp.status_code}: {resp.text[:200]}",
                    flush=True,
                )
                return
            return  # 2xx/3xx success
        except requests.exceptions.RequestException as e:
            if attempt == 2:
                print(
                    f"notify {payload.get('type')} line={payload.get('lineId')} FAILED after retry: {e}",
                    flush=True,
                )

def notify_dashboard(event_type: str, line_id: str):
    """Submit notify do background pool — wraca natychmiast, nie blokuje workera."""
    headers = {"Content-Type": "application/json"}
    if NOTIFY_TOKEN:
        headers["X-Notify-Token"] = NOTIFY_TOKEN
    payload = {"type": event_type, "lineId": line_id}
    try:
        _NOTIFY_POOL.submit(_send_notify, payload, headers)
    except RuntimeError:
        # Pool został zamknięty (shutdown w trakcie) — log i kontynuuj.
        print(f"notify {event_type} line={line_id}: executor shut down", flush=True)

# Nazwy tagów porównujemy bez wielkości liter. Pierwsza znaleziona wygrywa.
STATUS_TAGS = ("status", "state", "state2")
SPEED_TAG = "speed"
SCRAP_TAGS = ("scrap", "scrap_pulse")

# Linia bez tagu statusu pracuje od tej prędkości (m/min).
# Ta sama wartość co MIN_DISPLAY_SPEED w dashboard/src/lib/speed.ts.
MIN_RUNNING_SPEED = 1.0

RECONNECT_SECONDS = 5.0
# Tyle ciszy oznacza w historii brak danych. Ten sam próg co na ekranach hali
# (useLineStaleness.ts) i w raporcie (oee.ts).
NO_DATA_AFTER_SECONDS = 60.0


def _as_utc(value):
    """Kolumny bez strefy zawierają UTC."""
    if value is None or value.tzinfo is not None:
        return value
    return value.replace(tzinfo=timezone.utc)


def _is_on(value) -> bool:
    return str(value).lower() in ("true", "1")


def read_status_and_speed(cycle: dict, has_status_tag: bool):
    """Zwraca (status, prędkość) z jednego odczytu; None oznacza brak danych.

    `has_status_tag` odróżnia linię bez tagu statusu od nieudanego odczytu
    tego tagu: tylko w pierwszym przypadku status wynika z prędkości.
    """
    by_name = {}
    for name, value in cycle.items():
        by_name.setdefault(name.lower(), value)

    speed = by_name.get(SPEED_TAG)
    if speed is not None:
        # Prędkość nie może być ujemna — szum czujnika obcinamy do 0.0 przed
        # deadbandem i zapisem do bazy (próg wyświetlania <1 to reguła dashboardu).
        speed = max(0.0, float(speed))

    status = next((_is_on(by_name[n]) for n in STATUS_TAGS if n in by_name), None)
    if status is None and not has_status_tag and speed is not None:
        status = speed >= MIN_RUNNING_SPEED
    return status, speed


class PLCWorker(threading.Thread):
    def __init__(self, config: PLCConfig, loop: asyncio.AbstractEventLoop, poll_rate: float = 1.0):
        super().__init__(daemon=True)
        self.config = config
        self.loop = loop
        self.poll_rate = poll_rate
        # Event zamiast flagi, bo przerywa też czekanie między odczytami.
        self._stop_requested = threading.Event()
        self._has_status_tag = any(t.name.lower() in STATUS_TAGS for t in config.tags)
        self.client = snap7.client.Client()
        self.last_values = {}  # Cache dla mechanizmu publish-on-change
        self.line_internal_id = None
        self.last_db_online_status = None
        # Throttle dla touch_last_seen — heartbeat zapisujemy max raz na 10s,
        # żeby nie spamować bazą przy poll_rate=1s.
        self._last_seen_written_at = 0.0
        # Początek trwającej utraty połączenia i czy jest już w historii.
        self._lost_at = None
        self._loss_recorded = False
        self._gateway_gap_checked = False

    def connect(self):
        """Próba połączenia ze sterownikiem PLC."""
        if not self.client.get_connected():
            try:
                # Lokalny symulator słucha na 1102. Port trzeba podać tutaj, bo
                # `connect` nadpisuje ten ustawiony wcześniej przez `set_param`.
                port = 1102 if self.config.ip == "127.0.0.1" else 102
                self.client.connect(self.config.ip, self.config.rack, self.config.slot, tcpport=port)
                self.config.online = True
            except Exception as e:
                self.config.online = False
                return False
        return True

    def find_line_id(self):
        """Pobiera wewnętrzne ID linii z bazy danych na podstawie plcId."""
        if self.line_internal_id:
            return True
        
        db = SessionLocal()
        try:
            line = db.query(Line).filter(Line.plcId == self.config.id).first()
            if line:
                self.line_internal_id = line.id
                return True
            return False
        finally:
            db.close()

    def touch_last_seen(self):
        """Zapisuje "linia żyje TERAZ" w lines.lastSeenAt.

        Dashboard porównuje to z bieżącym czasem żeby wykryć "gateway down" —
        jeśli proces zginął, lastSeenAt zamarznie i UI pokaże offline po progu.
        Throttle 10s żeby nie generować ruchu w DB przy poll_rate=1s.
        """
        if not self.line_internal_id:
            return
        now = time.time()
        if now - self._last_seen_written_at < 10.0:
            return
        db = SessionLocal()
        try:
            db.query(Line).filter(Line.id == self.line_internal_id).update(
                # Kolumna nie ma strefy, a dashboard czyta ją jako UTC.
                {"lastSeenAt": datetime.now(timezone.utc).replace(tzinfo=None)}
            )
            db.commit()
            self._last_seen_written_at = now
        except Exception as e:
            print(f"LAST_SEEN UPDATE ERROR for {self.config.id}: {e}", flush=True)
            db.rollback()
        finally:
            db.close()

    def record_gateway_gap(self):
        """Dopisuje do historii przerwę w pracy gatewaya, np. po awarii zasilania.

        Wyłączony gateway sam jej nie zapisze, więc robi to po starcie na
        podstawie `lastSeenAt`. Musi zdążyć przed `touch_last_seen`.
        """
        if self._gateway_gap_checked:
            return
        with SessionLocal() as db:
            last_seen = _as_utc(db.query(Line.lastSeenAt).filter(Line.id == self.line_internal_id).scalar())
            silence = (datetime.now(timezone.utc) - last_seen).total_seconds() if last_seen else 0
            if silence > NO_DATA_AFTER_SECONDS:
                last = (
                    db.query(MachineStatusHistory)
                    .filter(MachineStatusHistory.lineId == self.line_internal_id)
                    .order_by(MachineStatusHistory.time.desc())
                    .first()
                )
                if last is None or last.isOnline:
                    # Wpis bywa o kilka sekund nowszy niż `lastSeenAt`.
                    start = max(last_seen, _as_utc(last.time) + timedelta(milliseconds=1)) if last else last_seen
                    db.add(self._no_data_entry(start))
                    db.commit()
        self._gateway_gap_checked = True

    def _no_data_entry(self, start):
        return MachineStatusHistory(
            lineId=self.line_internal_id, time=start, status=False, speed=0.0, isOnline=False
        )

    def record_connection_loss(self):
        """Zapisuje w historii utratę połączenia, z czasem jej początku.

        Krótkie przerwy pomija: pojedynczy nieudany odczyt dzieliłby postój
        w raporcie na kilka krótszych.
        """
        now = datetime.now(timezone.utc)
        if self._lost_at is None:
            self._lost_at = now
        if self._loss_recorded or (now - self._lost_at).total_seconds() < NO_DATA_AFTER_SECONDS:
            return
        with SessionLocal() as db:
            db.add(self._no_data_entry(self._lost_at))
            db.commit()
        self._loss_recorded = True
        # Pierwszy odczyt po powrocie ma dać nowy wpis, także bez zmiany wartości.
        self.last_values.pop('status_cache', None)
        self.last_values.pop('speed_cache', None)

    def update_online_status(self):
        """Aktualizuje status isOnline w bazie danych, jeśli się zmienił."""
        if not self.line_internal_id:
            return

        if self.config.online != self.last_db_online_status:
            db = SessionLocal()
            try:
                db.query(Line).filter(Line.id == self.line_internal_id).update({"isOnline": self.config.online})
                db.commit()
                self.last_db_online_status = self.config.online
                notify_dashboard("LINE_UPDATE", str(self.line_internal_id))
            except Exception as e:
                print(f"DB STATUS UPDATE ERROR for {self.config.id}: {e}", flush=True)
                db.rollback()
            finally:
                db.close()

    def run(self):
        """Główna pętla odczytu PLC.

        Outer try/except chroni wątek przed cichą śmiercią: wcześniej wyjątek
        w find_line_id/update_online_status/broadcast_update zabijał daemon-thread
        bez logu, a linia "zamarzała" w UI z ostatnim znanym stanem online=True.
        """
        while not self._stop_requested.is_set():
            start_time = time.time()
            is_connected = False
            has_db_line = False
            try:
                has_db_line = self.find_line_id()
                if has_db_line:
                    self.record_gateway_gap()
                is_connected = self.connect()

                if is_connected:
                    try:
                        current_cycle_values = {}
                        dbs = {}
                        for tag in self.config.tags:
                            if tag.db not in dbs: dbs[tag.db] = []
                            dbs[tag.db].append(tag)

                        for db_num, tags in dbs.items():
                            # Czytamy tylko okno potrzebne tagom (nie cały DB od 0) —
                            # mniejsza ramka = mniej timeoutów na przeciążonym sterowniku.
                            start, length = compute_read_window(tags)
                            raw_data = self.client.db_read(db_num, start, length)

                            for tag in tags:
                                bit_val = getattr(tag, 'bit', 0)
                                val = decode_tag_value(raw_data, tag.offset - start, tag.type, bit_val)
                                tag.value = val
                                if val is not None:
                                    current_cycle_values[tag.name] = val

                        # Zatrzymany w trakcie odczytu: linię może już obsługiwać następca.
                        if self._stop_requested.is_set():
                            break

                        if has_db_line:
                            self.sync_cycle_to_db(current_cycle_values)

                        self.config.online = True
                        self._lost_at = None
                        self._loss_recorded = False
                    except Exception as e:
                        print(f"PLC READ ERROR for {self.config.id}: {e}", flush=True)
                        self.config.online = False
                        self._disconnect()

                if self._stop_requested.is_set():
                    break

                if has_db_line:
                    if not self.config.online:
                        self.record_connection_loss()
                    self.update_online_status()
                    # Heartbeat dla dashboardu: zapisujemy "linia żyje TERAZ".
                    # Bez tego dashboard nie odróżni martwego gateway od stojącej linii.
                    self.touch_last_seen()

                # Broadcast tylko gdy online lub przy zmianie statusu
                if is_connected or self.config.online != self.last_db_online_status:
                    self.broadcast_update()
            except MemoryError:
                # OOM jest realny na Raspberry Pi — wątek nie powinien
                # kontynuować w nieznanym stanie pamięci. Pozwalamy propagować.
                raise
            except Exception as e:
                # Nadrzędny safety net — daemon-thread nie może umrzeć po cichu.
                print(
                    f"PLCWorker {self.config.id} LOOP ERROR (recovering): {e}",
                    flush=True,
                )
                traceback.print_exc()

            elapsed = time.time() - start_time
            # Jeśli brak połączenia, czekaj dłużej
            dynamic_poll = self.poll_rate if is_connected else RECONNECT_SECONDS
            sleep_time = max(0.1, dynamic_poll - elapsed)
            self._stop_requested.wait(sleep_time)

        self._disconnect()

    def sync_cycle_to_db(self, current_cycle):
        """Atomowe zapisywanie stanu z całego cyklu odczytu."""
        db = SessionLocal()
        try:
            # 1. Sprawdzenie Statusu i Prędkości
            new_status, new_speed = read_status_and_speed(current_cycle, self._has_status_tag)

            # Pobieramy poprzednie wartości z cache
            old_status = self.last_values.get('status_cache')
            old_speed = self.last_values.get('speed_cache')

            # Jeśli coś się zmieniło, zapisujemy historyczny wpis
            status_changed = (new_status is not None and new_status != old_status)
            
            # Dodajemy deadband dla prędkości (np. 0.5 jednostki), aby uniknąć zapisu szumu
            speed_changed = False
            if new_speed is not None:
                if old_speed is None:
                    speed_changed = True
                else:
                    speed_changed = abs(new_speed - old_speed) >= 0.5

            if status_changed or speed_changed:
                final_status = new_status if new_status is not None else (old_status or False)
                final_speed = new_speed if new_speed is not None else (old_speed or 0.0)
                
                print(f"SYNCING to DB for {self.config.id}: status={final_status}, speed={final_speed}", flush=True)
                
                history_entry = MachineStatusHistory(
                    lineId=self.line_internal_id,
                    status=final_status,
                    speed=final_speed
                )
                db.add(history_entry)
                db.commit() # Commit tutaj, aby dashboard mógł od razu odczytać nowe dane
                
                notify_dashboard("LINE_UPDATE", str(self.line_internal_id))
                
                self.last_values['status_cache'] = final_status
                self.last_values['speed_cache'] = final_speed

            # 2. Obsługa Scrap (Edge Detection)
            scrap_added = False
            for tag_name, val in current_cycle.items():
                if tag_name.lower() in SCRAP_TAGS:
                    is_pulse = _is_on(val)
                    cache_key = f"scrap_last_{tag_name}"
                    last_pulse = self.last_values.get(cache_key, False)
                    
                    # Zbocze narastające i maszyna musi pracować
                    if is_pulse and not last_pulse and self.last_values.get('status_cache', False):
                        scrap_event = ScrapEvent(lineId=self.line_internal_id)
                        db.add(scrap_event)
                        scrap_added = True
                    
                    self.last_values[cache_key] = is_pulse

            if scrap_added:
                db.commit()
                notify_dashboard("LINE_UPDATE", str(self.line_internal_id))
            else:
                db.commit()
        except Exception as e:
            print(f"DB CYCLE WRITE ERROR for {self.config.id}: {e}", flush=True)
            traceback.print_exc()
            db.rollback()
        finally:
            db.close()

    def broadcast_update(self):
        """Wysyła stan sterownika przez WebSockets."""
        data = {
            "type": "PLC_UPDATE",
            "payload": self.config.model_dump()
        }
        asyncio.run_coroutine_threadsafe(ws_manager.broadcast(data), self.loop)

    def _disconnect(self):
        try:
            self.client.disconnect()
        except Exception:
            pass

    def stop(self):
        """Prosi wątek o zakończenie. Rozłącza się sam, bo klient snap7 nie jest
        bezpieczny przy użyciu z dwóch wątków. Na koniec czekaj przez `join`."""
        self._stop_requested.set()
