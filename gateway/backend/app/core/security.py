import hmac
import os
import time
from datetime import datetime, timedelta
from typing import Dict, List, Optional
from jose import JWTError, jwt

ALGORITHM = "HS256"
ACCESS_TOKEN_EXPIRE_MINUTES = 60 * 24 # 24h
MIN_SECRET_LENGTH = 32


def _require_env(name: str, min_length: int = 1) -> str:
    """Sekret musi przyjść ze środowiska. Bez niego gateway nie startuje,
    bo wartość domyślna w publicznym kodzie nie chroni niczego."""
    value = os.getenv(name, "")
    if len(value) < min_length:
        raise RuntimeError(
            f"{name} musi być ustawione w .env (min. {min_length} znaków). Patrz .env.example."
        )
    return value


SECRET_KEY = _require_env("GATEWAY_SECRET_KEY", MIN_SECRET_LENGTH)
ADMIN_PASSWORD = _require_env("GATEWAY_ADMIN_PASSWORD")


def verify_admin_password(password: str) -> bool:
    return hmac.compare_digest(password.encode("utf-8"), ADMIN_PASSWORD.encode("utf-8"))


def create_access_token(data: dict, expires_delta: Optional[timedelta] = None):
    to_encode = data.copy()
    if expires_delta:
        expire = datetime.utcnow() + expires_delta
    else:
        expire = datetime.utcnow() + timedelta(minutes=15)
    to_encode.update({"exp": expire})
    encoded_jwt = jwt.encode(to_encode, SECRET_KEY, algorithm=ALGORITHM)
    return encoded_jwt


def get_token_username(token: str) -> Optional[str]:
    """Zwraca użytkownika z ważnego tokenu albo None."""
    try:
        return jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM]).get("sub")
    except JWTError:
        return None


class LoginLimiter:
    """Blokuje adres po serii nieudanych logowań. Stan w pamięci wystarcza:
    gateway działa jako jeden proces."""

    def __init__(self, max_failures: int = 10, window_seconds: float = 300, clock=time.monotonic):
        self.max_failures = max_failures
        self.window_seconds = window_seconds
        self._clock = clock
        self._failures: Dict[str, List[float]] = {}

    def is_blocked(self, client: str) -> bool:
        self._prune()
        return len(self._failures.get(client, [])) >= self.max_failures

    def record_failure(self, client: str):
        self._failures.setdefault(client, []).append(self._clock())

    def reset(self, client: str):
        self._failures.pop(client, None)

    def _prune(self):
        cutoff = self._clock() - self.window_seconds
        recent = {c: [t for t in times if t > cutoff] for c, times in self._failures.items()}
        self._failures = {c: times for c, times in recent.items() if times}


login_limiter = LoginLimiter()
