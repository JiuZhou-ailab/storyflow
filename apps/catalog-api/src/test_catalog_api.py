# input: Fake Catalog repository rows and authenticated local HTTP requests
# output: Regression coverage for v1 complete-series compatibility and ranking identity
# pos: Small stdlib release gate for the Catalog API compatibility surface

from __future__ import annotations

import json
import re
import sqlite3
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from http import HTTPStatus
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import catalog_sources
import pymysql
from catalog_api import (
    BoundedThreadingHTTPServer,
    CatalogHandler,
    CatalogRepository,
    MySQLConnectionPool,
    Settings,
)


class _Repository:
    last_video_query: tuple[object, ...] | None = None

    def video_sources(self) -> list[dict[str, object]]:
        return [{"id": "reelshort-app", "contentKind": "episode"}]

    def video_assets(
        self,
        source: str,
        search: str,
        source_series_id: str,
        limit: int,
        offset: int,
    ) -> dict[str, object]:
        self.last_video_query = (source, search, source_series_id, limit, offset)
        return {
            "source": source,
            "total": 1,
            "offset": offset,
            "limit": limit,
            "nextOffset": None,
            "assets": [{"sourceAssetId": "episode-1"}],
        }

    def legacy_series(self) -> list[dict[str, object]]:
        return [
            {"id": "cold-complete", "title": "Cold Complete", "episodeCount": 2},
            {"id": "hot-complete", "title": "Hot Complete", "episodeCount": 3},
        ]


class _Handler(CatalogHandler):
    def log_message(self, format: str, *args: object) -> None:
        pass


class _SqlCursor(sqlite3.Cursor):
    """Run the adapter's window and count queries on in-memory fixtures."""

    def execute(self, sql, params=()):
        sql = sql.replace("%s", "?").replace("%%", "%").replace("BINARY ", "")
        return super().execute(sql, params)


