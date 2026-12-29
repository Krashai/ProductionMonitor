import asyncio
import os
import struct
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import NullPool

# main tworzy tabele już przy imporcie, więc baza musi być podana wcześniej.
TEST_ENV = {"GATEWAY_SECRET_KEY": "k" * 32, "GATEWAY_ADMIN_PASSWORD": "test-haslo", "DATABASE_URL": "sqlite://"}
with patch.dict(os.environ, TEST_ENV):
    from app import main
from app.core.models import GlobalSettings, PLCConfig, Tag
from app.db.models import Base, Hall, Line, MachineStatusHistory, ScrapEvent
from app.plc import worker as worker_module
from app.plc.worker import PLCWorker


class FakePLC:
    """Sterownik w pamięci. Jak prawdziwy odrzuca odczyt poza końcem bloku."""

    def __init__(self, memory=b""):
        self.memory = bytearray(memory)
        self.connected = False
        self.reachable = True
        self.reading = threading.Event()
        self.release_read = threading.Event()
        self.release_read.set()

    def get_connected(self):
        return self.connected

    def connect(self, *_, tcpport=102):
        if not self.reachable:
            raise RuntimeError("brak połączenia")
        self.port = tcpport
        self.connected = True

    def disconnect(self):
        self.connected = False

    def db_read(self, _db, start, size):
        self.reading.set()
        self.release_read.wait(5)
        if start + size > len(self.memory):
            raise RuntimeError("adres poza zakresem")
        return bytearray(self.memory[start:start + size])


def make_config(*tags, plc_id="LP1"):
    return PLCConfig(id=plc_id, name=plc_id, hall_id="h1", ip="127.0.0.1", type="S7-1200", tags=[
        Tag(name=name, db=1, offset=offset, type=type_) for name, type_, offset in tags
    ])


class DatabaseTestCase(unittest.TestCase):
    def setUp(self):
        # Plik zamiast bazy w pamięci: każdy wątek ma wtedy własne połączenie.
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        engine = create_engine(f"sqlite:///{folder.name}/test.db", poolclass=NullPool)
        Base.metadata.create_all(engine)
        self.Session = sessionmaker(bind=engine)
        with self.Session() as db:
            db.add_all([Hall(id="h1", name="HALA"), Line(id="line-1", hallId="h1", plcId="LP1", name="LP1")])
            db.commit()

        self.plc = FakePLC(bytes(64))
        self.notifications = []
        for target, name, value in [
            (worker_module, "SessionLocal", self.Session),
            (main, "SessionLocal", self.Session),
            (worker_module, "notify_dashboard", lambda *args: self.notifications.append(args)),
            (main, "notify_dashboard", lambda *args: None),
            (main, "load_settings", GlobalSettings),  # bez zapisu do /app/config
            (worker_module.snap7.client, "Client", lambda: self.plc),
            (worker_module.asyncio, "run_coroutine_threadsafe", lambda coro, _loop: coro.close()),
            (worker_module, "print", lambda *a, **k: None),
        ]:
            patcher = patch.object(target, name, value, create=name == "print")
            patcher.start()
            self.addCleanup(patcher.stop)

    def history(self):
        with self.Session() as db:
            return [(h.status, h.speed) for h in db.query(MachineStatusHistory).order_by(MachineStatusHistory.time)]

    def is_online(self):
        with self.Session() as db:
            return db.get(Line, "line-1").isOnline

    def connection_history(self):
        with self.Session() as db:
            return [(h.isOnline, h.status) for h in db.query(MachineStatusHistory).order_by(text("rowid"))]


class StatusAndSpeedTest(DatabaseTestCase):
    def sync(self, config, *cycles):
        worker = PLCWorker(config, None)
        worker.line_internal_id = "line-1"
        for cycle in cycles:
            worker.sync_cycle_to_db(cycle)

    def test_linia_tylko_z_predkoscia_pracuje_gdy_sie_rusza(self):
        self.sync(make_config(("speed", "REAL", 0)), {"speed": 80.0})
        self.assertEqual(self.history(), [(True, 80.0)])

    def test_linia_tylko_z_predkoscia_stoi_przy_szumie_czujnika(self):
        self.sync(make_config(("speed", "REAL", 0)), {"speed": 0.4})
        self.assertEqual(self.history(), [(False, 0.4)])

    def test_tag_statusu_wygrywa_z_predkoscia(self):
        self.sync(make_config(("speed", "REAL", 0), ("status", "BOOL", 4)), {"speed": 80.0, "status": False})
        self.assertEqual(self.history(), [(False, 80.0)])

    def test_nieudany_odczyt_statusu_nie_jest_zgadywany_z_predkosci(self):
        self.sync(make_config(("speed", "REAL", 0), ("status", "BOOL", 4)),
                  {"speed": 0.0, "status": False}, {"speed": 80.0})
        self.assertEqual([status for status, _ in self.history()], [False, False])

    def test_wielkosc_liter_w_nazwach_nie_ma_znaczenia(self):
        self.sync(make_config(("SPEED", "REAL", 0), ("STATUS", "BOOL", 4)), {"SPEED": 80.0, "STATUS": True})
        self.assertEqual(self.history(), [(True, 80.0)])

    def test_odrzut_na_linii_bez_tagu_statusu(self):
        self.sync(make_config(("speed", "REAL", 0), ("scrap", "BOOL", 4)),
                  {"speed": 80.0, "scrap": False}, {"speed": 80.0, "scrap": True}, {"speed": 80.0, "scrap": True})
        with self.Session() as db:
            self.assertEqual(db.query(ScrapEvent).count(), 1)


