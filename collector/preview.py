"""Package already-built assets and public history into one local offline file."""
import json
import re

from desk import BUILD, ROOT, latest


def embed(name, raw):
    return f'<script type="application/json" id="{name}">' + raw.replace("<", r"\u003c") + "</script>"


if __name__ == "__main__":
    html = (BUILD / "options.html").read_text()
    html = re.sub(r'<script [^>]+src="/(assets/[^"]+.js)"></script>',
                  lambda m: '<script type="module">' + (BUILD / m[1]).read_text().replace("</script", r"<\/script") + "</script>", html)
    html = re.sub(r'<link [^>]+href="/(assets/[^"]+.css)">',
                  lambda m: "<style>" + (BUILD / m[1]).read_text() + "</style>", html)
    data = embed("offline", json.dumps(latest()))
    if (ROOT / "sector.json").exists():
        data += embed("sector-data", (ROOT / "sector.json").read_text())
    if (ROOT / "wheel.json").exists():
        data += embed("wheel-data", (ROOT / "wheel.json").read_text())
    data += embed("benchmarks", (ROOT / "benchmarks.json").read_text())
    for ticker in ("spy", "qqq"):
        data += embed("long-" + ticker.upper(), (ROOT / f"long-{ticker}.json").read_text())
    for ticker in ("spy", "qqq", "iwm"):
        data += embed("history-" + ticker.upper(), (ROOT / f"replay-{ticker}.json").read_text())
    (ROOT / "history-workbench.html").write_text(html.replace("</body>", data + "</body>"))
