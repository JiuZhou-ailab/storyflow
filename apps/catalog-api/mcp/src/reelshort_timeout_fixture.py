"""Local Catalog origin with a seeded ReelShort page and an upstream timeout."""

from http.server import ThreadingHTTPServer
from os import environ
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

from catalog_api import CatalogHandler, CatalogRepository, Settings
from reelshort_search import ReelShortSearchClient


def unavailable(url, *, timeout):
    query = parse_qs(urlsplit(url).query)["q"][0]
    if query == "Drama":
        raise TimeoutError("simulated upstream timeout")
    raise HTTPError(url, 503, "simulated upstream outage", hdrs=None, fp=None)


class Handler(CatalogHandler):
    settings = Settings(
        db_host="unused",
        db_port=3306,
        db_name="unused",
        db_user="unused",
        db_password="unused",
        origin_token=environ["ORIGIN_TOKEN"],
    )
    repository = CatalogRepository(
        settings, ReelShortSearchClient("http://short2api.test", open_url=unavailable)
    )


connection = MagicMock()
cursor = connection.__enter__.return_value.cursor.return_value.__enter__.return_value
cursor.fetchall.return_value = [
    {
        "total": 3,
        "source_series_id": "series-1",
        "series_title": "Drama",
        "source_asset_id": "episode-2",
        "episode_number": 2,
        "playback_url": "https://example.com/episode-2.m3u8",
        "delivery": "hls",
        "mime_type": "application/vnd.apple.mpegurl",
    }
]

with patch.object(Handler.repository, "_connect", return_value=connection):
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        print(server.server_port, flush=True)
        server.serve_forever()