class ThreadTestCase(DatabaseTestCase):
    def start(self, config):
        worker = PLCWorker(config, None, poll_rate=0.05)
        self.addCleanup(worker.join, 5)
        self.addCleanup(worker.stop)
        worker.start()
        return worker

    def wait_until(self, condition):
        for _ in range(200):
            if condition():
                return
            threading.Event().wait(0.02)
        self.fail("warunek nie zaszedł w 4 s")


class WorkerThreadTest(ThreadTestCase):
    def test_odczyt_do_ostatniego_bajtu_bloku(self):
        self.plc.memory = bytearray(struct.pack(">f", 80.0) + b"\x01")
        self.start(make_config(("speed", "REAL", 0), ("status", "BOOL", 4)))
        self.wait_until(lambda: self.history() == [(True, 80.0)])

    def test_symulator_ma_port_1102_a_sterownik_102(self):
        for ip, port in [("127.0.0.1", 1102), ("192.0.2.1", 102)]:
            config = make_config(("status", "BOOL", 0))
            config.ip = ip
            self.plc.connected = False
            self.assertTrue(PLCWorker(config, None).connect())
            self.assertEqual(self.plc.port, port)

    def test_nan_nie_trafia_do_wartosci_tagu(self):
        self.plc.memory = bytearray(struct.pack(">f", 80.0))
        config = make_config(("speed", "REAL", 0))
        self.start(config)
        self.wait_until(lambda: config.tags[0].value == 80.0)
        self.plc.memory = bytearray(struct.pack(">f", float("nan")))
        self.wait_until(lambda: config.tags[0].value is None)
        self.assertEqual(self.history(), [(True, 80.0)])

    def test_ostatni_sygnal_jest_zapisany_w_utc_bez_strefy(self):
        # Kolumna nie ma strefy. Wartość ze strefą Postgres przeliczyłby na swój
        # czas lokalny, a dashboard czyta ją jako UTC.
        saved = []
        event.listen(self.Session, "do_orm_execute", lambda state: saved.append(state.statement))
        with patch.object(worker_module, "datetime", wraps=datetime) as clock:
            clock.now.side_effect = lambda tz=None: datetime(2026, 7, 1, 12, 0, tzinfo=tz)
            worker = PLCWorker(make_config(("status", "BOOL", 0)), None)
            worker.line_internal_id = "line-1"
            worker.touch_last_seen()
        value = saved[0].compile().params["lastSeenAt"]
        self.assertEqual(value, datetime(2026, 7, 1, 12, 0))

    def test_utrata_polaczenia_powiadamia_dashboard(self):
        self.start(make_config(("status", "BOOL", 0)))
        self.wait_until(self.is_online)
        self.wait_until(lambda: len(self.notifications) == 2)  # historia i isOnline
        self.plc.reachable = False
        self.plc.memory = bytearray()
        self.wait_until(lambda: not self.is_online())
        self.wait_until(lambda: len(self.notifications) == 3)
        self.assertEqual(self.notifications[-1], ("LINE_UPDATE", "line-1"))

    def test_zatrzymany_w_trakcie_odczytu_nic_nie_zapisuje(self):
        self.plc.release_read.clear()
        worker = self.start(make_config(("status", "BOOL", 0)))
        self.assertTrue(self.plc.reading.wait(5))
        worker.stop()
        self.plc.release_read.set()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(self.history(), [])
        self.assertFalse(self.is_online())


