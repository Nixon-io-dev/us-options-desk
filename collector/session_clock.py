"""Drive collection from the Alpaca session clock, independent of cron delivery."""
import gzip
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta
from urllib.request import Request, urlopen

from alpaca_chain import NY, credentials
from notify import with_retry
from refresh import INTERVAL, calendar
from snapshot import ROOT


def ticks(start, end, phase, role):
    # Split across two hosted jobs. Never assume a full-length trading day.
    split = start.replace(hour=11, minute=30)
    slot = start
    while slot < end:
        if (slot < split) == (phase == "morning"):
            yield slot + timedelta(seconds=240 if role == "watch" else 30)
        slot += INTERVAL


def healthy(status, opened, now):
    stamp = datetime.fromisoformat(status["version"])
    return (not status.get("error") and opened <= stamp <= now
            and now - stamp <= 2 * INTERVAL and status.get("symbols", 0) > 0)


def published_json(name):
    owner, repo = os.environ["GITHUB_REPOSITORY"].split("/")
    url = f"https://{owner.lower()}.github.io/{repo}/{name}.json?t={time.time_ns()}"
    with urlopen(Request(url, headers={"Accept-Encoding": "gzip"}), timeout=15) as response:
        raw = response.read()
        return json.loads(gzip.decompress(raw) if response.headers.get("Content-Encoding") == "gzip" else raw)


def check_pages(opened):
    status = published_json("status")
    now = datetime.now(NY)
    if not healthy(status, opened, now):
        return False
    snapshot = published_json("snapshot")
    return (snapshot["updated"] == status["version"] and snapshot["day"] == opened.date().isoformat()
            and snapshot["latest"] and max(map(datetime.fromisoformat, snapshot["latest"].values()))
            >= max(opened, now - 2 * INTERVAL))


def dispatch(recovery=False):
    # A lost dispatch response is ambiguous. The independent watcher checks Pages.
    cmd = ["gh", "workflow", "run", "intraday.yml", "--ref", "main"]
    if recovery:
        cmd.extend(["-f", "recovery=true"])
    subprocess.run(cmd,
                   check=True, timeout=30)


def run(phase, role):
    now = datetime.now(NY)
    headers = credentials(ROOT / "alpaca.env")
    hours = with_retry(lambda: calendar(now.date(), headers), attempts=4)
    if not hours:
        raise RuntimeError("Empty trading calendar")
    started_at = now
    last_dispatch = None
    consecutive_failures = 0
    for start, end in hours:
        if start.date() != now.date() or now >= end:
            continue
        if now < start - timedelta(hours=3, minutes=30):
            print("Outside pre-open window")
            return
        print(f"{role} {phase} session {start} to {end}", flush=True)
        for tick in ticks(start, end, phase, role):
            wait = (tick - datetime.now(NY)).total_seconds()
            if wait > 0:
                time.sleep(wait)
            current = datetime.now(NY)
            if current >= end or current >= tick + INTERVAL:
                continue
            if role == "watch":
                try:
                    if with_retry(lambda: check_pages(start), attempts=2):
                        consecutive_failures = 0
                        print(f"Pages OK {current}", flush=True)
                        continue
                except Exception as exc:
                    print(f"Pages check failed: {type(exc).__name__}", flush=True)
                # Give an already-running startup dispatch 120s before firing recovery.
                if current - started_at < timedelta(seconds=120) and current + INTERVAL < end:
                    print(f"Waiting for initial dispatch to publish ({current})", flush=True)
                    continue
                if last_dispatch is not None and (current - last_dispatch).total_seconds() < 240:
                    print(f"Recovery dispatch on cooldown ({current})", flush=True)
                    continue
                consecutive_failures += 1
                print(
                    f"::warning::Missing or stale publication at {current} "
                    f"(consecutive={consecutive_failures}), requesting recovery",
                    flush=True,
                )
            try:
                print(f"Dispatch {current}", flush=True)
                dispatch(recovery=role == "watch")
                last_dispatch = current
                if role != "watch":
                    consecutive_failures = 0
            except (subprocess.SubprocessError, OSError) as exc:
                consecutive_failures += 1
                print(f"::error::Dispatch unconfirmed: {type(exc).__name__}", flush=True)
    if consecutive_failures > 0:
        raise SystemExit(1)


if __name__ == "__main__":
    run(*sys.argv[1:])
