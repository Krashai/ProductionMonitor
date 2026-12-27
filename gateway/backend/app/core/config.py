import json
import os
from pathlib import Path
from app.core.models import GlobalSettings

# Spójna ścieżka z wolumenem w docker-compose
DEFAULT_CONFIG_PATH = "/app/config/settings.json"
CONFIG_PATH = Path(os.getenv("CONFIG_PATH", DEFAULT_CONFIG_PATH))


def load_settings() -> GlobalSettings:
    """Wczytuje ustawienia z pliku JSON lub zwraca domyślne."""
    path = Path(CONFIG_PATH)
    
    settings = GlobalSettings()
    if path.exists():
        try:
            with open(path, "r") as f:
                data = json.load(f)
                settings = GlobalSettings(**data)
        except Exception as e:
            print(f"Błąd podczas wczytywania ustawień: {e}")
    else:
        # Próbujemy stworzyć folder jeśli nie istnieje
        path.parent.mkdir(parents=True, exist_ok=True)

    return settings
