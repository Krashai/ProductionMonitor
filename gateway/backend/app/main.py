import asyncio
import os
import requests
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta, datetime
from contextlib import asynccontextmanager
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect, HTTPException, Depends, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import OAuth2PasswordBearer
from typing import List, Optional

from app.core.config import load_settings
from app.core.models import PLCConfig, Token, LoginRequest, User, HallConfig, Tag
from app.core.security import (
    verify_admin_password, create_access_token, get_token_username,
    login_limiter, ACCESS_TOKEN_EXPIRE_MINUTES
)
from app.plc.worker import PLCWorker
from app.api.websocket import authenticate as ws_authenticate, manager as ws_manager
from app.db.session import SessionLocal, engine
from app.db.models import Hall, Line, MachineStatusHistory, ScrapEvent, ProductionPlan, DowntimeComment, Base

# Tworzenie tabel na starcie (jeśli nie istnieją)
Base.metadata.create_all(bind=engine)

oauth2_scheme = OAuth2PasswordBearer(tokenUrl="token")

# Globalny stan
workers: List[PLCWorker] = []

# Zmiany listy workerów czekają na zakończenie wątku, więc muszą iść po kolei.
# Inaczej dwa równoległe zapisy uruchomiłyby dwa workery dla jednej linii.
_workers_lock = asyncio.Lock()
WORKER_STOP_TIMEOUT_SECONDS = 10.0


def start_worker(config: PLCConfig):
    worker = PLCWorker(config, asyncio.get_running_loop(), load_settings().poll_rate)
    worker.start()
    workers.append(worker)


async def stop_worker(plc_id: str) -> Optional[PLCConfig]:
    """Zatrzymuje workera i czeka na koniec wątku, żeby nie nadpisał już
    danych linii. Zwraca jego konfigurację albo None, gdy go nie było."""
    target = next((w for w in workers if w.config.id == plc_id), None)
    if target is None:
        return None
    workers.remove(target)
    target.stop()
    await asyncio.to_thread(target.join, WORKER_STOP_TIMEOUT_SECONDS)
    return target.config

async def get_current_user(token: str = Depends(oauth2_scheme)):
    """Weryfikuje token JWT dla chronionych tras."""
    username = get_token_username(token)
    if username is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Błędne poświadczenia",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return User(username=username)

NOTIFY_TOKEN = os.getenv("NOTIFY_TOKEN")
NOTIFY_URL = "http://dashboard-app:3000/api/notify"

# Fire-and-forget pool: notify nie może blokować obsługi żądania HTTP
# (CRUD endpointy też nie powinny czekać aż dashboard odpowie).
_NOTIFY_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="notify")

def _send_notify(payload: dict, headers: dict):
    """POST z retry dla 5xx/network errors, early return dla 4xx."""
    for attempt in (1, 2):
        try:
            resp = requests.post(NOTIFY_URL, json=payload, headers=headers, timeout=1.5)
            if 500 <= resp.status_code < 600:
                if attempt == 2:
                    print(
                        f"notify {payload.get('type')} HTTP {resp.status_code} after retry",
                        flush=True,
                    )
                continue
            if resp.status_code >= 400:
                print(
                    f"notify {payload.get('type')} HTTP {resp.status_code}: {resp.text[:200]}",
                    flush=True,
                )
                return
            return
        except requests.exceptions.RequestException as e:
            if attempt == 2:
                print(
                    f"notify {payload.get('type')} FAILED after retry: {e}",
                    flush=True,
                )

def notify_dashboard(event_type: str = "REVALIDATE", line_id: str = None):
    """Submit notify do background pool — endpoint CRUD wraca natychmiast."""
    payload = {"type": event_type}
    if line_id:
        payload["lineId"] = line_id

    headers = {"Content-Type": "application/json"}
    if NOTIFY_TOKEN:
        headers["X-Notify-Token"] = NOTIFY_TOKEN

    try:
        _NOTIFY_POOL.submit(_send_notify, payload, headers)
    except RuntimeError:
        print(f"notify {event_type}: executor shut down", flush=True)

@asynccontextmanager
async def lifespan(app: FastAPI):
    # STARTUP
    loop = asyncio.get_event_loop()
    settings = load_settings()
    
    # Inicjalizacja workerów z bazy danych
    db = SessionLocal()
    try:
        db_lines = db.query(Line).all()
        for line in db_lines:
            # Konwersja modelu DB na PLCConfig dla workera
            plc_cfg = PLCConfig(
                id=line.plcId,
                name=line.name,
                hall_id=line.hallId,
                ip=line.ip,
                rack=line.rack,
                slot=line.slot,
                type=line.type,
                tags=line.tags if isinstance(line.tags, list) else [],
                online=line.isOnline
            )
            worker = PLCWorker(plc_cfg, loop, settings.poll_rate)
            worker.start()
            workers.append(worker)
        print(f"Zainicjalizowano {len(workers)} workerów PLC z bazy danych", flush=True)
    finally:
        db.close()

    yield # Running...
    
    # SHUTDOWN
    for worker in workers:
        worker.stop()

