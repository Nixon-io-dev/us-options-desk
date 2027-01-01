"""Retry helpers and anomaly notification (Feishu / generic webhook) with cooldown deduplication."""
import base64
import hashlib
import hmac
import json
import os
import random
import sys
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, TypeVar
from urllib.error import URLError
from urllib.request import Request, urlopen

T = TypeVar("T")

ALERT_STATE_KEY = "state/alerts.json"


def with_retry(
    fn: Callable[[], T],
    *,
    attempts: int = 3,
    base_delay: float = 2.0,
    max_delay: float = 30.0,
    is_fatal: Callable[[Exception], bool] | None = None,
    sleep: Callable[[float], None] = time.sleep,
) -> T:
    """Execute fn with exponential backoff and jitter; bail immediately on fatal errors."""
    last_error: Exception | None = None
    for attempt in range(1, max(1, attempts) + 1):
        try:
            return fn()
        except Exception as exc:
            last_error = exc
            if attempt >= attempts or (is_fatal and is_fatal(exc)):
                raise
            delay = min(max_delay, base_delay * (2 ** (attempt - 1)))
            jitter = random.uniform(0.0, min(1.0, delay * 0.25))
            sleep(delay + jitter)
    assert last_error is not None
    raise last_error


def _feishu_sign(secret: str, timestamp: str) -> str:
    string_to_sign = f"{timestamp}\n{secret}".encode("utf-8")
    digest = hmac.new(string_to_sign, digestmod=hashlib.sha256).digest()
    return base64.b64encode(digest).decode("utf-8")


def _post_json(url: str, payload: dict[str, Any], timeout: int = 15) -> bool:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = Request(url, data=body, headers={"Content-Type": "application/json; charset=utf-8"}, method="POST")
    try:
        with urlopen(req, timeout=timeout) as resp:
            return 200 <= resp.status < 300
    except (OSError, URLError, ValueError) as exc:
        print(f"[notify] webhook delivery failed: {type(exc).__name__}", file=sys.stderr, flush=True)
        return False


def _build_feishu_payload(title: str, lines: list[str], secret: str = "") -> dict[str, Any]:
    text = f"[{title}]\n" + "\n".join(lines)
    payload: dict[str, Any] = {
        "msg_type": "text",
        "content": {"text": text},
    }
    if secret:
        ts = str(int(time.time()))
        payload["timestamp"] = ts
        payload["sign"] = _feishu_sign(secret, ts)
    return payload


def send_alert(
    title: str,
    message: str,
    *,
    level: str = "error",
    details: dict[str, Any] | None = None,
    dedupe_key: str | None = None,
    store: Any = None,
    cooldown_minutes: int = 30,
    now: datetime | None = None,
) -> bool:
    """Send alert/heartbeat via FEISHU_WEBHOOK_URL or ALERT_WEBHOOK_URL with optional deduplication."""
    now = now or datetime.now(timezone.utc)
    feishu_url = os.environ.get("FEISHU_WEBHOOK_URL", "").strip()
    feishu_secret = os.environ.get("FEISHU_WEBHOOK_SECRET", "").strip()
    generic_url = os.environ.get("ALERT_WEBHOOK_URL", "").strip()

    state: dict[str, Any] = {}
    if store is not None and dedupe_key:
        state = store.read_json(ALERT_STATE_KEY, default={}) or {}
        prev = state.get(dedupe_key)
        if level == "error" and prev and prev.get("lastSent"):
            last_sent = datetime.fromisoformat(prev["lastSent"])
            if now - last_sent < timedelta(minutes=cooldown_minutes):
                return False
        if level == "recovery" and not (prev and prev.get("active")):
            return False

    tz_label = now.tzname() or "UTC"
    prefix = {"error": "告警", "warn": "预警", "recovery": "恢复", "info": "日报"}.get(level, level)
    lines = [
        f"级别: {prefix}",
        f"时间({tz_label}): {now.isoformat(timespec='seconds')}",
        f"摘要: {message}",
    ]
    if details:
        for k, v in details.items():
            lines.append(f"- {k}: {v}")

    delivered = False
    if feishu_url:
        delivered = _post_json(feishu_url, _build_feishu_payload(f"US Options · {title}", lines, feishu_secret))
    if generic_url:
        payload = {
            "source": "us_options",
            "level": level,
            "title": title,
            "message": message,
            "details": details or {},
            "timestamp": now.isoformat(timespec="seconds"),
        }
        delivered = _post_json(generic_url, payload) or delivered

    if not feishu_url and not generic_url:
        print(f"[notify:{level}] {title}: {message}", file=sys.stderr, flush=True)

    if store is not None and dedupe_key:
        if level == "error":
            state[dedupe_key] = {"active": True, "lastSent": now.isoformat(timespec="seconds"), "message": message}
        elif level in ("recovery", "info") and state.get(dedupe_key, {}).get("active"):
            state[dedupe_key] = {"active": False, "lastRecovered": now.isoformat(timespec="seconds")}
        try:
            store.write_json(ALERT_STATE_KEY, state)
        except Exception as exc:
            print(f"[notify] failed to persist alert state: {type(exc).__name__}", file=sys.stderr, flush=True)

    return delivered
