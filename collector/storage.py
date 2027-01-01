"""Unified storage layer for US options: local filesystem or GCS + ZSTD Parquet + DuckDB."""
import json
import os
import tempfile
from pathlib import Path
from typing import Any

from snapshot import ROOT

DEFAULT_GCS_PREFIX = "us-options"

# Canonical column types for DuckDB Parquet serialization.
INTRADAY_COLUMNS = (
    ("symbol", "VARCHAR"),
    ("date", "VARCHAR"),
    ("close", "DOUBLE"),
    ("expiry", "VARCHAR"),
    ("dte", "INTEGER"),
    ("side", "VARCHAR"),
    ("strike", "DOUBLE"),
    ("bid", "DOUBLE"),
    ("ask", "DOUBLE"),
    ("mid", "DOUBLE"),
    ("spread_pct", "DOUBLE"),
    ("status", "VARCHAR"),
    ("delta", "DOUBLE"),
    ("gamma", "DOUBLE"),
    ("theta", "DOUBLE"),
    ("vega", "DOUBLE"),
    ("rho", "DOUBLE"),
    ("iv", "DOUBLE"),
    ("bid_size", "BIGINT"),
    ("day_volume", "BIGINT"),
    ("day_trades", "BIGINT"),
    ("code", "VARCHAR"),
    ("feed", "VARCHAR"),
    ("quote_time", "VARCHAR"),
    ("source", "VARCHAR"),
    ("price_time", "VARCHAR"),
    ("captured_at", "VARCHAR"),
)

STOCK_BAR_COLUMNS = (
    ("symbol", "VARCHAR"),
    ("date", "VARCHAR"),
    ("raw_close", "DOUBLE"),
    ("adj_close", "DOUBLE"),
)

OPTION_BAR_COLUMNS = (
    ("symbol", "VARCHAR"),
    ("side", "VARCHAR"),
    ("code", "VARCHAR"),
    ("expiry", "VARCHAR"),
    ("strike", "DOUBLE"),
    ("date", "VARCHAR"),
    ("close", "DOUBLE"),
    ("volume", "BIGINT"),
    ("trades", "BIGINT"),
)

HOLDING_COLUMNS = (
    ("symbol", "VARCHAR"),
    ("date", "VARCHAR"),
    ("adj_close", "DOUBLE"),
)


def _coerce(value: Any, sql_type: str) -> Any:
    if value in (None, ""):
        return None
    if sql_type == "VARCHAR":
        return str(value)
    if sql_type in ("INTEGER", "BIGINT"):
        return int(float(value))
    if sql_type == "DOUBLE":
        return float(value)
    return value


def write_parquet_file(path: Path, rows: list[dict[str, Any]], columns: tuple[tuple[str, str], ...]) -> Path:
    """Write typed rows to a ZSTD-compressed Parquet file using DuckDB."""
    import duckdb

    path.parent.mkdir(parents=True, exist_ok=True)
    col_defs = ", ".join(f'"{name}" {typ}' for name, typ in columns)
    placeholders = ", ".join("?" for _ in columns)
    tmp = path.with_suffix(path.suffix + ".tmp")
    con = duckdb.connect(":memory:")
    try:
        con.execute(f"CREATE TABLE t ({col_defs})")
        if rows:
            tuples = [
                tuple(_coerce(row.get(name), typ) for name, typ in columns)
                for row in rows
            ]
            con.executemany(f"INSERT INTO t VALUES ({placeholders})", tuples)
        escaped = str(tmp).replace("'", "''")
        con.execute(f"COPY t TO '{escaped}' (FORMAT PARQUET, COMPRESSION ZSTD)")
    finally:
        con.close()
    tmp.replace(path)
    return path


def read_parquet_file(path: Path) -> list[dict[str, Any]]:
    """Read a Parquet file into a list of dicts using DuckDB."""
    import duckdb

    con = duckdb.connect(":memory:")
    try:
        escaped = str(path).replace("'", "''")
        rel = con.sql(f"SELECT * FROM read_parquet('{escaped}')")
        cols = rel.columns
        return [dict(zip(cols, row)) for row in rel.fetchall()]
    finally:
        con.close()


