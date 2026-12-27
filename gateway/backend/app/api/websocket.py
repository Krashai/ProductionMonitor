import asyncio
from typing import List
from fastapi import WebSocket, WebSocketDisconnect, status
from app.core.security import get_token_username

AUTH_TIMEOUT_SECONDS = 5.0


async def authenticate(websocket: WebSocket) -> bool:
    """Pierwsza wiadomość klienta musi zawierać token JWT.

    Przeglądarka nie ustawi nagłówka Authorization dla WebSocketa, a token
    w adresie trafiłby do logów. Klient nie dostaje żadnych danych przed
    pozytywną weryfikacją.
    """
    try:
        token = await asyncio.wait_for(websocket.receive_text(), AUTH_TIMEOUT_SECONDS)
    except WebSocketDisconnect:
        return False
    except (asyncio.TimeoutError, KeyError):
        token = ""
    if get_token_username(token) is None:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return False
    return True

class ConnectionManager:
    def __init__(self):
        # Lista aktywnych połączeń WebSocket
        self.active_connections: List[WebSocket] = []

    def connect(self, websocket: WebSocket):
        """Dodaje połączenie, które przeszło już `authenticate`."""
        self.active_connections.append(websocket)

    def disconnect(self, websocket: WebSocket):
        # Idempotentne — jeśli broadcast już wyrzucił duch-socket, .remove() rzuca ValueError.
        if websocket in self.active_connections:
            self.active_connections.remove(websocket)

    async def broadcast(self, message: dict):
        """Wysyła wiadomość do wszystkich podłączonych klientów.

        Czyści martwe sockety po wyjątkach send_json — wcześniej
        return_exceptions=True zjadał błędy, duch-socket zostawał na liście,
        każdy broadcast iterował po duchach i spowalniał system.
        """
        if not self.active_connections:
            return

        # Snapshot: broadcast nie może być wrażliwy na równoległe
        # connect/disconnect podczas iteracji.
        connections = list(self.active_connections)
        tasks = [conn.send_json(message) for conn in connections]
        results = await asyncio.gather(*tasks, return_exceptions=True)

        for conn, res in zip(connections, results):
            if isinstance(res, Exception) and conn in self.active_connections:
                self.active_connections.remove(conn)

manager = ConnectionManager()
