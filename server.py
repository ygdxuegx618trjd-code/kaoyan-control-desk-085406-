#!/usr/bin/env python3
"""
085406 控制工程考研工作台 · 轻量同步后端（零第三方依赖）
同时托管静态网页 + 提供 /api/sync 数据与图片双向同步接口（SQLite 持久化）。
"""

import argparse
import hmac
import json
import mimetypes
import os
import sqlite3
import threading
import time
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "kaoyan_sync.sqlite3"
LOCAL_ONLY_META = {"syncCfg", "syncState", "timer", "seededSchools"}

DB_LOCK = threading.Lock()


def get_conn() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS docs (
            col TEXT NOT NULL,
            id TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            deleted INTEGER NOT NULL DEFAULT 0,
            payload TEXT NOT NULL,
            PRIMARY KEY (col, id)
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS photos (
            id TEXT PRIMARY KEY,
            data_url TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        )
        """
    )
    conn.commit()
    return conn


CONN = get_conn()
SYNC_TOKEN = ""


class SyncHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE_DIR), **kwargs)

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Sync-Token")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(HTTPStatus.NO_CONTENT)
        self.end_headers()

    def _send_json(self, code: int, data: dict):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 25 * 1024 * 1024:
            raise ValueError("Invalid payload size")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _check_auth(self) -> bool:
        if not SYNC_TOKEN:
            return True
        token = self.headers.get("X-Sync-Token", "")
        return hmac.compare_digest(token, SYNC_TOKEN)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/"):
            if not self._check_auth():
                self._send_json(401, {"ok": False, "error": "同步口令不正确"})
                return
            if parsed.path == "/api/ping":
                with DB_LOCK:
                    doc_cnt = CONN.execute("SELECT COUNT(*) FROM docs WHERE deleted=0").fetchone()[0]
                    photo_cnt = CONN.execute("SELECT COUNT(*) FROM photos").fetchone()[0]
                self._send_json(200, {"ok": True, "docs": doc_cnt, "photos": photo_cnt, "time": int(time.time() * 1000)})
                return
            if parsed.path == "/api/photo":
                qs = parse_qs(parsed.query)
                pid = (qs.get("id") or [""])[0]
                if not pid:
                    self._send_json(400, {"ok": False, "error": "Missing photo id"})
                    return
                with DB_LOCK:
                    row = CONN.execute("SELECT data_url FROM photos WHERE id=?", (pid,)).fetchone()
                if not row:
                    self._send_json(404, {"ok": False, "error": "Photo not found"})
                    return
                self._send_json(200, {"ok": True, "id": pid, "dataUrl": row[0]})
                return
            self._send_json(404, {"ok": False, "error": "Not found"})
            return

        # 禁止访问后端数据文件与源码脚本
        rel = parsed.path.lstrip("/")
        if rel.startswith("data/") or rel.endswith(".py") or rel.endswith(".sqlite3"):
            self.send_error(HTTPStatus.FORBIDDEN, "Forbidden")
            return
        super().do_GET()

    def do_POST(self):
        parsed = urlparse(self.path)
        if not parsed.path.startswith("/api/"):
            self._send_json(404, {"ok": False, "error": "Not found"})
            return
        if not self._check_auth():
            self._send_json(401, {"ok": False, "error": "同步口令不正确"})
            return

        try:
            body = self._read_json()
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": f"请求格式错误: {exc}"})
            return

        if parsed.path == "/api/sync":
            client_docs = body.get("docs") or {}
            client_photos = set(body.get("knownPhotos") or [])

            with DB_LOCK:
                # 1) 合并客户端上传的文档（按 updatedAt 取最新）
                for col, items in client_docs.items():
                    if not isinstance(items, list):
                        continue
                    for obj in items:
                        if not isinstance(obj, dict) or not obj.get("id"):
                            continue
                        oid = str(obj["id"])
                        if col == "meta" and oid in LOCAL_ONLY_META:
                            continue
                        c_ts = int(obj.get("updatedAt") or 0)
                        c_del = 1 if obj.get("deleted") else 0
                        row = CONN.execute(
                            "SELECT updated_at FROM docs WHERE col=? AND id=?", (col, oid)
                        ).fetchone()
                        if row is None or c_ts > int(row[0]):
                            CONN.execute(
                                """
                                INSERT OR REPLACE INTO docs(col, id, updated_at, deleted, payload)
                                VALUES (?, ?, ?, ?, ?)
                                """,
                                (col, oid, c_ts, c_del, json.dumps(obj, ensure_ascii=False)),
                            )

                # 2) 读取服务端全部合并后的文档返回给客户端
                merged_docs = {}
                needed_photo_ids = set()
                for col, payload in CONN.execute("SELECT col, payload FROM docs"):
                    obj = json.loads(payload)
                    merged_docs.setdefault(col, []).append(obj)
                    if not obj.get("deleted") and obj.get("photoId"):
                        needed_photo_ids.add(obj["photoId"])

                # 3) 计算图片双向差异
                server_photos = {
                    r[0] for r in CONN.execute("SELECT id FROM photos").fetchall()
                }
                need_from_client = sorted(
                    pid for pid in client_photos if pid in needed_photo_ids and pid not in server_photos
                )
                missing_on_client = sorted(
                    pid for pid in server_photos if pid in needed_photo_ids and pid not in client_photos
                )
                CONN.commit()

            self._send_json(
                200,
                {
                    "ok": True,
                    "docs": merged_docs,
                    "needPhotos": need_from_client,
                    "missingPhotos": missing_on_client,
                    "serverTime": int(time.time() * 1000),
                },
            )
            return

        if parsed.path == "/api/photo/upload":
            pid = str(body.get("id") or "")
            data_url = str(body.get("dataUrl") or "")
            if not pid or not data_url.startswith("data:image/"):
                self._send_json(400, {"ok": False, "error": "Invalid photo data"})
                return
            with DB_LOCK:
                CONN.execute(
                    "INSERT OR REPLACE INTO photos(id, data_url, updated_at) VALUES (?, ?, ?)",
                    (pid, data_url, int(time.time() * 1000)),
                )
                CONN.commit()
            self._send_json(200, {"ok": True, "id": pid})
            return

        self._send_json(404, {"ok": False, "error": "Not found"})


def main():
    global SYNC_TOKEN
    parser = argparse.ArgumentParser(description="085406 控制工程考研工作台同步服务器")
    parser.add_argument("--host", default="0.0.0.0", help="监听地址 (默认 0.0.0.0)")
    parser.add_argument("--port", type=int, default=8080, help="监听端口 (默认 8080)")
    parser.add_argument("--token", default=os.environ.get("KAOYAN_TOKEN", ""), help="同步口令")
    args = parser.parse_args()

    SYNC_TOKEN = args.token.strip()
    mimetypes.add_type("application/javascript", ".js")
    mimetypes.add_type("image/svg+xml", ".svg")

    server = ThreadingHTTPServer((args.host, args.port), SyncHandler)
    print(f"考研工作台已启动: http://{args.host}:{args.port}/")
    print(f"数据库路径: {DB_PATH}")
    print("同步口令状态:", "已启用保护" if SYNC_TOKEN else "未设置（建议通过 --token 设置口令）")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n正在关闭服务...")
        server.shutdown()


if __name__ == "__main__":
    main()
