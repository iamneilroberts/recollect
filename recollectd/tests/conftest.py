import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from recollectd.config import Config


class Fake:
    def __init__(self):
        self.requests = []  # (method, path, headers, body)
        self.existing_ready = False
        self.complete_status = 200
        self.complete_sha = None  # override
        self.sha = None
        self.jobs = []  # queued jobs handed out by /agent/jobs/next
        self.photo_meta = {}  # photo id -> /agent/photos/:id body
        self.web = b""        # bytes of /agent/photos/:id/web
        self.webs = {}        # photo id -> its own web bytes (else self.web)
        self.scene_photos = {"photos": []}  # body of /agent/scenes/photos
        self.labels = {"people": [], "confirmed": [], "rejected": [], "open": []}
        self.unknown = {"faces": []}  # body of /agent/faces/unknown
        self.enrich_context = None  # body of /agent/enrich/context
        self.note_context = None  # body of /agent/notes/:id/context
        self.uploads = {}  # upload id -> (meta dict, file bytes) for /agent/uploads/:id[/file]
        self.originals = {}  # photo id -> bytes of /agent/backup/original/:id
        self.restore_put_status = 200  # 409: the restoration was dropped
        self.media = "print"  # the active batch's media, for /agent/batches/active
        self.batches = [{"id": "B1", "title": "Shoebox", "media": "digital"}]  # /agent/batches
        self.photo_status = "uploading"  # what POST /agent/photos answers (ready = already in the vault)


@pytest.fixture
def fake():
    st = Fake()

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a): pass

        def _do(self):
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n)
            st.requests.append((self.command, self.path, dict(self.headers), body))
            out, code = {}, 200
            u = re.fullmatch(r"/agent/uploads/([^/]+)(/file)?", self.path)
            if self.command == "GET" and u and u[2] and u[1] in st.uploads:
                data = st.uploads[u[1]][1]
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            o = re.fullmatch(r"/agent/backup/original/([^/]+)", self.path)
            if self.command == "GET" and o and o[1] in st.originals:
                data = st.originals[o[1]]
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            m = re.fullmatch(r"/agent/photos/([^/]+)(/web)?", self.path)
            if self.command == "GET" and m and m[2]:
                self.send_response(200)
                data = st.webs.get(m[1], st.web)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            if self.command == "GET" and u and not u[2] and u[1] in st.uploads:
                out = st.uploads[u[1]][0]
            elif self.command == "GET" and m:
                out = st.photo_meta[m[1]]
            elif self.command == "GET" and self.path.startswith("/agent/enrich/context?"):
                out = st.enrich_context
            elif self.command == "GET" and re.fullmatch(r"/agent/notes/[^/]+/context", self.path):
                out = st.note_context
            elif self.command == "GET" and self.path.split("?")[0] == "/agent/faces/labels":
                out = st.labels
            elif self.command == "GET" and self.path == "/agent/scenes/photos":
                out = st.scene_photos
            elif self.command == "GET" and self.path == "/agent/faces/unknown":
                out = st.unknown
            elif self.command == "GET" and self.path.startswith("/agent/batches/active?"):
                out = {"batch_id": "unsorted", "media": st.media}
            elif self.command == "GET" and self.path == "/agent/batches":
                out = {"batches": st.batches}
            elif self.path == "/agent/photos":
                st.sha = json.loads(body)["sha256"]
                out = {"id": "01TEST", "status": "ready" if st.existing_ready else st.photo_status}
            elif re.fullmatch(r"/agent/photos/01TEST/(original|web|thumb)", self.path):
                out = {}
            elif self.command == "PUT" and re.fullmatch(r"/agent/(restorations/[^/]+/(full|web|thumb)|photos/[^/]+/(view|web|thumb)|edits/[^/]+/[^/]+/(full|web|thumb))", self.path):
                out, code = {"ok": True}, st.restore_put_status if "/restorations/" in self.path else 200
            elif self.path == "/agent/photos/01TEST/complete":
                code = st.complete_status
                out = {"id": "01TEST", "status": "ready", "sha256": st.complete_sha or st.sha}
            elif self.path == "/agent/jobs/next":
                kinds = json.loads(body).get("kinds") or []
                i = next((i for i, j in enumerate(st.jobs) if j.get("kind", "parse_priors") in kinds), None)
                out = {"job": st.jobs.pop(i) if i is not None else None}
            elif re.fullmatch(r"/agent/jobs/[^/]+/(heartbeat|result|fail)", self.path):
                out = {"ok": True}
            else:
                code = 404
            data = json.dumps(out).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_POST = do_PUT = do_GET = _do

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    st.url = f"http://127.0.0.1:{srv.server_port}"
    yield st
    srv.shutdown()


@pytest.fixture
def cfg(tmp_path, fake):
    return Config(url=fake.url, client_id="cid.access", client_secret="csecret", agent_key="akey",
                  inbox=tmp_path / "inbox", work=tmp_path / "work")


REAL_SCAN = Path.home() / "recollect-jev-20" / "scan-20261218-141010.png"


@pytest.fixture
def fake_claude(tmp_path, monkeypatch):
    """A fake claude binary. Write its stdout with set(text); it records its argv and stdin."""
    script = tmp_path / "claude"
    script.write_text(f"""#!/bin/bash
echo "$@" >> {tmp_path}/argv.log
ls >> {tmp_path}/cwd.log
cat >> {tmp_path}/stdin.log
echo "---" >> {tmp_path}/stdin.log
sleep "$(cat {tmp_path}/sleep 2>/dev/null || echo 0)"
n=$(wc -l < {tmp_path}/calls 2>/dev/null || echo 0); echo x >> {tmp_path}/calls
f={tmp_path}/out.$((n+1)); [ -f "$f" ] || f={tmp_path}/out.1
cat "$f"
""")
    script.chmod(0o755)
    monkeypatch.setenv("RECOLLECT_CLAUDE_BIN", str(script))

    class C:
        dir = tmp_path
        def set(self, *outputs, sleep=0):
            for i, o in enumerate(outputs, 1):
                (tmp_path / f"out.{i}").write_text(o)
            (tmp_path / "sleep").write_text(str(sleep))
        def stdin(self):
            return (tmp_path / "stdin.log").read_text()
        def cwd_files(self):
            return (tmp_path / "cwd.log").read_text().split()
        def argv(self):
            return (tmp_path / "argv.log").read_text()
        def calls(self):
            p = tmp_path / "calls"
            return len(p.read_text().splitlines()) if p.exists() else 0
    return C()
