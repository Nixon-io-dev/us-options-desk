"""One local scheduler for all tabs. Only read free Alpaca data."""
import json
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory

from alpaca_chain import NY, FeedError, chain, credentials, coverage, eastern_time, get_json
from snapshot import ROOT, SYMBOLS, number, write_csv

EXTRA = ("XLB", "XLC", "XLI", "XLP", "XLRE", "XLU", "XLV", "XLY",
         "IWM", "EEM", "EFA", "TLT", "HYG", "SLV", "GDX", "GLD", "KRE", "DIA", "SMH", "XBI")
INTERVAL = timedelta(minutes=5)
COOLDOWN = timedelta(seconds=60)
CACHE = ROOT / "desk"


def calendar(today, headers):
    result = get_json(
        "/v2/calendar", {"start": today - timedelta(days=14), "end": today + timedelta(days=14)}, headers
    )
    return sorted(
        tuple(
            datetime.fromisoformat(row["date"] + "T" + row[key]).replace(tzinfo=NY)
            for key in ("open", "close")
        )
        for row in result
    )


def session(hours, now):
    start, end = max(pair for pair in hours if pair[0] <= now)
    upcoming = min(a for a, b in hours if a > now)
    if start >= end or end.date() != start.date():
        raise ValueError("invalid calendar")
    return start, end, upcoming


def schedule(hours, now, last):
    start, end, upcoming = session(hours, now)
    if now >= end:
        return False, upcoming
    due = last + INTERVAL if last and last >= start else start
    return True, due if due < end else upcoming


CORE_ANCHORS = ("SPY", "QQQ")


def _reference_price(stock, start, end, now, day, live):
    if not live:
        bar = stock.get("dailyBar") or {}
        price = number(bar.get("c"))
        stamp = eastern_time(bar["t"]) if bar.get("t") else None
        if not price or price <= 0 or not stamp or stamp.date() != day:
            raise ValueError("invalid reference price")
        return price, "iexDaily", bar["t"]

    upper = min(end, now + timedelta(minutes=1))
    trade = stock.get("latestTrade") or {}
    if trade.get("t"):
        price = number(trade.get("p"))
        stamp = eastern_time(trade["t"])
        if price and price > 0 and stamp.date() == day and start <= stamp <= upper:
            return price, "iexTrade", trade["t"]

    # Low-volume ETFs on IEX may lack an opening trade in the first minute; fall back
    # to a tight same-session quote midpoint before giving up on the symbol.
    quote = stock.get("latestQuote") or {}
    if quote.get("t"):
        bp, ap = number(quote.get("bp")), number(quote.get("ap"))
        q_stamp = eastern_time(quote["t"])
        if (
            bp and ap and bp > 0 and ap >= bp
            and q_stamp.date() == day and start <= q_stamp <= upper
            and (200 * (ap - bp) / (ap + bp)) <= Decimal("2")
        ):
            return (bp + ap) / 2, "iexTrade", quote["t"]

    minute = stock.get("minuteBar") or {}
    if minute.get("t"):
        m_price = number(minute.get("c"))
        m_stamp = eastern_time(minute["t"])
        if m_price and m_price > 0 and m_stamp.date() == day and start <= m_stamp <= upper:
            return m_price, "iexTrade", minute["t"]

    raise ValueError("outside regular trading hours")


def collect(headers, hours, now):
    start, end, _ = session(hours, now)
    day = start.date()
    live = now < end
    all_symbols = tuple(dict.fromkeys(SYMBOLS + EXTRA + ("BOXX",)))
    stocks = get_json("/v2/stocks/snapshots", {"feed": "iex", "symbols": ",".join(all_symbols)}, headers)
    required = [s for s in SYMBOLS if s in CORE_ANCHORS] or list(SYMBOLS)
    required_set = set(required)
    optional_syms = [s for s in SYMBOLS + EXTRA if s not in required_set and s in stocks]

    def options(symbol):
        price, src, price_time = _reference_price(stocks[symbol], start, end, now, day, live)
        snapshots = chain(symbol, headers)
        contracts = set()
        put_cap = price * Decimal("1.08")
        for code in snapshots:
            match = re.fullmatch(symbol + r"(\d{6})([CP])(\d{8})", code)
            if match:
                expiry = datetime.strptime(match[1], "%y%m%d").date()
                strike = Decimal(match[3]) / 1000
                if expiry >= day and strike > 0:
                    if match[2] == "P" and strike <= put_cap:
                        contracts.add((expiry, "Put", strike))
                    elif match[2] == "C" and (
                        strike > price or (symbol in ("SPY", "QQQ") and strike < price
                                           and 135 <= (expiry - day).days <= 630)
                    ):
                        contracts.add((expiry, "Call", strike))
        _, rows = coverage(symbol, day, contracts, price, snapshots)
        return [
            r | dict(source=src, price_time=price_time)
            for r in rows
            if r["status"] == "two_sided"
        ]

    def optional(symbol):
        try:
            return options(symbol)
        except (KeyError, TypeError, ValueError, OSError, FeedError, ArithmeticError):
            return []

    with ThreadPoolExecutor(max_workers=3) as pool:
        rows = [row for group in pool.map(options, required) for row in group]
        rows.extend(row for group in pool.map(optional, optional_syms) for row in group)
        return rows


