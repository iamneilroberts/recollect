"""Client side of the /agent routes (contract steps 1-4)."""
import httpx

from recollectd.config import Config
from recollectd.stage0 import CONTENT_TYPE, Prepared


class UploadError(Exception):
    pass


class Uploader:
    def __init__(self, cfg: Config, client: httpx.Client | None = None):
        self.cfg = cfg
        self.last_existed = False
        self.http = client or httpx.Client(timeout=httpx.Timeout(30.0, read=300.0))
        self.headers = {
            "CF-Access-Client-Id": cfg.client_id,
            "CF-Access-Client-Secret": cfg.client_secret,
            "Authorization": f"Bearer {cfg.agent_key}",
        }

    def _req(self, method: str, path: str, **kw) -> httpx.Response:
        r = self.http.request(method, self.cfg.url + path, headers={**self.headers, **kw.pop("headers", {})}, **kw)
        if r.status_code >= 400:
            raise UploadError(f"{method} {path} -> {r.status_code} {r.text[:200]}")
        return r

    def get_json(self, path: str) -> dict:
        return self._req("GET", path).json()

    def get_bytes(self, path: str) -> bytes:
        return self._req("GET", path).content

    def download(self, path: str, dest) -> None:
        """Streams a GET body to a file (uploaded scans can be large)."""
        with self.http.stream("GET", self.cfg.url + path, headers=self.headers) as r:
            if r.status_code >= 400:
                raise UploadError(f"GET {path} -> {r.status_code}")
            with open(dest, "wb") as f:
                for chunk in r.iter_bytes():
                    f.write(chunk)

    def upload(self, p: Prepared, source_name: str, source_mtime: float | None = None,
               upload_id: str | None = None, batch_id: str | None = None, back: bool = False,
               front: str | None = None) -> str:
        """Returns the photo id once the Worker reports it ready with our sha256. With upload_id (a remote
        upload), the photo goes to that upload's batch; with batch_id (a folder import), to that batch.
        back: the scanner was told this scan is the back of the one before it, the file front (#4).
        Raises UploadError / httpx.HTTPError on any failure."""
        body = {
            "sha256": p.sha256, "ext": p.ext, "bytes": p.bytes, "width": p.width,
            "height": p.height, "dpi": p.dpi, "source_name": source_name,
            "print_w_in": p.print_w_in, "print_h_in": p.print_h_in,
            "enhance": p.enhance,
            "rotation": p.rotation,
            "media": p.media,
            "back_score": p.back_score,
            "dhash": p.dhash, "sharpness": p.sharpness, "colours": p.colours,
            **(p.facts or {}),
        }
        if source_mtime is not None:
            body["scanned_at"] = int(source_mtime * 1000)
        if upload_id is not None:
            body["upload_id"] = upload_id
        if batch_id is not None:
            body["batch_id"] = batch_id
        r = self._req("POST", "/agent/photos", json=body).json()
        pid = r["id"]
        self.last_existed = r.get("status") == "ready"  # the vault already had this file (same sha256)
        if self.last_existed:
            return pid
        for kind, path, ctype in (("original", p.original, CONTENT_TYPE[p.ext]),
                                  ("web", p.web, "image/webp"),
                                  ("thumb", p.thumb, "image/webp")):
            self._req("PUT", f"/agent/photos/{pid}/{kind}", content=path.read_bytes(),
                      headers={"Content-Type": ctype})
        c = self._req("POST", f"/agent/photos/{pid}/complete", **({"json": {"back": True, **({"front": front} if front else {})}} if back else {})).json()
        if c.get("status") != "ready" or c.get("sha256") != p.sha256:
            raise UploadError(f"complete returned {c!r}, expected ready with sha256 {p.sha256}")
        return pid
