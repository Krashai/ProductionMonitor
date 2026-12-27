import importlib
import os
import unittest
from unittest.mock import patch

from fastapi import WebSocketDisconnect

TEST_ENV = {"GATEWAY_SECRET_KEY": "k" * 32, "GATEWAY_ADMIN_PASSWORD": "test-haslo"}
with patch.dict(os.environ, TEST_ENV):
    from app.api import websocket as ws
    from app.core import security


class FakeSocket:
    def __init__(self, message):
        self.message = message
        self.close_code = None

    async def receive_text(self):
        if isinstance(self.message, Exception):
            raise self.message
        return self.message

    async def close(self, code):
        self.close_code = code


class SecurityTest(unittest.TestCase):
    def test_brak_sekretu_zatrzymuje_start(self):
        for missing in TEST_ENV:
            env = {k: v for k, v in TEST_ENV.items() if k != missing}
            with patch.dict(os.environ, env, clear=True), self.assertRaises(RuntimeError):
                importlib.reload(security)
        with patch.dict(os.environ, TEST_ENV):
            importlib.reload(security)

    def test_haslo(self):
        self.assertTrue(security.verify_admin_password("test-haslo"))
        self.assertFalse(security.verify_admin_password("admin"))
        self.assertFalse(security.verify_admin_password("zażółć"))

    def test_token_podpisany_dawnym_kluczem_z_kodu(self):
        forged = security.jwt.encode({"sub": "x"}, "super-secret-key-for-plc-gateway", algorithm="HS256")
        self.assertIsNone(security.get_token_username(forged))
        self.assertEqual(security.get_token_username(security.create_access_token({"sub": "a"})), "a")

    def test_limit_logowania(self):
        now = [0.0]
        limiter = security.LoginLimiter(max_failures=2, window_seconds=10, clock=lambda: now[0])
        limiter.record_failure("a")
        self.assertFalse(limiter.is_blocked("a"))
        limiter.record_failure("a")
        self.assertTrue(limiter.is_blocked("a"))
        self.assertFalse(limiter.is_blocked("b"))
        now[0] = 11.0
        self.assertFalse(limiter.is_blocked("a"))


class WebSocketAuthTest(unittest.IsolatedAsyncioTestCase):
    async def test_wazny_token(self):
        self.assertTrue(await ws.authenticate(FakeSocket(security.create_access_token({"sub": "a"}))))

    async def test_nieprawidlowa_wiadomosc_zamyka_polaczenie(self):
        # KeyError rzuca Starlette, gdy klient wyśle ramkę binarną.
        for message in ("", "ping", KeyError("text")):
            socket = FakeSocket(message)
            self.assertFalse(await ws.authenticate(socket))
            self.assertEqual(socket.close_code, 1008)

    async def test_rozlaczony_klient(self):
        self.assertFalse(await ws.authenticate(FakeSocket(WebSocketDisconnect())))
