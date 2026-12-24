# input: MySQL credentials, optional ReelShort search endpoint, and authenticated HTTP requests
# output: Stable rankings, manifests, bounded video assets, live series matches, and v1 compatibility
# pos: Private read-model API behind the Storyflow edge gateway

from __future__ import annotations

import argparse
from collections import OrderedDict, deque
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hmac
import json
import os
import re
import threading
import time
from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Generic, TypeVar
from urllib.parse import parse_qs, urlsplit

import catalog_domain
import catalog_sources
import pymysql
from pymysql.cursors import DictCursor
from reelshort_search import ReelShortSearchClient, ReelShortSearchError

MANIFEST_PATH = re.compile(
    r"/v2/series/(?P<source>[a-z0-9-]{1,32})/"
    r"(?P<source_id>[A-Za-z0-9_-]{1,64})/manifest"
)


@dataclass(frozen=True)
class Settings:
    db_host: str
    db_port: int
    db_name: str
    db_user: str
    db_password: str
    origin_token: str
    host: str = "0.0.0.0"
    port: int = 8788
    reelshort_search_url: str = ""
    db_pool_size: int = 16
    db_pool_timeout_seconds: float = 5.0
    db_pool_max_idle_seconds: float = 300.0
    db_pool_max_lifetime_seconds: float = 1800.0
    ranking_cache_ttl_seconds: float = 45.0
    http_max_workers: int = 32
    http_max_pending_requests: int = 64

    @classmethod
    def from_env(cls) -> Settings:
        required = {
            name: os.environ.get(name, "").strip()
            for name in ("DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD", "ORIGIN_TOKEN")
        }
        missing = [name for name, value in required.items() if not value]
        if missing:
            raise ValueError(f"missing environment variables: {', '.join(missing)}")
        if len(required["ORIGIN_TOKEN"]) < 32:
            raise ValueError("ORIGIN_TOKEN must contain at least 32 characters")
        return cls(
            db_host=required["DB_HOST"],
            db_port=_integer_env("DB_PORT", 3306, 1, 65535),
            db_name=required["DB_NAME"],
            db_user=required["DB_USER"],
            db_password=required["DB_PASSWORD"],
            origin_token=required["ORIGIN_TOKEN"],
            host=os.environ.get("HOST", "0.0.0.0").strip() or "0.0.0.0",
            port=_integer_env("PORT", 8788, 1, 65535),
            reelshort_search_url=os.environ.get("REELSHORT_SEARCH_URL", "").strip(),
            db_pool_size=_integer_env("DB_POOL_SIZE", 16, 1, 128),
            db_pool_timeout_seconds=float(_integer_env("DB_POOL_TIMEOUT_SECONDS", 5, 1, 60)),
            db_pool_max_idle_seconds=float(_integer_env("DB_POOL_MAX_IDLE_SECONDS", 300, 10, 3600)),
            db_pool_max_lifetime_seconds=float(_integer_env("DB_POOL_MAX_LIFETIME_SECONDS", 1800, 60, 86400)),
            ranking_cache_ttl_seconds=float(_integer_env("RANKING_CACHE_TTL_SECONDS", 45, 0, 300)),
            http_max_workers=_integer_env("HTTP_MAX_WORKERS", 32, 2, 256),
            http_max_pending_requests=_integer_env("HTTP_MAX_PENDING_REQUESTS", 64, 0, 1024),
        )


_T = TypeVar("_T")


@dataclass
class _PooledConnection:
    conn: object
    created_at: float
    last_used_at: float


