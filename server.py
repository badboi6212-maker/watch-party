#!/usr/bin/env python3
"""
Watch Party - a self-contained synchronized video watching app.

Pure Python standard library. No external dependencies.

Run:
    python server.py
Then open http://localhost:8000 (or the LAN address it prints).
"""

import json
import mimetypes
import os
import queue
import random
import re
import secrets
import socket
import string
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PUBLIC_DIR = os.path.join(BASE_DIR, "public")
UPLOAD_DIR = os.path.join(BASE_DIR, "uploads")
os.makedirs(UPLOAD_DIR, exist_ok=True)

PORT = int(os.environ.get("PORT", "8000"))

# --------------------------------------------------------------------------- #
#  In-memory state
# --------------------------------------------------------------------------- #
rooms = {}
rooms_lock = threading.RLock()


def gen_code():
    return "".join(random.choice(string.ascii_uppercase + string.digits) for _ in range(6))


def compute_time(room):
    t = room["time"]
    if room["playing"]:
        t += time.time() - room["updated_at"]
    return max(0.0, t)


def users_list(room):
    return [
        {"id": uid, "name": u["name"], "isHost": uid == room["host"]}
        for uid, u in room["users"].items()
    ]


def emit(room, event, data):
    """Record an event in the room log (for polling clients) and push it to
    the live SSE subscribers. Callers must hold rooms_lock."""
    room["seq"] += 1
    room["log"].append([room["seq"], event, data, time.time()])
    if len(room["log"]) > 500:
        del room["log"][: len(room["log"]) - 500]
    for q in list(room["subs"].values()):
        q.put((event, data))


def broadcast_users(room):
    emit(room, "users", users_list(room))


def build_state(room, uid):
    return {
        "roomId": room["id"],
        "uid": uid,
        "isHost": room["host"] == uid,
        "hostOnly": room["host_only"],
        "video": room["video"],
        "users": users_list(room),
        "chat": room["chat"][-200:],
        "sync": {"time": compute_time(room), "playing": room["playing"]},
    }


def remove_user_locked(room, uid):
    """Remove a user. Caller must hold rooms_lock."""
    if uid not in room["users"]:
        return
    name = room["users"][uid]["name"]
    room["users"].pop(uid, None)
    room["subs"].pop(uid, None)
    if not room["users"]:
        rooms.pop(room["id"], None)
        return
    if room["host"] == uid:
        room["host"] = next(iter(room["users"]))
        emit(
            room,
            "new-host",
            {"hostId": room["host"], "name": room["users"][room["host"]]["name"]},
        )
    emit(room, "system", {"text": f"{name} left"})
    broadcast_users(room)


def on_sse_closed(room_id, uid, q):
    """An SSE connection ended. Remove the subscriber; if the user has not
    been active recently (no polling / actions) they left the room."""
    with rooms_lock:
        room = rooms.get(room_id)
        if not room:
            return
        if room["subs"].get(uid) is not q:
            return  # superseded by a newer connection
        room["subs"].pop(uid, None)
        u = room["users"].get(uid)
        if u and time.time() - u.get("seen", 0) > 6:
            remove_user_locked(room, uid)


def presence_sweeper():
    """Drop polling users that stopped polling (closed tab, lost network)."""
    while True:
        time.sleep(3)
        now = time.time()
        with rooms_lock:
            for room in list(rooms.values()):
                for uid, u in list(room["users"].items()):
                    if uid in room["subs"]:
                        continue
                    if now - u.get("seen", now) > 12:
                        remove_user_locked(room, uid)


def remove_user(room_id, uid):
    with rooms_lock:
        room = rooms.get(room_id)
        if not room:
            return
        room["subs"].pop(uid, None)
        remove_user_locked(room, uid)


# --------------------------------------------------------------------------- #
#  Helpers
# --------------------------------------------------------------------------- #
def get_lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"
    finally:
        s.close()


def parse_json_body(handler):
    try:
        length = int(handler.headers.get("Content-Length", "0"))
    except (ValueError, TypeError):
        length = 0
    if length <= 0 or length > 10 * 1024 * 1024:
        return {}
    raw = handler.rfile.read(length)
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        return {}


