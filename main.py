from __future__ import annotations

import glob
import json
import signal
import threading
from collections import deque
from datetime import datetime, timezone, timedelta
from pathlib import Path
from time import sleep
from typing import Any

import serial
from fastapi import FastAPI, HTTPException, Query, status
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
INDEX_FILE = STATIC_DIR / "index.html"

HISTORY_RETENTION_DAYS = 7
DEFAULT_HISTORY_RANGE_HOURS = 6
MAX_HISTORY_RANGE_HOURS = HISTORY_RETENTION_DAYS * 24
DEFAULT_HISTORY_LIMIT = 240
MAX_HISTORY_LIMIT = 2000

SENSOR_DEFINITIONS: list[dict[str, Any]] = [
    {
        "key": "temperature",
        "label": "Temperature",
        "unit": "C",
        "precision": 1,
        "description": "Ambient temperature from the station.",
        "chartable": True,
        "cardable": True,
    },
    {
        "key": "humidity",
        "label": "Humidity",
        "unit": "%",
        "precision": 0,
        "description": "Relative humidity from the current sample.",
        "chartable": True,
        "cardable": True,
    },
    {
        "key": "heat_index",
        "label": "Heat index",
        "unit": "C",
        "precision": 1,
        "description": "Feels-like temperature based on heat and humidity.",
        "chartable": True,
        "cardable": True,
    },
    {
        "key": "dew_point",
        "label": "Dew point",
        "unit": "C",
        "precision": 1,
        "description": "Temperature at which moisture starts condensing.",
        "chartable": True,
        "cardable": True,
    },
    {
        "key": "uv",
        "label": "UV",
        "unit": "UVI",
        "precision": 1,
        "description": "Ultraviolet radiation.",
        "chartable": True,
        "cardable": True,
    },
]

CHART_GROUPS: list[dict[str, Any]] = [
    {
        "id": "temperature",
        "title": "Temperature",
        "subtitle": "Ambient temperature over time.",
        "field": "temperature",
        "unit": "C",
    },
    {
        "id": "humidity",
        "title": "Humidity",
        "subtitle": "Relative humidity over time.",
        "field": "humidity",
        "unit": "%",
    },
    {
        "id": "heat_index",
        "title": "Heat index",
        "subtitle": "Feels-like temperature over time.",
        "field": "heat_index",
        "unit": "C",
    },
    {
        "id": "dew_point",
        "title": "Dew point",
        "subtitle": "Dew point over time.",
        "field": "dew_point",
        "unit": "C",
    },
    {
        "id": "uv",
        "title": "UV",
        "subtitle": "Ultraviolet radiation.",
        "field": "uv",
        "unit": "UVI",
    },
]

app = FastAPI(title="Weather Station", version="1.0")
app.mount("/assets", StaticFiles(directory=STATIC_DIR), name="assets")

weather_data: dict[str, Any] | None = None
history_buffer: deque[dict[str, Any]] = deque()
state_lock = threading.Lock()
stop_event = threading.Event()


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def parse_received_at(value: str) -> datetime:
    return datetime.fromisoformat(value)


def prune_history_locked() -> None:
    cutoff = datetime.now(timezone.utc) - timedelta(days=HISTORY_RETENTION_DAYS)
    while history_buffer:
        received_at = history_buffer[0].get("received_at")
        if not isinstance(received_at, str):
            history_buffer.popleft()
            continue
        try:
            timestamp = parse_received_at(received_at)
        except ValueError:
            history_buffer.popleft()
            continue
        if timestamp >= cutoff:
            break
        history_buffer.popleft()


def append_sample(sample: dict[str, Any]) -> dict[str, Any]:
    payload = dict(sample)
    payload["received_at"] = utc_now_iso()
    with state_lock:
        history_buffer.append(payload)
        prune_history_locked()
        return dict(payload)