class MySQLConnectionPool:
    def __init__(
        self,
        connect_factory: Callable[[], object],
        *,
        max_size: int = 16,
        acquire_timeout: float = 5.0,
        max_idle_seconds: float = 300.0,
        max_lifetime_seconds: float = 1800.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if max_size < 1:
            raise ValueError("max_size must be at least 1")
        self._connect_factory = connect_factory
        self._max_size = max_size
        self._acquire_timeout = acquire_timeout
        self._max_idle_seconds = max_idle_seconds
        self._max_lifetime_seconds = max_lifetime_seconds
        self._clock = clock
        self._cond = threading.Condition()
        self._idle: deque[_PooledConnection] = deque()
        self._in_use = 0
        self._closed = False

    def _safe_close(self, conn: object) -> None:
        try:
            close = getattr(conn, "close", None)
            if callable(close):
                close()
        except Exception:
            pass

    def _is_expired(self, pooled: _PooledConnection, now: float) -> bool:
        return (
            now - pooled.last_used_at > self._max_idle_seconds
            or now - pooled.created_at > self._max_lifetime_seconds
        )

    def _is_alive(self, conn: object) -> bool:
        if not getattr(conn, "open", True):
            return False
        ping = getattr(conn, "ping", None)
        if not callable(ping):
            return True
        try:
            ping(reconnect=False)
            return True
        except Exception:
            return False

    def _release_slot(self) -> None:
        with self._cond:
            self._in_use -= 1
            self._cond.notify()

    @contextmanager
    def connection(self) -> Iterator[object]:
        wait_deadline = time.monotonic() + self._acquire_timeout
        pooled: _PooledConnection | None = None
        stale: list[object] = []

        with self._cond:
            while True:
                if self._closed:
                    raise pymysql.OperationalError("connection_pool_closed")
                now = self._clock()
                while self._idle:
                    candidate = self._idle.pop()
                    if self._is_expired(candidate, now):
                        stale.append(candidate.conn)
                        continue
                    pooled = candidate
                    self._in_use += 1
                    break
                if pooled is not None:
                    break
                if self._in_use < self._max_size:
                    self._in_use += 1
                    break
                remaining = wait_deadline - time.monotonic()
                if remaining <= 0:
                    raise pymysql.OperationalError("connection_pool_exhausted")
                self._cond.wait(timeout=remaining)

        for conn in stale:
            self._safe_close(conn)

        if pooled is not None and not self._is_alive(pooled.conn):
            self._safe_close(pooled.conn)
            pooled = None

        if pooled is None:
            try:
                now = self._clock()
                pooled = _PooledConnection(
                    conn=self._connect_factory(),
                    created_at=now,
                    last_used_at=now,
                )
            except BaseException:
                self._release_slot()
                raise

        failed = False
        try:
            yield pooled.conn
        except BaseException:
            failed = True
            raise
        finally:
            now = self._clock()
            should_discard = (
                failed
                or not getattr(pooled.conn, "open", True)
                or now - pooled.created_at > self._max_lifetime_seconds
            )
            if should_discard:
                self._safe_close(pooled.conn)
                self._release_slot()
            else:
                close_outside = False
                with self._cond:
                    if self._closed:
                        close_outside = True
                    else:
                        pooled.last_used_at = now
                        self._idle.append(pooled)
                    self._in_use -= 1
                    self._cond.notify()
                if close_outside:
                    self._safe_close(pooled.conn)

    def close(self) -> None:
        with self._cond:
            self._closed = True
            idle = list(self._idle)
            self._idle.clear()
            self._cond.notify_all()
        for pooled in idle:
            self._safe_close(pooled.conn)


@dataclass
class _CacheEntry(Generic[_T]):
    value: _T
    expires_at: float


class _InflightLoad(Generic[_T]):
    def __init__(self) -> None:
        self.event = threading.Event()
        self.value: _T | None = None
        self.error: BaseException | None = None


class _ShortTTLCache(Generic[_T]):
    def __init__(
        self,
        ttl_seconds: float,
        *,
        max_entries: int = 256,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._ttl_seconds = ttl_seconds
        self._max_entries = max_entries
        self._clock = clock
        self._lock = threading.Lock()
        self._entries: OrderedDict[tuple[str, ...], _CacheEntry[_T]] = OrderedDict()
        self._inflight: dict[tuple[str, ...], _InflightLoad[_T]] = {}

    def get_or_load(self, key: tuple[str, ...], loader: Callable[[], _T]) -> _T:
        if self._ttl_seconds <= 0:
            return loader()

        with self._lock:
            now = self._clock()
            entry = self._entries.get(key)
            if entry is not None:
                if now < entry.expires_at:
                    self._entries.move_to_end(key)
                    return entry.value
                del self._entries[key]

            inflight = self._inflight.get(key)
            if inflight is None:
                inflight = _InflightLoad()
                self._inflight[key] = inflight
                is_leader = True
            else:
                is_leader = False

        if not is_leader:
            inflight.event.wait()
            if inflight.error is not None:
                raise inflight.error
            return inflight.value  # type: ignore[return-value]

        try:
            value = loader()
            inflight.value = value
            with self._lock:
                expires_at = self._clock() + self._ttl_seconds
                self._entries[key] = _CacheEntry(value=value, expires_at=expires_at)
                self._entries.move_to_end(key)
                while len(self._entries) > self._max_entries:
                    self._entries.popitem(last=False)
            return value
        except BaseException as error:
            inflight.error = error
            raise
        finally:
            with self._lock:
                if self._inflight.get(key) is inflight:
                    del self._inflight[key]
            inflight.event.set()

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()


class CatalogRepository:
    def __init__(
        self,
        settings: Settings,
        reelshort_search: ReelShortSearchClient | None = None,
        *,
        connect_factory: Callable[[], object] | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.settings = settings
        self.reelshort_search = reelshort_search or (
            ReelShortSearchClient(settings.reelshort_search_url)
            if settings.reelshort_search_url
            else None
        )
        self._pool = MySQLConnectionPool(
            connect_factory or self._open_connection,
            max_size=settings.db_pool_size,
            acquire_timeout=settings.db_pool_timeout_seconds,
            max_idle_seconds=settings.db_pool_max_idle_seconds,
            max_lifetime_seconds=settings.db_pool_max_lifetime_seconds,
            clock=clock,
        )
        self._snapshot_cache: _ShortTTLCache[list[dict[str, object]]] = _ShortTTLCache(
            settings.ranking_cache_ttl_seconds, clock=clock
        )
        self._ranking_cache: _ShortTTLCache[list[dict[str, object]]] = _ShortTTLCache(
            settings.ranking_cache_ttl_seconds, clock=clock
        )

    def _open_connection(self):
        return pymysql.connect(
            host=self.settings.db_host,
            port=self.settings.db_port,
            user=self.settings.db_user,
            password=self.settings.db_password,
            database=self.settings.db_name,
            charset="utf8mb4",
            cursorclass=DictCursor,
            autocommit=True,
            connect_timeout=5,
            read_timeout=15,
            write_timeout=10,
        )

    def _connect(self):
        return self._pool.connection()

    def close(self) -> None:
        self._pool.close()
        self._snapshot_cache.clear()
        self._ranking_cache.clear()

    def sources(self) -> list[dict[str, object]]:
        return catalog_sources.list_sources()

    def video_sources(self) -> list[dict[str, object]]:
        return catalog_sources.list_video_sources()

    def video_assets(
        self,
        source: str,
        search: str,
        source_series_id: str,
        limit: int,
        offset: int,
    ) -> dict[str, object]:
        with self._connect() as connection, connection.cursor() as cursor:  # type: ignore[attr-defined]
            page = catalog_sources.query_video_assets(
                cursor, source, search, source_series_id, limit, offset
            )
        if (
            source == "reelshort"
            and search
            and not source_series_id
            and self.reelshort_search is not None
        ):
            try:
                page["seriesSearch"] = self.reelshort_search.search(search, limit)
            except ReelShortSearchError:
                page["seriesSearch"] = {"status": "unavailable", "returned": 0, "matches": []}
        return page

    def snapshots(self, source: str, ranking_kind: str) -> list[dict[str, object]]:
        def _load() -> list[dict[str, object]]:
            with self._connect() as connection, connection.cursor() as cursor:  # type: ignore[attr-defined]
                return catalog_sources.list_snapshots(cursor, source, ranking_kind)

        return list(self._snapshot_cache.get_or_load((source, ranking_kind), _load))

    def ranking_group(
        self, source: str, ranking_kind: str, snapshot_key: str
    ) -> dict[str, object] | None:
        snapshots = self.snapshots(source, ranking_kind)
        snapshot = _select_snapshot(snapshots, snapshot_key)
        if snapshot is None:
            return None
        resolved_key = str(snapshot["key"])

        def _load_entries() -> list[dict[str, object]]:
            with self._connect() as connection, connection.cursor() as cursor:  # type: ignore[attr-defined]
                return catalog_sources.list_rankings(
                    cursor, source, ranking_kind, snapshot
                )

        entries = list(
            self._ranking_cache.get_or_load(
                (source, ranking_kind, resolved_key), _load_entries
            )
        )
        return {
            "source": source,
            "snapshot": snapshot,
            "total": len(entries),
            "entries": entries,
        }

    def manifest(self, source: str, source_id: str) -> dict[str, object] | None:
        with self._connect() as connection, connection.cursor() as cursor:  # type: ignore[attr-defined]
            return catalog_sources.get_manifest(cursor, source, source_id)

    def legacy_series(self) -> list[dict[str, object]]:
        with self._connect() as connection, connection.cursor() as cursor:  # type: ignore[attr-defined]
            return catalog_sources.list_complete_hongguo_series(cursor)

    def ready(self) -> bool:
        with self._connect() as connection, connection.cursor() as cursor:  # type: ignore[attr-defined]
            cursor.execute("SELECT 1")
            return cursor.fetchone() is not None


class CatalogHandler(BaseHTTPRequestHandler):
    repository: CatalogRepository
    settings: Settings

    def do_GET(self) -> None:
        url = urlsplit(self.path)
        if url.path == "/health":
            self._json(HTTPStatus.OK, {"status": "ok"})
            return
        if not hmac.compare_digest(
            self.headers.get("X-Storyflow-Origin-Token", ""), self.settings.origin_token
        ):
            self._json(HTTPStatus.UNAUTHORIZED, {"error": "unauthorized"})
            return
        query = parse_qs(url.query, keep_blank_values=True)
        try:
            if url.path == "/ready":
                _validate_query(query, set())
                ready = self.repository.ready()
                self._json(
                    HTTPStatus.OK if ready else HTTPStatus.SERVICE_UNAVAILABLE,
                    {"status": "ready" if ready else "not_ready"},
                )
            elif url.path == "/v2/catalog/sources":
                _validate_query(query, set())
                self._json(
                    HTTPStatus.OK,
                    {
                        "version": 2,
                        "sources": self.repository.sources(),
                        "videoSources": self.repository.video_sources(),
                    },
                )
            elif url.path == "/v2/video-assets":
                self._video_assets(query)
            elif url.path == "/v2/ranking-snapshots":
                self._ranking_snapshots(query)
            elif url.path == "/v2/rankings":
                self._rankings(query)
            elif match := MANIFEST_PATH.fullmatch(url.path):
                _validate_query(query, set())
                self._manifest(match["source"], match["source_id"])
            elif url.path == "/v1/series":
                self._legacy_series(query)
            elif url.path == "/v1/rankings/daily":
                self._legacy_rankings(query)
            elif match := re.fullmatch(r"/v1/series/(\d{1,32})/episodes", url.path):
                _validate_query(query, set())
                self._legacy_manifest(match[1])
            else:
                self._json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
        except ValueError as error:
            self._json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        except pymysql.MySQLError:
            self._json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "catalog_unavailable"})

    def _ranking_snapshots(self, query: dict[str, list[str]]) -> None:
        _validate_query(query, {"source", "rankingKind"})
        source = _query_value(query, "source", "all")
        ranking_kind = _query_value(query, "rankingKind")
        sources = _requested_sources(source)
        if source == "all" and ranking_kind:
            raise ValueError("ranking_kind_requires_single_source")
        groups = []
        for item in sources:
            kind = ranking_kind or catalog_sources.default_ranking_kind(item)
            snapshots = self.repository.snapshots(item, kind)
            groups.append(
                {
                    "source": item,
                    "rankingKind": kind,
                    "snapshots": snapshots,
                }
            )
        self._json(HTTPStatus.OK, {"version": 2, "groups": groups})

    def _video_assets(self, query: dict[str, list[str]]) -> None:
        _validate_query(query, {"source", "seriesId", "q", "limit", "offset"})
        source = _query_value(query, "source")
        if not source:
            raise ValueError("video_source_required")
        source_series_id = _query_value(query, "seriesId")
        if source_series_id and not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", source_series_id):
            raise ValueError("invalid_series_id")
        search = _query_value(query, "q")
        if len(search) > 200:
            raise ValueError("query_too_long")
        page = self.repository.video_assets(
            source,
            search,
            source_series_id,
            _query_integer(query, "limit", 20, 1, 100),
            _query_integer(query, "offset", 0, 0, catalog_sources.MAX_VIDEO_OFFSET),
        )
        self._json(HTTPStatus.OK, {"version": 2, "status": "ok", **page})

    def _rankings(self, query: dict[str, list[str]]) -> None:
        _validate_query(
            query,
            {"source", "rankingKind", "snapshot", "q", "limit", "conversionReady"},
        )
        source = _query_value(query, "source", "all")
        ranking_kind = _query_value(query, "rankingKind")
        snapshot_key = _query_value(query, "snapshot", "latest")
        search = _query_value(query, "q").casefold()
        limit = _query_integer(query, "limit", 20, 1, 100)
        readiness = _query_value(query, "conversionReady", "any")
        if readiness not in {"any", "true", "false"}:
            raise ValueError("invalid_conversion_ready")
        if source == "all" and ranking_kind:
            raise ValueError("ranking_kind_requires_single_source")
        if source == "all" and snapshot_key != "latest":
            raise ValueError("snapshot_requires_single_source")

        groups: list[dict[str, object]] = []
        for item in _requested_sources(source):
            kind = ranking_kind or catalog_sources.default_ranking_kind(item)
            group = self.repository.ranking_group(item, kind, snapshot_key)
            if group is None:
                continue
            entries = [
                entry
                for entry in group["entries"]  # type: ignore[union-attr]
                if _matches_entry(entry, search, readiness)
            ]
            groups.append({**group, "total": len(entries), "entries": entries[:limit]})
        if not groups:
            self._json(
                HTTPStatus.NOT_FOUND,
                {"version": 2, "error": "ranking_snapshot_not_found"},
            )
            return
        self._json(
            HTTPStatus.OK,
            {
                "version": 2,
                "status": "ok",
                "total": sum(int(group["total"]) for group in groups),
                "groups": groups,
            },
        )

    def _manifest(self, source: str, source_id: str) -> None:
        manifest = self.repository.manifest(source, source_id)
        if manifest is None:
            self._json(
                HTTPStatus.NOT_FOUND,
                {"version": 2, "error": "series_not_found"},
            )
            return
        if manifest["media"]["conversionReady"] is not True:  # type: ignore[index]
            self._json(
                HTTPStatus.CONFLICT,
                {
                    "version": 2,
                    "error": "manifest_not_ready",
                    "series": manifest["series"],
                    "media": manifest["media"],
                },
            )
            return
        self._json(HTTPStatus.OK, {"version": 2, **manifest})

    def _legacy_series(self, query: dict[str, list[str]]) -> None:
        _validate_query(query, {"q", "limit", "offset"})
        search = _query_value(query, "q").casefold()
        limit = _query_integer(query, "limit", 50, 1, 100)
        offset = _query_integer(query, "offset", 0, 0, 1_000_000)
        entries = self.repository.legacy_series()
        series = [
            entry for entry in entries if search in str(entry["title"]).casefold()
        ]
        self._json(
            HTTPStatus.OK,
            {
                "version": 1,
                "total": len(series),
                "series": series[offset : offset + limit],
            },
        )

    def _legacy_rankings(self, query: dict[str, list[str]]) -> None:
        _validate_query(query, {"q", "limit", "date"})
        if "date" in query:
            raise ValueError("ranking_history_unavailable")
        search = _query_value(query, "q").casefold()
        limit = _query_integer(query, "limit", 20, 1, 100)
        group = self.repository.ranking_group("hongguo", "current_hot", "latest")
        if group is None:
            self._json(HTTPStatus.NOT_FOUND, {"error": "ranking_snapshot_not_found"})
            return
        ranked = [
            entry
            for entry in group["entries"]  # type: ignore[union-attr]
            if search in str(entry["series"]["title"]).casefold()  # type: ignore[index]
        ]
        ready = [entry for entry in ranked if entry["media"]["conversionReady"] is True]  # type: ignore[index]
        observed = ranked[0]["ranking"]["observedAt"] if ranked else None  # type: ignore[index]
        quality = {
            "ranked": len(ranked),
            "ready": len(ready),
            "pendingDownload": len(ranked) - len(ready),
            "metadataIncomplete": 0,
            "unmatched": 0,
        }
        self._json(
            HTTPStatus.OK,
            {
                "version": 1,
                "status": "ok",
                "basis": "hongguo-hot-score",
                "observedAt": observed,
                "total": len(ready),
                "quality": quality,
                "series": [_legacy_ranking(entry) for entry in ready[:limit]],
            },
        )

    def _legacy_manifest(self, series_id: str) -> None:
        manifest = self.repository.manifest("hongguo", series_id)
        if manifest is None or manifest["media"]["conversionReady"] is not True:  # type: ignore[index]
            self._json(
                HTTPStatus.NOT_FOUND,
                {"error": "series_not_found_or_incomplete"},
            )
            return
        self._json(
            HTTPStatus.OK,
            {
                "version": 1,
                "series": _legacy_series_from_manifest(manifest["series"]),
                "episodes": manifest["episodes"],
            },
        )

    def do_POST(self) -> None:
        self._json(
            HTTPStatus.METHOD_NOT_ALLOWED,
            {"error": "method_not_allowed"},
            {"Allow": "GET"},
        )

    def log_message(self, format: str, *args: object) -> None:
        print(f"catalog-api: {self.address_string()} {format % args}", flush=True)

    def _json(
        self,
        status: HTTPStatus,
        body: dict[str, object],
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        encoded = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(encoded)


def _requested_sources(source: str) -> list[str]:
    if source == "all":
        return list(catalog_sources.SOURCE_DEFINITIONS)
    catalog_sources.default_ranking_kind(source)
    return [source]


def _select_snapshot(
    snapshots: list[dict[str, object]], key: str
) -> dict[str, object] | None:
    if key == "latest":
        return snapshots[0] if snapshots else None
    return next((snapshot for snapshot in snapshots if snapshot["key"] == key), None)


def _matches_entry(entry: dict[str, object], search: str, readiness: str) -> bool:
    title = str(entry["series"]["title"]).casefold()  # type: ignore[index]
    ready = entry["media"]["conversionReady"] is True  # type: ignore[index]
    return (not search or search in title) and (
        readiness == "any" or ready is (readiness == "true")
    )


def _legacy_series_record(entry: dict[str, object]) -> dict[str, object]:
    return _legacy_series_from_manifest(entry["series"])  # type: ignore[arg-type]


def _legacy_series_from_manifest(series: dict[str, object]) -> dict[str, object]:
    return {
        "id": series["sourceSeriesId"],
        "title": series["title"],
        "episodeCount": series["totalEpisodeCount"],
    }


def _legacy_ranking(entry: dict[str, object]) -> dict[str, object]:
    metrics = entry["ranking"]["metrics"]  # type: ignore[index]
    return {
        **_legacy_series_record(entry),
        "hotRank": entry["ranking"]["rank"],  # type: ignore[index]
        "hotScore": metrics.get("hotScore"),  # type: ignore[union-attr]
        "hotSignals": [f"{name}={value}" for name, value in metrics.items()],  # type: ignore[union-attr]
        "observedAt": entry["ranking"]["observedAt"],  # type: ignore[index]
        "ossReady": True,
    }


def _validate_query(query: dict[str, list[str]], allowed: set[str]) -> None:
    unknown = set(query) - allowed
    if unknown:
        raise ValueError(f"unknown_query_parameter:{min(unknown)}")
    duplicate = next((name for name, values in query.items() if len(values) != 1), None)
    if duplicate:
        raise ValueError(f"duplicate_query_parameter:{duplicate}")


def _query_value(query: dict[str, list[str]], name: str, default: str = "") -> str:
    return query.get(name, [default])[0].strip()


def _query_integer(
    query: dict[str, list[str]],
    name: str,
    default: int,
    minimum: int,
    maximum: int,
) -> int:
    raw = _query_value(query, name, str(default))
    try:
        value = int(raw)
    except ValueError as error:
        raise ValueError(f"{name}_must_be_integer") from error
    if not minimum <= value <= maximum:
        raise ValueError(f"{name}_out_of_range")
    return value


def _integer_env(name: str, default: int, minimum: int, maximum: int) -> int:
    try:
        value = int(os.environ.get(name, str(default)))
    except ValueError as error:
        raise ValueError(f"{name} must be an integer") from error
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} must be from {minimum} to {maximum}")
    return value


def self_test() -> None:
    catalog_domain.self_test()
    catalog_sources.self_test()
    snapshots = [{"key": "a"}, {"key": "b"}]
    assert _select_snapshot(snapshots, "latest") == snapshots[0]
    assert _select_snapshot(snapshots, "b") == snapshots[1]
    try:
        _validate_query({"table": ["secret"]}, {"source"})
    except ValueError as error:
        assert str(error) == "unknown_query_parameter:table"
    else:
        raise AssertionError("unknown query parameters must fail")
    print("self-test: ok")


class BoundedThreadingHTTPServer(HTTPServer):
    allow_reuse_address = True
    request_queue_size = 128

    def __init__(
        self,
        server_address: tuple[str, int],
        RequestHandlerClass: type[BaseHTTPRequestHandler],
        *,
        max_workers: int = 32,
        max_pending_requests: int = 64,
        socket_timeout: float = 30.0,
    ) -> None:
        if max_workers < 1:
            raise ValueError("max_workers must be at least 1")
        if max_pending_requests < 0:
            raise ValueError("max_pending_requests must be non-negative")
        self._max_workers = max_workers
        self._socket_timeout = socket_timeout
        self._admission = threading.BoundedSemaphore(max_workers + max_pending_requests)
        self._executor = ThreadPoolExecutor(
            max_workers=max_workers, thread_name_prefix="catalog-http"
        )
        super().__init__(server_address, RequestHandlerClass)

    def process_request(self, request, client_address) -> None:  # type: ignore[override]
        try:
            request.settimeout(self._socket_timeout)
        except OSError:
            pass
        if not self._admission.acquire(blocking=False):
            self._reject_overloaded(request)
            return
        try:
            self._executor.submit(self._handle_pooled_request, request, client_address)
        except RuntimeError:
            self._admission.release()
            self.shutdown_request(request)

    def _handle_pooled_request(self, request, client_address) -> None:
        try:
            self.finish_request(request, client_address)
        except Exception:
            self.handle_error(request, client_address)
        finally:
            self.shutdown_request(request)
            self._admission.release()

    def _reject_overloaded(self, request) -> None:
        body = b'{"error":"catalog_overloaded"}'
        response = (
            b"HTTP/1.1 503 Service Unavailable\r\n"
            b"Content-Type: application/json; charset=utf-8\r\n"
            + f"Content-Length: {len(body)}\r\n".encode("ascii")
            + b"Cache-Control: no-store\r\n"
            + b"Connection: close\r\n\r\n"
            + body
        )
        try:
            request.sendall(response)
        except OSError:
            pass
        finally:
            self.shutdown_request(request)

    def server_close(self) -> None:
        super().server_close()
        self._executor.shutdown(wait=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return
    settings = Settings.from_env()
    CatalogHandler.settings = settings
    repository = CatalogRepository(settings)
    CatalogHandler.repository = repository
    server = BoundedThreadingHTTPServer(
        (settings.host, settings.port),
        CatalogHandler,
        max_workers=settings.http_max_workers,
        max_pending_requests=settings.http_max_pending_requests,
    )
    print(f"catalog-api: listening on {settings.host}:{settings.port}", flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        repository.close()


if __name__ == "__main__":
    main()