class LocalStore:
    """Local filesystem store with atomic writes."""

    kind = "local"

    def __init__(self, root: Path | str | None = None):
        env_dir = os.environ.get("US_OPTIONS_DATA_DIR", "").strip()
        self.root = Path(root or env_dir or ROOT)
        self.root.mkdir(parents=True, exist_ok=True)

    def path_for(self, key: str) -> Path:
        clean = key.lstrip("/")
        target = (self.root / clean).resolve()
        root_resolved = self.root.resolve()
        if target != root_resolved and root_resolved not in target.parents:
            raise ValueError(f"Unsafe storage key: {key}")
        return target

    def exists(self, key: str) -> bool:
        return self.path_for(key).exists()

    def read_bytes(self, key: str) -> bytes | None:
        p = self.path_for(key)
        if not p.exists():
            return None
        return p.read_bytes()

    def write_bytes(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> str:
        p = self.path_for(key)
        p.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=p.parent, delete=False, suffix=".tmp") as fh:
            fh.write(data)
            tmp_path = Path(fh.name)
        tmp_path.replace(p)
        return str(p)

    def read_json(self, key: str, default: Any = None) -> Any:
        raw = self.read_bytes(key)
        if raw is None:
            return default
        return json.loads(raw.decode("utf-8"))

    def write_json(self, key: str, obj: Any) -> str:
        raw = json.dumps(obj, allow_nan=False, separators=(",", ":")).encode("utf-8")
        return self.write_bytes(key, raw, content_type="application/json")

    def list_keys(self, prefix: str = "") -> list[str]:
        base = self.path_for(prefix) if prefix else self.root
        if not base.exists():
            return []
        root_resolved = self.root.resolve()
        if base.is_file():
            return [base.relative_to(root_resolved).as_posix()]
        return sorted(
            p.relative_to(root_resolved).as_posix()
            for p in base.rglob("*")
            if p.is_file() and not p.name.endswith(".tmp")
        )

    def write_parquet(
        self,
        key: str,
        rows: list[dict[str, Any]],
        columns: tuple[tuple[str, str], ...],
    ) -> str:
        p = self.path_for(key)
        write_parquet_file(p, rows, columns)
        return str(p)

    def read_parquet(self, key: str) -> list[dict[str, Any]]:
        p = self.path_for(key)
        if not p.exists():
            return []
        return read_parquet_file(p)

    def materialize_prefix(self, prefix: str) -> Path:
        return self.path_for(prefix) if prefix else self.root