def history_snapshot(*, limit: int | None = None, hours: int | None = None) -> list[dict[str, Any]]:
    with state_lock:
        items = list(history_buffer)

    if hours is not None:
        cutoff = datetime.now(timezone.utc) - timedelta(hours=hours)
        filtered: list[dict[str, Any]] = []
        for item in items:
            received_at = item.get("received_at")
            if not isinstance(received_at, str):
                continue
            try:
                timestamp = parse_received_at(received_at)
            except ValueError:
                continue
            if timestamp >= cutoff:
                filtered.append(dict(item))
        items = filtered

    if limit is not None:
        items = items[-limit:]

    return [dict(item) for item in items]


def parse_optional_int(value: str | None, *, default: int | None = None) -> int | None:
    if value is None or value == "undefined" or value == "":
        return default
    try:
        return int(value)
    except ValueError:
        return default


def serial_reader_thread() -> None:
    global weather_data

    while not stop_event.is_set():
        try:
            port = glob.glob("/dev/ttyACM*")[0]
            baud = 9600
            ser = serial.Serial(port, baud, timeout=1)
            print(f"[INFO] [Serial] Connected to {port} at {baud} baud.")
            sleep(10)
            ser.reset_input_buffer()

            while not stop_event.is_set():
                raw_data = ser.readline()
                if not raw_data:
                    continue

                try:
                    sample = json.loads(raw_data.decode("utf-8").rstrip())
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    print(f"[WARN] Serial decode error: {repr(exc)}")
                    continue

                if not isinstance(sample, dict):
                    print(f"[WARN] Serial payload was not an object: {sample!r}")
                    continue

                latest = append_sample(sample)
                with state_lock:
                    weather_data = latest
        except IndexError:
            print("[WARN] No serial device found.")
            sleep(5)
        except Exception as exc:
            weather_data = None
            print(f"[CRIT] Serial error: {repr(exc)}")
            sleep(3)


def get_latest_sample() -> dict[str, Any] | None:
    with state_lock:
        if weather_data is not None:
            return dict(weather_data)
    return None


def handle_shutdown_signal(signum: int, frame: Any) -> None:
    print(f"[INFO] Received signal {signum}; stopping in-memory server.")
    stop_event.set()
    raise SystemExit(0)


def serve_index() -> FileResponse:
    return FileResponse(INDEX_FILE)


threading.Thread(target=serial_reader_thread, daemon=True).start()

for signal_name in ("SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"):
    if hasattr(signal, signal_name):
        signal.signal(getattr(signal, signal_name), handle_shutdown_signal)


@app.get("/api/data")
async def get_api_data() -> dict[str, Any]:
    sample = get_latest_sample()
    if sample is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Initializing, try again.",
            headers={"Retry-After": "10"},
        )
    return sample


@app.get("/api/history")
async def get_api_history(
    limit: str | None = Query(None),
    hours: str | None = Query(None),
) -> dict[str, Any]:
    parsed_limit = parse_optional_int(limit)
    parsed_hours = parse_optional_int(hours, default=DEFAULT_HISTORY_RANGE_HOURS)

    if parsed_limit is not None:
        parsed_limit = max(1, min(parsed_limit, MAX_HISTORY_LIMIT))
    if parsed_hours is not None:
        parsed_hours = max(1, min(parsed_hours, MAX_HISTORY_RANGE_HOURS))

    items = history_snapshot(limit=parsed_limit, hours=parsed_hours)
    return {
        "items": items,
        "limit": parsed_limit,
        "hours": parsed_hours,
        "count": len(items),
    }


@app.get("/api/schema")
async def get_api_schema() -> dict[str, Any]:
    return {
        "app": "weather-station-api-server",
        "version": "1.0",
        "metrics": SENSOR_DEFINITIONS,
        "charts": CHART_GROUPS,
        "history": {
            "default_range_hours": DEFAULT_HISTORY_RANGE_HOURS,
            "max_range_hours": MAX_HISTORY_RANGE_HOURS,
            "retention_days": HISTORY_RETENTION_DAYS,
            "default_limit": DEFAULT_HISTORY_LIMIT,
            "max_limit": MAX_HISTORY_LIMIT,
        },
    }


@app.get("/")
async def get_frontend() -> FileResponse:
    return serve_index()


@app.get("/favicon.ico", include_in_schema=False)
async def favicon() -> FileResponse:
    return FileResponse(STATIC_DIR / "favicon.ico")
