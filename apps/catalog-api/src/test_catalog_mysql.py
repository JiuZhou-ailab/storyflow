"""Run the full asset queries against a disposable local MySQL 8 instance."""

import json
import os
import unittest
from uuid import uuid4

import pymysql

from catalog_sources import query_video_assets


@unittest.skipUnless(os.getenv("CATALOG_TEST_MYSQL_PORT"), "requires local MySQL fixture")
class MySQLAssetTest(unittest.TestCase):
    def setUp(self):
        db = pymysql.connect(
            host="127.0.0.1",
            port=int(os.environ["CATALOG_TEST_MYSQL_PORT"]),
            user="root",
            autocommit=True,
            charset="utf8mb4",
            cursorclass=pymysql.cursors.DictCursor,
            read_timeout=15,
        )
        self.addCleanup(db.close)
        self.cursor = db.cursor()
        # Temporary tables can produce a different plan for correlated JSON_TABLE.
        schema = f"catalog_test_{uuid4().hex}"
        self.cursor.execute(f"CREATE DATABASE {schema}")
        self.addCleanup(self.cursor.execute, f"DROP DATABASE {schema}")
        db.select_db(schema)

    def test_reelshort_app_counts_each_playable_episode_once(self):
        self.cursor.execute("""CREATE TABLE reelshort_app_book_detail (
            book_id VARCHAR(32) PRIMARY KEY, book_title VARCHAR(64)
        )""")
        self.cursor.execute("""CREATE TABLE reelshort_app_episode_detail (
            book_id VARCHAR(32), chapter_id VARCHAR(32), serial_number INT,
            chapter_name VARCHAR(64), updated_at DATETIME, decoded_play_info JSON
        )""")
        self.cursor.execute("INSERT INTO reelshort_app_book_detail VALUES ('book', 'Title')")
        for index, urls in enumerate([
            ["https://one", "https://another"], ["http://bad"], [],
            ["HTTPS://bad"], [None], ["http://bad", "  https://six"],
        ], 1):
            self.cursor.execute(
                "INSERT INTO reelshort_app_episode_detail VALUES ('book', %s, %s, '', NULL, %s)",
                (str(index), index, json.dumps([{"PlayURL": url} for url in urls])),
            )
        for offset, ids in enumerate((["1"], ["6"], [])):
            page = query_video_assets(self.cursor, "reelshort-app", "", "", 1, offset)
            self.assertEqual(page["total"], 2)
            self.assertEqual([a["sourceAssetId"] for a in page["assets"]], ids)

        filtered = query_video_assets(self.cursor, "reelshort-app", "Title", "book", 10, 0)
        self.assertEqual(filtered["total"], 2)
        self.assertEqual([a["media"]["playbackUrl"] for a in filtered["assets"]], ["https://one", "https://six"])

    def test_hongguo_title_with_mixed_collations(self):
        for collation in ("utf8mb4_general_ci", "utf8mb4_unicode_ci", "utf8mb4_0900_ai_ci"):
            with self.subTest(collation=collation):
                self.cursor.execute("DROP TEMPORARY TABLE IF EXISTS hongguo_video_download_record")
                self.cursor.execute(f"""CREATE TEMPORARY TABLE hongguo_video_download_record (
                    series_id VARCHAR(32), series_title VARCHAR(64), vid VARCHAR(32),
                    vid_index INT, episode_title VARCHAR(64), oss_url TEXT,
                    main_url TEXT, update_time DATETIME
                ) CHARACTER SET utf8mb4 COLLATE {collation}""")
                self.cursor.execute("""INSERT INTO hongguo_video_download_record VALUES
                    ('1', '剧名', 'a', 1, '', 'https://one', NULL, NULL),
                    ('2', '', 'b', 1, '', 'https://two', NULL, NULL)
                """)
                page = query_video_assets(self.cursor, "hongguo", "", "", 10, 0)
                self.assertEqual(page["total"], 2)
                self.assertCountEqual([a["series"]["title"] for a in page["assets"]], ["剧名", "2"])