class CatalogSourceTest(unittest.TestCase):
    def setUp(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.row_factory = lambda cursor, row: dict(zip(
            (column[0] for column in cursor.description), row
        ))
        db.create_function("CONCAT_WS", -1, lambda sep, *args: sep.join(filter(None, args)))
        db.create_function(
            "REGEXP_LIKE", -1,
            lambda value, pattern, *flags: bool(re.search(
                pattern.replace("[:space:]", r"\s"), value or ""
            )),
        )
        self.cursor = db.cursor(_SqlCursor)

    def test_video_total_counts_only_returnable_rows_even_past_last_page(self):
        self.cursor.execute("""CREATE TABLE reelshort_episode_detail (
            book_id, title, chapter_id, serial_number, episode, video_url, updated_at
        )""")
        self.cursor.executemany(
            "INSERT INTO reelshort_episode_detail VALUES (?, ?, ?, 0, '', ?, NULL)",
            [
                ("book", "Title", "1", "https://one"),
                ("", "Title", "2", "https://two"),
                ("book", "  ", "3", "https://three"),
                ("book", "Title", None, "https://four"),
                ("book", "Title", "5", "HTTPS://five"),
                ("book", "Title", "6", "https://six"),
            ],
        )
        for offset, ids in enumerate((["1"], ["6"], [])):
            page = catalog_sources.query_video_assets(self.cursor, "reelshort", "", "", 1, offset)
            self.assertEqual(page["total"], 2)
            self.assertEqual([a["sourceAssetId"] for a in page["assets"]], ids)

    def test_pagination_advances_over_rows_rejected_during_conversion(self):
        valid = dict(source_series_id="book", series_title="Title", playback_url="https://one")
        rows = [dict(valid, source_asset_id=i, total=5) for i in ("", "2", "", "", "5")]
        offset = 0
        ids = []
        for expected in (2, 4, None):
            page = catalog_sources.query_video_assets(
                _Cursor(rows[offset:offset + 2]), "reelshort", "", "", 2, offset
            )
            ids.extend(a["sourceAssetId"] for a in page["assets"])
            offset = page["nextOffset"]
            self.assertEqual(offset, expected)
        self.assertEqual(ids, ["2", "5"])

    def test_next_offset_stays_within_api_limit(self):
        row = dict(source_series_id="book", series_title="Title", source_asset_id="1",
                   playback_url="https://one", total=1_000_010)
        page = catalog_sources.query_video_assets(
            _Cursor([row, row]), "reelshort", "", "", 2, 999_999
        )
        self.assertIsNone(page["nextOffset"])

    def test_dataeye_week_spacing_round_trips(self):
        for kind, table in (("weekly_rank", "rank"), ("weekly_hot", "hot")):
            name = f"dataeye_playlet_{table}_list"
            self.cursor.execute(f"""CREATE TABLE {name} (
                week, playlet_id, playlet_name, ranking, update_time,
                consume_num, total_consume_num, material_cnt, release_day
            )""")
            for week in ("2026-07-20~2026-07-26", "2026-07-20   ~  2026-07-26"):
                self.cursor.execute(f"DELETE FROM {name}")
                self.cursor.execute(
                    f"""INSERT INTO {name} (week, playlet_id, playlet_name, ranking, update_time)
                    VALUES (?, 1, 'Drama', 1, '2026-07-26 12:00:00')""",
                    (week,),
                )
                snapshot, = catalog_sources.list_snapshots(self.cursor, "dataeye", kind)
                entries = catalog_sources.list_rankings(self.cursor, "dataeye", kind, snapshot)
                self.assertEqual([e["series"]["title"] for e in entries], ["Drama"])


class CatalogApiCompatibilityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        _Handler.settings = Settings(
            db_host="unused",
            db_port=3306,
            db_name="unused",
            db_user="unused",
            db_password="unused",
            origin_token="test-origin-token-that-is-at-least-32-chars",
        )
        _Handler.repository = _Repository()  # type: ignore[assignment]
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def test_v1_series_lists_complete_series_independently_of_hot_rankings(self) -> None:
        request = Request(
            f"http://127.0.0.1:{self.server.server_port}/v1/series?q=cold",
            headers={"X-Storyflow-Origin-Token": _Handler.settings.origin_token},
        )
        with urlopen(request, timeout=2) as response:
            body = json.load(response)

        self.assertEqual(response.status, 200)
        self.assertEqual(body["total"], 1)
        self.assertEqual(body["series"][0]["id"], "cold-complete")

    def test_hongguo_rankings_dedupe_series_ids_without_rank_gaps(self) -> None:
        rows = [
            _hongguo_row("series-1", 100),
            _hongguo_row("series-1", 90),
            _hongguo_row("series-2", 80),
        ]

        entries = catalog_sources._hongguo_entries(rows)

        self.assertEqual(
            [entry["series"]["sourceSeriesId"] for entry in entries],
            ["series-1", "series-2"],
        )
        self.assertEqual([entry["ranking"]["rank"] for entry in entries], [1, 2])

    def test_dataeye_snapshots_use_allowlisted_static_queries(self) -> None:
        for ranking_kind, week in (
            ("weekly_hot", "2026-07-27 ~ 2026-08-02"),
            ("weekly_rank", "2026-07-20 ~ 2026-07-26"),
        ):
            period_start, period_end = week.split(" ~ ")
            cursor = _Cursor(
                [{"week": week, "observed_at": datetime(2026, 8, 2, 12, 0)}]
            )

            snapshots = catalog_sources.list_snapshots(
                cursor, "dataeye", ranking_kind
            )

            self.assertEqual(
                cursor.queries,
                [catalog_sources.DATAEYE_SNAPSHOT_SQL[ranking_kind]],
            )
            self.assertEqual(len(snapshots), 1)
            self.assertEqual(
                snapshots[0],
                {
                    "key": f"dataeye:{ranking_kind}:{period_start}_{period_end}",
                    "evidenceSource": "dataeye",
                    "rankingKind": ranking_kind,
                    "periodStart": period_start,
                    "periodEnd": period_end,
                    "observedAt": "2026-08-02T12:00:00+08:00",
                },
            )

        invalid_cursor = _Cursor([])
        with self.assertRaisesRegex(ValueError, "unsupported_ranking_kind"):
            catalog_sources.list_snapshots(
                invalid_cursor, "dataeye", "weekly_hot;DROP TABLE"
            )
        self.assertEqual(invalid_cursor.queries, [])

    def test_video_assets_use_a_bounded_typed_query(self) -> None:
        query = urlencode(
            {
                "source": "reelshort-app",
                "seriesId": "book-1",
                "q": "First Love",
                "limit": 10,
                "offset": 20,
            }
        )
        request = Request(
            f"http://127.0.0.1:{self.server.server_port}/v2/video-assets?{query}",
            headers={"X-Storyflow-Origin-Token": _Handler.settings.origin_token},
        )
        with urlopen(request, timeout=2) as response:
            body = json.load(response)

        self.assertEqual(response.status, 200)
        self.assertEqual(body["assets"][0]["sourceAssetId"], "episode-1")
        self.assertEqual(
            _Handler.repository.last_video_query,  # type: ignore[attr-defined]
            ("reelshort-app", "First Love", "book-1", 10, 20),
        )


def _hongguo_row(series_id: str, hot_score: int) -> dict[str, object]:
    return {
        "series_id": series_id,
        "series_title": series_id,
        "episode_count": 2,
        "playable_episode_count": 2,
        "first_episode": 1,
        "last_episode": 2,
        "hot_score": hot_score,
        "update_time": "2026-08-02T00:00:00Z",
    }


class _Cursor:
    def __init__(self, rows: list[dict[str, object]]) -> None:
        self.rows = rows
        self.queries: list[str] = []

    def execute(self, query: str, params: object = None) -> None:
        del params
        self.queries.append(query)

    def fetchall(self) -> list[dict[str, object]]:
        return self.rows


class _FakeConnection:
    def __init__(self, conn_id: int, rows_provider=None) -> None:
        self.conn_id = conn_id
        self.open = True
        self.ping_ok = True
        self.closed_count = 0
        self.ping_count = 0
        self.rows_provider = rows_provider

    def ping(self, reconnect: bool = False) -> None:
        del reconnect
        self.ping_count += 1
        if not self.ping_ok or not self.open:
            raise pymysql.OperationalError("connection lost")

    def close(self) -> None:
        self.open = False
        self.closed_count += 1

    def cursor(self):
        return _FakeContextCursor(self.rows_provider)


class _FakeContextCursor:
    def __init__(self, rows_provider=None) -> None:
        self.rows_provider = rows_provider
        self._last_rows: list[dict[str, object]] = []

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        del exc_type, exc, tb

    def execute(self, query: str, params: object = None) -> None:
        if self.rows_provider is not None:
            self._last_rows = self.rows_provider(query, params)
        else:
            self._last_rows = [{"ok": 1}]

    def fetchone(self):
        return self._last_rows[0] if self._last_rows else None

    def fetchall(self):
        return list(self._last_rows)


class CatalogHardeningTest(unittest.TestCase):
    def _settings(self, **overrides: object) -> Settings:
        base: dict[str, object] = {
            "db_host": "unused",
            "db_port": 3306,
            "db_name": "unused",
            "db_user": "unused",
            "db_password": "unused",
            "origin_token": "test-origin-token-that-is-at-least-32-chars",
        }
        base.update(overrides)
        return Settings(**base)  # type: ignore[arg-type]

    def test_mysql_pool_reuses_bounds_evicts_stale_and_fails_on_exhaustion(self) -> None:
        now = [100.0]
        created: list[_FakeConnection] = []
        active = 0
        peak_active = 0
        lock = threading.Lock()

        def factory() -> _FakeConnection:
            with lock:
                conn = _FakeConnection(len(created) + 1)
                created.append(conn)
                return conn

        pool = MySQLConnectionPool(
            factory,
            max_size=2,
            acquire_timeout=2.0,
            max_idle_seconds=30.0,
            max_lifetime_seconds=120.0,
            clock=lambda: now[0],
        )
        try:
            # Sequential checkouts reuse a single connection.
            for _ in range(5):
                with pool.connection() as conn:
                    self.assertIs(conn, created[0])
            self.assertEqual(len(created), 1)

            # Dead idle connection is discarded and transparently replaced.
            created[0].ping_ok = False
            with pool.connection() as conn:
                self.assertIs(conn, created[1])
            self.assertEqual(created[0].closed_count, 1)

            # Query error discards the connection without leaking the pool slot.
            with self.assertRaises(pymysql.OperationalError):
                with pool.connection():
                    raise pymysql.OperationalError("boom")
            self.assertEqual(created[1].closed_count, 1)

            # Idle TTL evicts aged connections.
            with pool.connection() as conn:
                self.assertIs(conn, created[2])
            now[0] += 35.0
            with pool.connection() as conn:
                self.assertIs(conn, created[3])
            self.assertEqual(created[2].closed_count, 1)

            # Concurrent usage never exceeds max_size=2.
            before_concurrent = len(created)

            def worker() -> None:
                nonlocal active, peak_active
                with pool.connection():
                    with lock:
                        active += 1
                        peak_active = max(peak_active, active)
                    threading.Event().wait(0.02)
                    with lock:
                        active -= 1

            with ThreadPoolExecutor(max_workers=6) as executor:
                futures = [executor.submit(worker) for _ in range(6)]
                for future in futures:
                    future.result()

            self.assertLessEqual(peak_active, 2)
            self.assertLessEqual(len(created) - before_concurrent, 1)
        finally:
            pool.close()

        # Exhaustion raises pymysql.OperationalError after timeout.
        tight_pool = MySQLConnectionPool(factory, max_size=2, acquire_timeout=0.05)
        try:
            with tight_pool.connection(), tight_pool.connection():
                with self.assertRaisesRegex(
                    pymysql.OperationalError, "connection_pool_exhausted"
                ):
                    with tight_pool.connection():
                        pass
        finally:
            tight_pool.close()

    def test_ranking_and_snapshot_short_cache_deduplicates_and_expires(self) -> None:
        now = [1000.0]
        snapshot_queries = 0
        ranking_queries = 0
        fail_next = [False]
        query_gate = threading.Event()
        query_started = threading.Event()
        hot_score = [100]
        counter_lock = threading.Lock()

        def rows_provider(query: str, params: object) -> list[dict[str, object]]:
            nonlocal snapshot_queries, ranking_queries
            del params
            if fail_next[0]:
                raise pymysql.OperationalError("transient db error")
            if "MAX(update_time)" in query:
                with counter_lock:
                    snapshot_queries += 1
                return [{"observed_at": datetime(2026, 8, 2, 12, 0)}]
            if "FROM hongguo_video_detail_episode_list" in query:
                query_started.set()
                query_gate.wait(timeout=2)
                with counter_lock:
                    ranking_queries += 1
                return [_hongguo_row("series-1", hot_score[0])]
            return [{"ok": 1}]

        repo = CatalogRepository(
            self._settings(db_pool_size=4, ranking_cache_ttl_seconds=45.0),
            connect_factory=lambda: _FakeConnection(1, rows_provider),
            clock=lambda: now[0],
        )
        try:
            # Transient errors must not be cached.
            fail_next[0] = True
            with self.assertRaises(pymysql.OperationalError):
                repo.snapshots("hongguo", "current_hot")
            fail_next[0] = False

            # Populate snapshot cache; repeated calls hit cache.
            snaps_1 = repo.snapshots("hongguo", "current_hot")
            snaps_2 = repo.snapshots("hongguo", "current_hot")
            self.assertEqual(snaps_1, snaps_2)
            self.assertEqual(snapshot_queries, 1)

            # Unknown snapshot returns None without querying rankings.
            self.assertIsNone(repo.ranking_group("hongguo", "current_hot", "missing-key"))
            self.assertEqual(ranking_queries, 0)

            # Concurrent cache misses coalesce via single-flight to 1 MySQL query.
            with ThreadPoolExecutor(max_workers=6) as executor:
                futures = [
                    executor.submit(repo.ranking_group, "hongguo", "current_hot", "latest")
                    for _ in range(6)
                ]
                self.assertTrue(query_started.wait(timeout=2))
                query_gate.set()
                groups = [future.result() for future in futures]

            self.assertEqual(ranking_queries, 1)
            self.assertEqual(len(groups), 6)
            for group in groups:
                self.assertIsNotNone(group)
                self.assertEqual(group["entries"][0]["ranking"]["metrics"]["hotScore"], 100)  # type: ignore[index]

            # Resolving by explicit snapshot key shares the exact same cache entry as "latest".
            explicit_key = str(snaps_1[0]["key"])
            explicit_group = repo.ranking_group("hongguo", "current_hot", explicit_key)
            self.assertIsNotNone(explicit_group)
            self.assertEqual(ranking_queries, 1)

            # Advancing past 45s TTL reloads fresh rankings.
            now[0] += 46.0
            hot_score[0] = 250
            refreshed = repo.ranking_group("hongguo", "current_hot", "latest")
            self.assertEqual(snapshot_queries, 2)
            self.assertEqual(ranking_queries, 2)
            self.assertEqual(refreshed["entries"][0]["ranking"]["metrics"]["hotScore"], 250)  # type: ignore[index]
        finally:
            repo.close()

    def test_bounded_http_server_sheds_load_when_saturated(self) -> None:
        gate = threading.Event()
        entered = threading.Event()

        class _SlowHandler(CatalogHandler):
            def do_GET(self) -> None:
                if self.path == "/slow":
                    entered.set()
                    gate.wait(timeout=3)
                    self._json(HTTPStatus.OK, {"status": "slow-ok"})
                    return
                super().do_GET()

            def log_message(self, format: str, *args: object) -> None:
                pass

        _SlowHandler.settings = self._settings()
        _SlowHandler.repository = _Repository()  # type: ignore[assignment]
        server = BoundedThreadingHTTPServer(
            ("127.0.0.1", 0),
            _SlowHandler,
            max_workers=1,
            max_pending_requests=0,
        )
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            def fetch(path: str) -> tuple[int, dict[str, object]]:
                try:
                    with urlopen(
                        Request(f"http://127.0.0.1:{server.server_port}{path}"),
                        timeout=3,
                    ) as resp:
                        return resp.status, json.load(resp)
                except HTTPError as err:
                    with err:
                        return err.code, json.loads(err.read().decode())

            with ThreadPoolExecutor(max_workers=2) as executor:
                slow_future = executor.submit(fetch, "/slow")
                self.assertTrue(entered.wait(timeout=2))
                overflow_status, overflow_body = fetch("/health")
                gate.set()
                slow_status, slow_body = slow_future.result()

            self.assertEqual(overflow_status, 503)
            self.assertEqual(overflow_body, {"error": "catalog_overloaded"})
            self.assertEqual(slow_status, 200)
            self.assertEqual(slow_body, {"status": "slow-ok"})

            # Server recovers immediately once worker is free.
            ok_status, ok_body = fetch("/health")
            self.assertEqual(ok_status, 200)
            self.assertEqual(ok_body, {"status": "ok"})
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