class GcsStore:
    """Google Cloud Storage store with local scratch directory for DuckDB/Parquet."""

    kind = "gcs"

    def __init__(
        self,
        bucket_name: str,
        prefix: str = DEFAULT_GCS_PREFIX,
        cache_dir: Path | str | None = None,
        client: Any = None,
    ):
        self.bucket_name = bucket_name.strip()
        self.prefix = prefix.strip("/")
        self.cache_dir = Path(
            cache_dir or os.environ.get("US_OPTIONS_CACHE_DIR", "/tmp/us-options-cache")
        )
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        if client is None:
            from google.cloud import storage

            client = storage.Client()
        self._client = client
        self._bucket = self._client.bucket(self.bucket_name)

    def _blob_name(self, key: str) -> str:
        clean = key.lstrip("/")
        return f"{self.prefix}/{clean}" if self.prefix else clean

    def _local_cache_path(self, key: str) -> Path:
        p = self.cache_dir / key.lstrip("/")
        p.parent.mkdir(parents=True, exist_ok=True)
        return p

    def exists(self, key: str) -> bool:
        return bool(self._bucket.blob(self._blob_name(key)).exists())

    def read_bytes(self, key: str) -> bytes | None:
        blob = self._bucket.blob(self._blob_name(key))
        if not blob.exists():
            return None
        return blob.download_as_bytes()

    def write_bytes(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> str:
        blob = self._bucket.blob(self._blob_name(key))
        blob.upload_from_string(data, content_type=content_type)
        return f"gs://{self.bucket_name}/{blob.name}"

    def read_json(self, key: str, default: Any = None) -> Any:
        raw = self.read_bytes(key)
        if raw is None:
            return default
        return json.loads(raw.decode("utf-8"))

    def write_json(self, key: str, obj: Any) -> str:
        raw = json.dumps(obj, allow_nan=False, separators=(",", ":")).encode("utf-8")
        return self.write_bytes(key, raw, content_type="application/json")

    def list_keys(self, prefix: str = "") -> list[str]:
        full_prefix = self._blob_name(prefix)
        strip_prefix = f"{self.prefix}/" if self.prefix else ""
        keys = []
        for blob in self._client.list_blobs(self.bucket_name, prefix=full_prefix):
            name = blob.name
            if name.endswith("/"):
                continue
            if strip_prefix and name.startswith(strip_prefix):
                name = name[len(strip_prefix) :]
            keys.append(name)
        return sorted(keys)

    def write_parquet(
        self,
        key: str,
        rows: list[dict[str, Any]],
        columns: tuple[tuple[str, str], ...],
    ) -> str:
        local = self._local_cache_path(key)
        write_parquet_file(local, rows, columns)
        blob = self._bucket.blob(self._blob_name(key))
        blob.upload_from_filename(str(local), content_type="application/vnd.apache.parquet")
        return f"gs://{self.bucket_name}/{blob.name}"

    def read_parquet(self, key: str) -> list[dict[str, Any]]:
        raw = self.read_bytes(key)
        if raw is None:
            return []
        local = self._local_cache_path(key)
        local.write_bytes(raw)
        return read_parquet_file(local)

    def materialize_prefix(self, prefix: str) -> Path:
        """Download all files under prefix into local cache for DuckDB glob queries."""
        for key in self.list_keys(prefix):
            raw = self.read_bytes(key)
            if raw is not None:
                self._local_cache_path(key).write_bytes(raw)
        target = self.cache_dir / prefix.lstrip("/") if prefix else self.cache_dir
        target.mkdir(parents=True, exist_ok=True)
        return target


class GitHubReleaseStore:
    """Zero-cost permanent object store backed by GitHub Releases (Parquet + JSON assets).

    Key layout:
      - archive/intraday/date=YYYY-MM-DD/snap_HHMM.parquet -> release tag `archive-YYYY-MM`
      - history/...                                        -> release tag `history-data`
      - live/... | artifacts/... | state/...               -> release tag `live-data`
    """

    kind = "github-releases"

    def __init__(
        self,
        repo: str,
        token: str,
        *,
        cache_dir: Path | str | None = None,
        api_base: str = "https://api.github.com",
        request_fn: Any = None,
    ):
        self.repo = repo.strip()
        self.token = token.strip()
        if not self.repo or "/" not in self.repo:
            raise ValueError("US_OPTIONS_GH_REPO must be in owner/repo format")
        if not self.token:
            raise ValueError("GitHub token missing (set US_OPTIONS_GH_TOKEN or GITHUB_TOKEN)")
        self.api_base = api_base.rstrip("/")
        self.cache_dir = Path(
            cache_dir or os.environ.get("US_OPTIONS_CACHE_DIR", "/tmp/us-options-cache")
        )
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self._request_fn = request_fn or self._default_request
        self._release_cache: dict[str, dict[str, Any]] = {}
        import threading

        self._lock = threading.RLock()

    @staticmethod
    def _default_request(
        method: str,
        url: str,
        headers: dict[str, str],
        body: bytes | None = None,
        timeout: int = 120,
    ) -> tuple[int, bytes]:
        from urllib.error import HTTPError
        from urllib.request import Request, urlopen

        req = Request(url, data=body, headers=headers, method=method)
        try:
            with urlopen(req, timeout=timeout) as resp:
                return resp.status, resp.read()
        except HTTPError as err:
            return err.code, err.read()

    def _request(
        self,
        method: str,
        url: str,
        headers: dict[str, str],
        body: bytes | None = None,
        timeout: int = 120,
    ) -> tuple[int, bytes]:
        import time
        from urllib.error import URLError

        delays = (1.0, 3.0)
        for attempt in range(len(delays) + 1):
            try:
                status, raw = self._request_fn(method, url, headers, body, timeout)
            except (URLError, TimeoutError, OSError):
                if attempt >= len(delays):
                    raise
                time.sleep(delays[attempt])
                continue
            if status in (429, 500, 502, 503, 504) and attempt < len(delays):
                time.sleep(delays[attempt])
                continue
            return status, raw
        raise RuntimeError("unreachable retry state")

    def _headers(self, accept: str = "application/vnd.github+json", content_type: str | None = None) -> dict[str, str]:
        h = {
            "Authorization": f"Bearer {self.token}",
            "Accept": accept,
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "us-options-desk",
        }
        if content_type:
            h["Content-Type"] = content_type
        return h

    @staticmethod
    def _route_key(key: str) -> tuple[str, str]:
        clean = key.lstrip("/")
        if clean.startswith("archive/intraday/"):
            rest = clean[len("archive/intraday/") :]
            parts = rest.split("/")
            # Expected: date=YYYY-MM-DD/snap_HHMM.parquet
            ym = "misc"
            for p in parts:
                if p.startswith("date=") and len(p) >= 12:
                    ym = p[5:12]
                    break
            return f"archive-{ym}", rest.replace("/", "__").replace("=", "--eq--")
        if clean.startswith("history/"):
            return "history-data", clean.replace("/", "__").replace("=", "--eq--")
        return "live-data", clean.replace("/", "__").replace("=", "--eq--")

    @staticmethod
    def _unroute_asset(tag: str, asset_name: str) -> str:
        decoded = asset_name.replace("--eq--", "=").replace("__", "/")
        # Backward compatibility for assets uploaded before '--eq--' encoding (GitHub maps '=' to '.').
        for prefix in ("date.", "symbol.", "side."):
            decoded = decoded.replace(prefix, prefix[:-1] + "=")
        if tag.startswith("archive-"):
            return "archive/intraday/" + decoded
        return decoded

    def _local_cache_path(self, key: str) -> Path:
        p = self.cache_dir / key.lstrip("/")
        p.parent.mkdir(parents=True, exist_ok=True)
        return p

    def _get_release(self, tag: str, *, create: bool = False) -> dict[str, Any] | None:
        with self._lock:
            if tag in self._release_cache:
                return self._release_cache[tag]
            status, raw = self._request(
                "GET",
                f"{self.api_base}/repos/{self.repo}/releases/tags/{tag}",
                self._headers(),
                None,
            )
            if status == 200:
                rel = json.loads(raw.decode("utf-8"))
                self._release_cache[tag] = rel
                return rel
            if status == 404 and not create:
                return None
            if status == 404 and create:
                payload = json.dumps(
                    {
                        "tag_name": tag,
                        "name": f"US Options Storage ({tag})",
                        "body": "Automated Parquet & JSON data storage managed by us-options collector.",
                        "draft": False,
                        "prerelease": False,
                    }
                ).encode("utf-8")
                c_status, c_raw = self._request(
                    "POST",
                    f"{self.api_base}/repos/{self.repo}/releases",
                    self._headers(content_type="application/json"),
                    payload,
                )
                if c_status in (200, 201):
                    rel = json.loads(c_raw.decode("utf-8"))
                    self._release_cache[tag] = rel
                    return rel
                raise RuntimeError(f"Failed to create GitHub Release {tag}: HTTP {c_status}")
            raise RuntimeError(f"GitHub Release lookup failed for {tag}: HTTP {status}")

    def _find_asset(self, rel: dict[str, Any], asset_name: str) -> dict[str, Any] | None:
        legacy_name = asset_name.replace("--eq--", ".")
        for asset in rel.get("assets") or []:
            if asset.get("name") in (asset_name, legacy_name):
                return asset
        return None

    def exists(self, key: str) -> bool:
        with self._lock:
            tag, asset_name = self._route_key(key)
            rel = self._get_release(tag, create=False)
            if not rel:
                return False
            return self._find_asset(rel, asset_name) is not None

    def read_bytes(self, key: str) -> bytes | None:
        with self._lock:
            tag, asset_name = self._route_key(key)
            rel = self._get_release(tag, create=False)
            if not rel:
                return None
            asset = self._find_asset(rel, asset_name)
            if not asset:
                return None
            asset_url = asset["url"]
        status, raw = self._request(
            "GET",
            asset_url,
            self._headers(accept="application/octet-stream"),
            None,
        )
        if status == 404:
            return None
        if status != 200:
            raise RuntimeError(f"Failed to download asset {asset_name}: HTTP {status}")
        return raw

    def write_bytes(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> str:
        from urllib.parse import quote

        with self._lock:
            tag, asset_name = self._route_key(key)
            rel = self._get_release(tag, create=True)
            assert rel is not None
            existing = self._find_asset(rel, asset_name)
            upload_base = rel["upload_url"].split("{", 1)[0]

            if not existing:
                upload_url = f"{upload_base}?name={quote(asset_name)}"
                u_status, u_raw = self._request(
                    "POST",
                    upload_url,
                    self._headers(content_type=content_type),
                    data,
                )
                if u_status not in (200, 201):
                    raise RuntimeError(f"Failed to upload asset {asset_name}: HTTP {u_status}")
                uploaded = json.loads(u_raw.decode("utf-8"))
                rel.setdefault("assets", []).append(uploaded)
                return f"gh://{self.repo}/{tag}/{asset_name}"

            # Safe replacement: upload to a staging name first so the existing asset stays intact
            # if the upload fails mid-flight. Only delete and PATCH rename after upload succeeds.
            staging_name = f"staging__{asset_name}"
            stale = self._find_asset(rel, staging_name)
            if stale:
                self._request("DELETE", stale["url"], self._headers(), None)
                rel["assets"] = [a for a in (rel.get("assets") or []) if a.get("id") != stale.get("id")]

            upload_url = f"{upload_base}?name={quote(staging_name)}"
            u_status, u_raw = self._request(
                "POST",
                upload_url,
                self._headers(content_type=content_type),
                data,
            )
            if u_status not in (200, 201):
                raise RuntimeError(f"Failed to upload staging asset {staging_name}: HTTP {u_status}")
            uploaded = json.loads(u_raw.decode("utf-8"))

            d_status, _ = self._request("DELETE", existing["url"], self._headers(), None)
            if d_status not in (200, 204, 404):
                # Best-effort cleanup of staging asset if deleting old asset failed.
                self._request("DELETE", uploaded["url"], self._headers(), None)
                raise RuntimeError(f"Failed to replace asset {asset_name}: HTTP {d_status}")
            rel["assets"] = [a for a in (rel.get("assets") or []) if a.get("id") != existing.get("id")]

            p_status, p_raw = self._request(
                "PATCH",
                uploaded["url"],
                self._headers(content_type="application/json"),
                json.dumps({"name": asset_name}).encode("utf-8"),
            )
            if p_status in (200, 201):
                renamed = json.loads(p_raw.decode("utf-8"))
                rel.setdefault("assets", []).append(renamed)
            else:
                # Keep staging record so recovery can rename it rather than silently losing it.
                rel.setdefault("assets", []).append(uploaded)
                raise RuntimeError(f"Failed to rename staging asset {staging_name} -> {asset_name}: HTTP {p_status}")
            return f"gh://{self.repo}/{tag}/{asset_name}"

    def read_json(self, key: str, default: Any = None) -> Any:
        raw = self.read_bytes(key)
        if raw is None:
            return default
        return json.loads(raw.decode("utf-8"))

    def write_json(self, key: str, obj: Any) -> str:
        raw = json.dumps(obj, allow_nan=False, separators=(",", ":")).encode("utf-8")
        return self.write_bytes(key, raw, content_type="application/json")

    def _list_releases(self) -> list[dict[str, Any]]:
        releases: list[dict[str, Any]] = []
        for page in range(1, 20):
            status, raw = self._request(
                "GET",
                f"{self.api_base}/repos/{self.repo}/releases?per_page=100&page={page}",
                self._headers(),
                None,
            )
            if status != 200:
                raise RuntimeError(f"Failed to list GitHub releases: HTTP {status}")
            batch = json.loads(raw.decode("utf-8"))
            if not batch:
                break
            for rel in batch:
                self._release_cache[rel["tag_name"]] = rel
            releases.extend(batch)
            if len(batch) < 100:
                break
        return releases

    def list_keys(self, prefix: str = "") -> list[str]:
        clean_prefix = prefix.lstrip("/")
        if clean_prefix.startswith("history/"):
            rel = self._get_release("history-data", create=False)
            releases = [rel] if rel else []
        elif clean_prefix.startswith(("live/", "artifacts/", "state/")):
            rel = self._get_release("live-data", create=False)
            releases = [rel] if rel else []
        else:
            releases = self._list_releases()

        keys = []
        for rel in releases:
            tag = rel.get("tag_name", "")
            for asset in rel.get("assets") or []:
                if asset["name"].startswith("staging__"):
                    continue
                key = self._unroute_asset(tag, asset["name"])
                if not clean_prefix or key.startswith(clean_prefix):
                    keys.append(key)
        return sorted(set(keys))

    def write_parquet(
        self,
        key: str,
        rows: list[dict[str, Any]],
        columns: tuple[tuple[str, str], ...],
    ) -> str:
        local = self._local_cache_path(key)
        write_parquet_file(local, rows, columns)
        return self.write_bytes(key, local.read_bytes(), content_type="application/vnd.apache.parquet")

    def read_parquet(self, key: str) -> list[dict[str, Any]]:
        raw = self.read_bytes(key)
        if raw is None:
            return []
        local = self._local_cache_path(key)
        local.write_bytes(raw)
        return read_parquet_file(local)

    def materialize_prefix(self, prefix: str) -> Path:
        for key in self.list_keys(prefix):
            local = self._local_cache_path(key)
            if not local.exists():
                raw = self.read_bytes(key)
                if raw is not None:
                    local.write_bytes(raw)
        target = self.cache_dir / prefix.lstrip("/") if prefix else self.cache_dir
        target.mkdir(parents=True, exist_ok=True)
        return target


def open_store(
    *,
    bucket: str | None = None,
    prefix: str | None = None,
    data_dir: Path | str | None = None,
    gh_repo: str | None = None,
    gh_token: str | None = None,
) -> LocalStore | GcsStore | GitHubReleaseStore:
    """Create GcsStore, GitHubReleaseStore, or LocalStore based on environment configuration."""
    bucket_name = (bucket if bucket is not None else os.environ.get("US_OPTIONS_GCS_BUCKET", "")).strip()
    if bucket_name:
        pfx = prefix if prefix is not None else os.environ.get("US_OPTIONS_GCS_PREFIX", DEFAULT_GCS_PREFIX)
        return GcsStore(bucket_name=bucket_name, prefix=pfx)
    repo = (gh_repo if gh_repo is not None else os.environ.get("US_OPTIONS_GH_REPO", "")).strip()
    if repo:
        tok = (
            gh_token
            if gh_token is not None
            else (os.environ.get("US_OPTIONS_GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or "")
        ).strip()
        return GitHubReleaseStore(repo=repo, token=tok)
    return LocalStore(root=data_dir)


def query_parquet_archive(
    store: LocalStore | GcsStore,
    sql: str,
    *,
    prefix: str = "archive/intraday",
) -> list[dict[str, Any]]:
    """Run an analytical DuckDB SQL query against Parquet files under prefix.

    Inside `sql`, use `{glob}` as placeholder for the materialized Parquet glob path
    (e.g. `SELECT date, count(*) FROM read_parquet('{glob}', hive_partitioning=true) GROUP BY 1`).
    """
    import duckdb

    base = store.materialize_prefix(prefix)
    parquet_files = list(base.rglob("*.parquet"))
    if not parquet_files:
        return []
    glob_pattern = str(base / "**" / "*.parquet").replace("'", "''")
    query = sql.replace("{glob}", glob_pattern)
    con = duckdb.connect(":memory:")
    try:
        rel = con.sql(query)
        cols = rel.columns
        out = []
        for row in rel.fetchall():
            out.append(
                {
                    c: (v.isoformat() if hasattr(v, "isoformat") else v)
                    for c, v in zip(cols, row)
                }
            )
        return out
    finally:
        con.close()