def encode(data):
    return json.dumps(data, allow_nan=False, separators=(",", ":")).encode()


def publish(rows, previous, load, folder=CACHE):
    folder.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=folder) as tmp:
        path = Path(tmp) / "contracts.csv"
        if not rows:
            raise ValueError("empty chain")
        write_csv(path, rows)
        data = load(Path(tmp))
        if max(map(datetime.fromisoformat, data["latest"].values())) > datetime.fromisoformat(
            data["updated"]
        ):
            raise ValueError("future quotes")
        if data["day"] < previous["day"] or any(
            s in data["latest"] and data["latest"][s] < t for s, t in previous["latest"].items()
        ):
            raise ValueError("older quotes")
        body = encode(data)
        path.replace(folder / "contracts.csv")
        return data, body


def failure(error):
    if isinstance(error, FeedError):
        return {"HTTP 429": "触发免费接口限流", "HTTP 401": "请检查 Alpaca 密钥", "HTTP 403": "请检查 Alpaca 行情权限"}.get(
            str(error), "Alpaca 服务暂不可用"
        )
    if isinstance(error, OSError):
        return "请检查网络或缓存目录"
    return "七只 ETF 的同日数据不完整或时间异常"


class Refresh:
    def __init__(self, data, load):
        self.data, self.body, self.load = data, encode(data), load
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.hours = []
        self.calendar_day = self.retry = self.last = None
        self.requested = self.running = False
        self.error = self.calendar_error = ""

    def status(self, now, manual=False):
        with self.lock:
            ready = self.calendar_day == now.date()
            active, due = schedule(self.hours, now, self.last) if ready else (None, None)
            allowed = self.last + COOLDOWN if self.last else now
            if manual and not self.running and not self.requested and now >= allowed:
                self.requested = True
                self.wake.set()
            return dict(
                version=self.data["updated"],
                active=active,
                next=max(due, allowed).isoformat() if due else None,
                running=self.running or self.requested,
                error=self.calendar_error or self.error,
                retryAfter=max(0, int((allowed - now).total_seconds() + 0.99)),
            )

    def tick(self, now):
        with self.lock:
            manual, self.requested = self.requested, False
            need_calendar = self.calendar_day != now.date()
            if need_calendar and not manual and self.retry and now < self.retry:
                return
            if manual:
                self.running = True
                self.last = now
        if need_calendar:
            try:
                hours = calendar(now.date(), credentials(ROOT / "alpaca.env"))
                session(hours, now)
            except Exception as e:
                with self.lock:
                    self.retry = now + INTERVAL
                    self.calendar_error = "无法获取交易日历，5 分钟后重试" + (
                        "，请检查密钥" if isinstance(e, ValueError) else " · " + failure(e)
                    )
                    self.running = False
                return
            with self.lock:
                self.hours, self.calendar_day, self.calendar_error = hours, now.date(), ""
        with self.lock:
            active, due = schedule(self.hours, now, self.last)
            if not manual and (
                not active or now < due or self.requested or (self.last and now < self.last + COOLDOWN)
            ):
                return
            self.running, self.last, self.error = True, now, ""
        try:
            rows = collect(credentials(ROOT / "alpaca.env"), self.hours, now)
            data, body = publish(rows, self.data, self.load)
            with self.lock:
                self.data, self.body = data, body
        except Exception as e:
            with self.lock:
                self.error = failure(e)
        finally:
            with self.lock:
                self.running = False

    def run(self):
        while True:
            self.wake.clear()
            self.tick(datetime.now(NY))
            self.wake.wait(2)