class ConnectionLossTest(ThreadTestCase):
    def setUp(self):
        super().setUp()
        self.plc.memory = bytearray(struct.pack(">f", 80.0))
        self.config = make_config(("speed", "REAL", 0))

    def disconnect_plc(self):
        self.plc.reachable = False
        self.plc.memory = bytearray()

    def reconnect_plc(self):
        self.plc.memory = bytearray(struct.pack(">f", 80.0))
        self.plc.reachable = True

    def test_utrata_polaczenia_trafia_do_historii_z_chwila_utraty(self):
        with patch.object(worker_module, "NO_DATA_AFTER_SECONDS", 0.3), \
                patch.object(worker_module, "RECONNECT_SECONDS", 0.05):
            self.start(self.config)
            self.wait_until(lambda: self.connection_history() == [(True, True)])
            lost_at = datetime.now(timezone.utc).replace(tzinfo=None)
            self.disconnect_plc()
            self.wait_until(lambda: len(self.connection_history()) == 2)
            threading.Event().wait(0.3)
            self.reconnect_plc()
            self.wait_until(lambda: len(self.connection_history()) == 3)
        # Jeden wpis o utracie, a po powrocie nowy wpis mimo tej samej prędkości.
        self.assertEqual(self.connection_history(), [(True, True), (False, False), (True, True)])
        with self.Session() as db:
            loss = db.query(MachineStatusHistory).filter_by(isOnline=False).one()
        self.assertLess(abs(loss.time - lost_at), timedelta(seconds=0.25))

    def test_krotka_przerwa_nie_trafia_do_historii(self):
        with patch.object(worker_module, "RECONNECT_SECONDS", 0.05):
            self.start(self.config)
            self.wait_until(self.is_online)
            self.disconnect_plc()
            self.wait_until(lambda: not self.is_online())
            self.reconnect_plc()
            self.wait_until(self.is_online)
        self.assertEqual(self.connection_history(), [(True, True)])

    def start_after_gap(self, silence, *samples):
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        with self.Session() as db:
            db.get(Line, "line-1").lastSeenAt = now - silence
            for age, online in samples:
                db.add(MachineStatusHistory(lineId="line-1", time=now - age, status=online, speed=80.0, isOnline=online))
            db.commit()
        self.start(self.config)
        self.wait_until(self.is_online)
        with self.Session() as db:
            rows = db.query(MachineStatusHistory).order_by(text("rowid")).all()
            return [(h.isOnline, round((now - h.time).total_seconds() / 60)) for h in rows[len(samples):]]

    def test_przerwa_w_pracy_gatewaya_jest_uzupelniana_po_starcie(self):
        added = self.start_after_gap(timedelta(minutes=30), (timedelta(hours=2), True))
        self.assertEqual(added, [(False, 30), (True, 0)])

    def test_przerwa_zaczyna_sie_po_ostatnim_wpisie(self):
        # lastSeenAt jest zapisywany co 10 s, więc wpis bywa od niego nowszy.
        self.start_after_gap(timedelta(minutes=30), (timedelta(minutes=30, seconds=-5), True))
        with self.Session() as db:
            rows = db.query(MachineStatusHistory).order_by(MachineStatusHistory.time).all()
        self.assertEqual([h.isOnline for h in rows], [True, False, True])

    def test_szybki_restart_gatewaya_nie_tworzy_przerwy(self):
        added = self.start_after_gap(timedelta(seconds=20), (timedelta(hours=2), True))
        self.assertEqual(added, [(True, 0)])

    def test_znana_juz_przerwa_nie_jest_dublowana(self):
        added = self.start_after_gap(timedelta(minutes=30), (timedelta(hours=2), False))
        self.assertEqual(added, [(True, 0)])


class PlcApiTest(DatabaseTestCase):
    def setUp(self):
        super().setUp()
        self.addCleanup(self.stop_all)

    def stop_all(self):
        for worker in main.workers:
            worker.stop()
            worker.join(5)
        main.workers.clear()

    def assert_http_error(self, status, coroutine):
        with self.assertRaises(HTTPException) as caught:
            asyncio.run(coroutine)
        self.assertEqual(caught.exception.status_code, status)

    def test_bledy_uzytkownika_nie_sa_bledem_serwera(self):
        config = make_config(("status", "BOOL", 0))
        self.assert_http_error(400, main.add_plc(config, None))
        self.assert_http_error(404, main.update_plc("brak", config, None))
        self.assert_http_error(404, main.delete_plc("brak", None))

    def test_edycja_czeka_na_koniec_poprzedniego_workera(self):
        async def scenario():
            config = make_config(("status", "BOOL", 0))
            await main.update_plc("LP1", config, None)
            old = main.workers[0]
            await asyncio.to_thread(self.plc.reading.wait, 5)
            await main.update_plc("LP1", config, None)
            return old, list(main.workers)

        old, current = asyncio.run(scenario())
        self.assertFalse(old.is_alive())
        self.assertEqual(len(current), 1)
        self.assertIsNot(current[0], old)

    def test_nieudane_usuniecie_zostawia_linie_z_workerem(self):
        async def scenario():
            await main.update_plc("LP1", make_config(("status", "BOOL", 0)), None)
            with patch.object(main, "DowntimeComment", None):
                await main.delete_plc("LP1", None)

        self.assert_http_error(500, scenario())
        self.assertEqual([w.config.id for w in main.workers], ["LP1"])
        self.assertTrue(main.workers[0].is_alive())


if __name__ == "__main__":
    unittest.main()