# --------------------------------------------------------------------------- #
#  HTTP handler
# --------------------------------------------------------------------------- #
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "WatchParty/1.0"

    def log_message(self, fmt, *args):
        pass  # keep the console clean (SSE is noisy)

    # ----------------------------- responses ------------------------------ #
    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def serve_file(self, path, head=False):
        if not os.path.isfile(path):
            self.send_error(404)
            return
        size = os.path.getsize(path)
        ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
        if path.lower().endswith(".mkv"):
            ctype = "video/x-matroska"

        start, end = 0, size - 1
        status = 200
        rng = self.headers.get("Range")
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)", rng)
            if m:
                s, e = m.groups()
                if s == "" and e:
                    length = int(e)
                    start = max(0, size - length)
                    end = size - 1
                else:
                    start = int(s) if s else 0
                    end = int(e) if e else size - 1
                end = min(end, size - 1)
                if start > end or start >= size:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                status = 206

        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if head:
            return

        with open(path, "rb") as f:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(65536, remaining))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    return
                remaining -= len(chunk)

    # ------------------------------ routing ------------------------------- #
    def do_HEAD(self):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        if path.startswith("/uploads/"):
            return self.serve_file(
                os.path.join(UPLOAD_DIR, os.path.basename(path)), head=True
            )
        if path == "/":
            path = "/index.html"
        full = os.path.join(PUBLIC_DIR, os.path.basename(path))
        if os.path.isfile(full):
            return self.serve_file(full, head=True)
        self.send_error(404)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)

        if path == "/api/events":
            return self.handle_events()
        if path == "/api/poll":
            return self.handle_poll()
        if path == "/api/info":
            return self.send_json(
                {
                    "lan": get_lan_ip(),
                    "port": PORT,
                    "app": "Watch Party",
                    "author": "sickxon3",
                    "credit": "created by sickxon3",
                }
            )
        if path == "/api/leave":
            qs = urllib.parse.parse_qs(parsed.query)
            uid = (qs.get("uid") or [""])[0]
            room_id = (qs.get("room") or [""])[0].upper()
            if uid and room_id:
                remove_user(room_id, uid)
            return self.send_json({"ok": True})
        if path.startswith("/uploads/"):
            return self.serve_file(
                os.path.join(UPLOAD_DIR, os.path.basename(path))
            )

        if path == "/":
            path = "/index.html"
        full = os.path.join(PUBLIC_DIR, os.path.basename(path))
        if os.path.isfile(full):
            return self.serve_file(full)
        self.send_error(404)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/api/upload":
            return self.handle_upload(qs)

        data = parse_json_body(self)

        if path == "/api/join":
            return self.send_json(self.handle_join(data))
        if path == "/api/leave":
            uid = (qs.get("uid") or [data.get("uid", "")])[0]
            room_id = (qs.get("room") or [data.get("room", "")])[0].upper()
            if uid and room_id:
                remove_user(room_id, uid)
            return self.send_json({"ok": True})
        if path == "/api/control":
            return self.handle_control(data)
        if path == "/api/timeupdate":
            return self.handle_timeupdate(data)
        if path == "/api/source":
            return self.handle_source(data)
        if path == "/api/chat":
            return self.handle_chat(data)
        if path == "/api/reaction":
            return self.handle_reaction(data)
        if path == "/api/host-only":
            return self.handle_host_only(data)

        self.send_json({"ok": False, "error": "not found"}, 404)

    # ---------------------------- polling fallback ------------------------- #
    def handle_poll(self):
        """Serve missed room events. Used when SSE cannot stream (some proxies
        buffer text/event-stream, e.g. quick tunnels)."""
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        room_id = (qs.get("room") or [""])[0].upper()
        uid = (qs.get("uid") or [""])[0]
        since_raw = (qs.get("since") or [""])[0]

        with rooms_lock:
            room = rooms.get(room_id)
            user = room["users"].get(uid) if room else None
            if not room or not user:
                return self.send_json({"ok": False, "reason": "not_in_room"}, 404)
            user["seen"] = time.time()

            try:
                since = int(since_raw)
            except ValueError:
                since = -1

            if since < 0:
                return self.send_json(
                    {
                        "ok": True,
                        "state": build_state(room, uid),
                        "since": room["seq"],
                        "events": [],
                    }
                )

            log = room["log"]
            oldest = log[0][0] if log else room["seq"] + 1
            if since < oldest - 1:
                # Too far behind: resync with a full state snapshot.
                return self.send_json(
                    {
                        "ok": True,
                        "state": build_state(room, uid),
                        "since": room["seq"],
                        "events": [],
                    }
                )

            events = [entry for entry in log if entry[0] > since]
            return self.send_json(
                {
                    "ok": True,
                    "since": room["seq"],
                    "now": time.time(),
                    "events": events,
                }
            )

    # ------------------------------ SSE ----------------------------------- #
    def handle_events(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        room_id = (qs.get("room") or [""])[0].upper()
        uid = (qs.get("uid") or [""])[0]

        with rooms_lock:
            room = rooms.get(room_id)
            if not room or uid not in room["users"]:
                return self.send_json({"error": "not in room"}, 404)
            q = queue.Queue()
            room["subs"][uid] = q
            state = build_state(room, uid)

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-transform")
        # Chunked encoding is required so proxies (Cloudflare, nginx) stream
        # events immediately instead of buffering the whole response.
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        def write_chunk(payload):
            self.wfile.write(f"{len(payload):x}\r\n".encode("ascii"))
            self.wfile.write(payload)
            self.wfile.write(b"\r\n")
            self.wfile.flush()

        def write(event, data):
            payload = (
                f"event: {event}\ndata: "
                f"{json.dumps(data, separators=(',', ':'))}\n\n"
            ).encode("utf-8")
            write_chunk(payload)

        try:
            write("state", state)
            while True:
                try:
                    event, data = q.get(timeout=5)
                except queue.Empty:
                    write_chunk(b": ping\n\n")
                    continue
                write(event, data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
        finally:
            try:
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            self.close_connection = True
            on_sse_closed(room_id, uid, q)

    # ------------------------------ actions -------------------------------- #
    def get_room_user(self, uid):
        """Return (room, user) for a uid, scanning rooms. Caller holds lock."""
        for room in rooms.values():
            if uid in room["users"]:
                user = room["users"][uid]
                user["seen"] = time.time()
                return room, user
        return None, None

    def handle_join(self, data):
        name = str(data.get("name", "")).strip()[:24] or "Guest"
        code = str(data.get("room", "")).strip().upper()[:8]
        old_uid = str(data.get("uid", "") or "")

        with rooms_lock:
            if not code:
                while True:
                    code = gen_code()
                    if code not in rooms:
                        break
            room = rooms.get(code)
            if room is None:
                room = {
                    "id": code,
                    "host": None,
                    "users": {},
                    "subs": {},
                    "video": None,
                    "playing": False,
                    "time": 0.0,
                    "updated_at": time.time(),
                    "host_only": False,
                    "chat": [],
                    "seq": 0,
                    "log": [],
                }
                rooms[code] = room

            if old_uid and old_uid in room["users"]:
                uid = old_uid
                room["users"][uid]["name"] = name
                room["users"][uid]["seen"] = time.time()
            else:
                uid = secrets.token_hex(8)
                while uid in room["users"]:
                    uid = secrets.token_hex(8)
                room["users"][uid] = {"id": uid, "name": name, "seen": time.time()}
                emit(room, "system", {"text": f"{name} joined"})
                if room["host"] is None:
                    room["host"] = uid

            broadcast_users(room)
            return {"ok": True, "uid": uid, "roomId": code}

    def handle_control(self, data):
        uid = data.get("uid")
        action = data.get("action")
        t = data.get("time")
        with rooms_lock:
            room, user = self.get_room_user(uid)
            if not room:
                return self.send_json({"ok": False}, 400)
            if room["host_only"] and uid != room["host"]:
                return self.send_json({"ok": False, "reason": "host_only"}, 403)
            if action not in ("play", "pause", "seek"):
                return self.send_json({"ok": False}, 400)

            if isinstance(t, (int, float)):
                room["time"] = max(0.0, float(t))
            else:
                room["time"] = compute_time(room)
            room["updated_at"] = time.time()

            if action == "play":
                room["playing"] = True
            elif action == "pause":
                room["playing"] = False

            emit(
                room,
                "video-update",
                {
                    "action": action,
                    "time": room["time"],
                    "playing": room["playing"],
                    "by": user["name"],
                    "byUid": uid,
                },
            )
            return self.send_json({"ok": True})

    def handle_timeupdate(self, data):
        uid = data.get("uid")
        with rooms_lock:
            room, _ = self.get_room_user(uid)
            if not room:
                return self.send_json({"ok": False}, 400)
            if uid == room["host"]:
                t = data.get("time")
                playing = data.get("playing")
                if isinstance(t, (int, float)):
                    room["time"] = max(0.0, float(t))
                    room["updated_at"] = time.time()
                if isinstance(playing, bool):
                    room["playing"] = playing
            return self.send_json({"ok": True})

    def handle_source(self, data):
        uid = data.get("uid")
        video = data.get("video")
        with rooms_lock:
            room, _ = self.get_room_user(uid)
            if not room:
                return self.send_json({"ok": False}, 400)
            if room["host_only"] and uid != room["host"]:
                return self.send_json({"ok": False, "reason": "host_only"}, 403)
            if not isinstance(video, dict):
                return self.send_json({"ok": False}, 400)
            vtype = video.get("type")
            src = str(video.get("src", ""))[:2000]
            title = str(video.get("title", ""))[:200]
            if vtype not in ("youtube", "video") or not src:
                return self.send_json({"ok": False}, 400)

            room["video"] = {"type": vtype, "src": src, "title": title}
            room["playing"] = False
            room["time"] = 0.0
            room["updated_at"] = time.time()
            emit(room, "source-changed", room["video"])
            return self.send_json({"ok": True})

    def handle_chat(self, data):
        uid = data.get("uid")
        text = str(data.get("text", "")).strip()[:500]
        if not text:
            return self.send_json({"ok": False}, 400)
        with rooms_lock:
            room, user = self.get_room_user(uid)
            if not room:
                return self.send_json({"ok": False}, 400)
            msg = {
                "id": secrets.token_hex(6),
                "uid": uid,
                "name": user["name"],
                "text": text,
                "time": time.time(),
            }
            room["chat"].append(msg)
            if len(room["chat"]) > 200:
                room["chat"] = room["chat"][-200:]
            emit(room, "chat", msg)
            return self.send_json({"ok": True})

    def handle_reaction(self, data):
        uid = data.get("uid")
        emoji = str(data.get("emoji", ""))[:16]
        with rooms_lock:
            room, user = self.get_room_user(uid)
            if not room:
                return self.send_json({"ok": False}, 400)
            emit(room, "reaction", {"emoji": emoji, "name": user["name"], "uid": uid})
            return self.send_json({"ok": True})

    def handle_host_only(self, data):
        uid = data.get("uid")
        value = bool(data.get("value"))
        with rooms_lock:
            room, _ = self.get_room_user(uid)
            if not room:
                return self.send_json({"ok": False}, 400)
            if uid != room["host"]:
                return self.send_json({"ok": False, "reason": "not_host"}, 403)
            room["host_only"] = value
            emit(room, "host-only", value)
            return self.send_json({"ok": True})

    def handle_upload(self, qs):
        name = (qs.get("name") or ["video"])[0]
        ext = os.path.splitext(name)[1].lower()
        if not re.fullmatch(r"\.[a-z0-9]{1,8}", ext or ""):
            ext = ".mp4"
        fname = secrets.token_hex(10) + ext
        path = os.path.join(UPLOAD_DIR, fname)
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except (ValueError, TypeError):
            length = 0
        if length > 4 * 1024 * 1024 * 1024:
            return self.send_json({"ok": False, "error": "too large"}, 413)

        with open(path, "wb") as f:
            remaining = length
            while remaining > 0:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                f.write(chunk)
                remaining -= len(chunk)
        return self.send_json(
            {"ok": True, "url": "/uploads/" + fname, "name": name}
        )


# --------------------------------------------------------------------------- #
def main():
    lan = get_lan_ip()
    print("=" * 60)
    print("  🍿  Watch Party is running!")
    print(f"  Local:   http://localhost:{PORT}")
    print(f"  Network: http://{lan}:{PORT}")
    print("  Share the Network link with friends on your Wi-Fi.")
    print("  Press Ctrl+C to stop.")
    print("=" * 60)

    threading.Thread(target=presence_sweeper, daemon=True).start()

    httpd = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    httpd.daemon_threads = True
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
        httpd.shutdown()


if __name__ == "__main__":
    main()
