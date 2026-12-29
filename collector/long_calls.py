"""Long Call signal picks and deduplicated liquidation paths for PMCC and LEAPS."""
import json

from snapshot import ROOT


def export(db, symbol, days):
    db.execute("""
        create temp table far as
        select i, d.close, expiration, strike, bid, ask, delta,
               expiration::date-c.date::date dte
        from chains c join days d using(date)
        where type='call' and expiration::date-c.date::date between 1 and 820
          and ask>=bid and bid>=0 and ask>0 and isfinite(ask)
          and contract_id=symbol || strftime(expiration::date,'%y%m%d') || 'C' ||
              lpad(cast(round(strike*1000)::int as varchar),8,'0');
        create temp table signals as
        select i, term, target, expiration, strike, delta
        from far
        join (values (180,45),(365,75),(540,90),(730,90)) t(term,tol) on abs(dte-term)<=tol
        join (values (70),(80),(90)) a(target) on abs(delta*100-target)<=5
        where bid>0 and strike<close and 200*(ask-bid)/(ask+bid)<=10
        qualify row_number() over(partition by i,term,target
          order by abs(dte-term), abs(delta*100-target), expiration,strike)=1
    """)
    paths, refs = [], {}
    signals = [{} for _ in days]
    for exp, strike, first, last, quotes in db.sql("""
        select expiration, strike, min(i), max(i), list([i,bid,ask] order by i)
        from far semi join signals using(expiration,strike)
        group by expiration, strike order by expiration,strike
    """).fetchall():
        bids = [None] * (last-first+1)
        asks = {}
        for i, bid, ask in quotes:
            i = int(i)
            if i in asks:
                raise ValueError("Duplicate long call")
            bids[i-first] = bid
            asks[i] = ask
        refs[exp, strike] = (len(paths), asks)
        paths.append(dict(expiry=exp, strike=strike, offset=first, bids=bids))
    for i, term, target, exp, k, delta in db.sql("from signals order by i,term,target").fetchall():
        idx, asks = refs[exp, k]
        if i+1 not in asks:
            continue
        q = paths[idx]
        if q["bids"][i+1-q["offset"]] <= 0 or asks[i+1] < max(0, days[i+1]["spot"]-k):
            continue
        signals[i][f"{term}/{target}"] = [idx, asks[i+1], delta]
    payload = dict(paths=paths, signals=signals, dates=[d["date"] for d in days])
    dest = ROOT / f"long-{symbol}.json"
    tmp = dest.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, separators=(",", ":"), allow_nan=False))
    tmp.replace(dest)
    print(symbol, "far contracts", len(paths), "executable picks", sum(map(len, signals)))