app = FastAPI(title="PLC Gateway S7", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.post("/login", response_model=Token)
async def login(req: LoginRequest, request: Request):
    client = request.client.host if request.client else "unknown"
    if login_limiter.is_blocked(client):
        raise HTTPException(status_code=429, detail="Za dużo nieudanych prób. Spróbuj za 5 minut.")
    if not verify_admin_password(req.password):
        login_limiter.record_failure(client)
        print(f"Nieudane logowanie do gatewaya z {client}", flush=True)
        raise HTTPException(status_code=401, detail="Błędne hasło")
    login_limiter.reset(client)

    access_token_expires = timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES)
    access_token = create_access_token(
        data={"sub": req.username}, expires_delta=access_token_expires
    )
    return {"access_token": access_token, "token_type": "bearer"}

@app.get("/halls", response_model=List[HallConfig])
async def get_halls(current_user: User = Depends(get_current_user)):
    db = SessionLocal()
    try:
        halls = db.query(Hall).all()
        return [HallConfig(id=h.id, name=h.name) for h in halls]
    finally:
        db.close()

@app.post("/halls", status_code=201)
async def add_hall(hall: HallConfig, current_user: User = Depends(get_current_user)):
    db = SessionLocal()
    try:
        db_hall = db.query(Hall).filter(Hall.id == hall.id).first()
        if db_hall:
            raise HTTPException(status_code=400, detail="Hala z tym ID już istnieje")
        
        new_hall = Hall(id=hall.id, name=hall.name)
        db.add(new_hall)
        db.commit()
        notify_dashboard()
        return {"message": "Dodano halę"}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        db.close()

@app.delete("/halls/{hall_id}")
async def delete_hall(hall_id: str, current_user: User = Depends(get_current_user)):
    db = SessionLocal()
    try:
        lines_count = db.query(Line).filter(Line.hallId == hall_id).count()
        if lines_count > 0:
             raise HTTPException(
                status_code=400, 
                detail=f"Nie można usunąć hali - posiada {lines_count} przypisanych linii."
            )

        db.query(Hall).filter(Hall.id == hall_id).delete()
        db.commit()
        notify_dashboard()
        return {"message": "Hala została usunięta"}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        db.close()

@app.get("/plcs", response_model=List[PLCConfig])
async def get_plcs(current_user: User = Depends(get_current_user)):
    # Zwracamy aktualny stan workerów (który odzwierciedla bazę + stan online)
    return [w.config for w in workers]

@app.post("/plcs", status_code=201)
async def add_plc(config: PLCConfig, current_user: User = Depends(get_current_user)):
    db = SessionLocal()
    try:
        db_line = db.query(Line).filter(Line.plcId == config.id).first()
        if db_line:
            raise HTTPException(status_code=400, detail="PLC z tym ID już istnieje")
        
        new_line = Line(
            plcId=config.id,
            name=config.name,
            hallId=config.hall_id,
            ip=config.ip,
            rack=config.rack,
            slot=config.slot,
            type=config.type,
            tags=[tag.model_dump() for tag in config.tags]
        )
        db.add(new_line)
        db.commit()
        
        async with _workers_lock:
            start_worker(config)
        
        notify_dashboard()
        return {"message": "Dodano sterownik"}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        db.close()

@app.put("/plcs/{plc_id}")
async def update_plc(plc_id: str, config: PLCConfig, current_user: User = Depends(get_current_user)):
    db = SessionLocal()
    try:
        db_line = db.query(Line).filter(Line.plcId == plc_id).first()
        if not db_line:
            raise HTTPException(status_code=404, detail="Nie znaleziono PLC")
        
        db_line.name = config.name
        db_line.hallId = config.hall_id
        db_line.ip = config.ip
        db_line.rack = config.rack
        db_line.slot = config.slot
        db_line.type = config.type
        db_line.tags = [tag.model_dump() for tag in config.tags]
        db_line.updatedAt = datetime.utcnow()
        
        db.commit()
        
        # Restart workera
        async with _workers_lock:
            await stop_worker(plc_id)
            start_worker(config)
        
        notify_dashboard()
        return {"message": "Zaktualizowano sterownik"}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        db.close()

@app.delete("/plcs/{plc_id}")
async def delete_plc(plc_id: str, current_user: User = Depends(get_current_user)):
    db = SessionLocal()
    try:
        db_line = db.query(Line).filter(Line.plcId == plc_id).first()
        if not db_line:
            raise HTTPException(status_code=404, detail="Nie znaleziono PLC")
            
        async with _workers_lock:
            # 1. Zatrzymaj workera
            stopped_config = await stop_worker(plc_id)
            try:
                # 2. Usuń historię i linię
                db.query(MachineStatusHistory).filter(MachineStatusHistory.lineId == db_line.id).delete()
                db.query(ScrapEvent).filter(ScrapEvent.lineId == db_line.id).delete()
                db.query(ProductionPlan).filter(ProductionPlan.lineId == db_line.id).delete()
                db.query(DowntimeComment).filter(DowntimeComment.lineId == db_line.id).delete()

                db.delete(db_line)
                db.commit()
            except Exception:
                # Linia zostaje w bazie, więc musi mieć kto ją odczytywać.
                if stopped_config:
                    start_worker(stopped_config)
                raise

        notify_dashboard()
        return {"message": "Usunięto sterownik"}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        db.close()

@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    if not await ws_authenticate(websocket):
        return
    ws_manager.connect(websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        ws_manager.disconnect(websocket)
