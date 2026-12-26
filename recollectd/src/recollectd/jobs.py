"""Job runner: polls the Worker for jobs (parse_priors, parse_note, enrich, faces, match, group,
ingest_upload, scenes, memories, restore, view_copy, recopy, edit), runs them, posts the result. A second runner takes only the
scanner commands (SCANNER_KINDS, #2), so a long job never holds up "stop scanning"."""
import logging
import threading
import time

import io

import httpx
import numpy as np
from PIL import Image

from recollectd import faces as facelib
from recollectd import groups as grouplib
from recollectd import match as matchlib
from recollectd import scenes as sceneslib
from recollectd.config import Config
from recollectd.enrich import enrich
from recollectd.memories import memories
from recollectd.priors import UsageLimit, parse_priors
from recollectd.remote import Unreadable, ingest_upload
from recollectd.remember import parse_note
from recollectd.edit import edit_job
from recollectd.restore import Colorizer, recopy_job, restore_job, view_copy_job
from recollectd.scanner import Refused
from recollectd.uploader import UploadError, Uploader

log = logging.getLogger("recollectd")
KINDS = ["parse_priors", "enrich", "faces", "match", "parse_note", "group", "ingest_upload", "scenes", "memories", "restore", "view_copy", "recopy", "edit"]
SCANNER_KINDS = ["scanner"]  # claimed by the scanner runner only (daemon.main)
LOCAL_KINDS = ["faces", "match", "group", "ingest_upload", "scenes", "restore", "view_copy", "recopy", "edit"]  # no Claude needed: still claimed while the usage pause is on
DEFAULT_USAGE_PAUSE_S = 900.0


class JobRunner:
    def __init__(self, cfg: Config, up: Uploader | None = None, poll_s: float = 10.0,
                 heartbeat_s: float = 60.0, handler=parse_priors, clock=time.time,
                 analyzer=None, store=None, enricher=None, noter=None, kinds=None, scanner=None):
        self.cfg, self.poll_s, self.heartbeat_s = cfg, poll_s, heartbeat_s
        self.up = up or Uploader(cfg)
        self.handler = handler
        self.kinds, self.scanner = kinds, scanner  # kinds: a fixed list to claim (the scanner runner)
        self.enricher = enricher or (lambda payload: enrich(payload, self.up, cfg.data))
        self.noter = noter or (lambda payload: parse_note(payload, self.up))
        self.clock = clock
        self.paused_until = 0.0
        self.analyzer = analyzer or (lambda im: facelib.analyze(im, cfg.data))
        self._store = store
        self._scene_store = None
        self.colorizer = Colorizer(cfg.data / "models" / "colorization" / "eccv16.onnx")  # optional: skipped when missing
        self.stop = threading.Event()

    def _post(self, path: str, body: dict) -> dict:
        return self.up._req("POST", path, json=body).json()

    def start(self) -> threading.Thread:
        t = threading.Thread(target=self.run, name="jobs", daemon=True)
        t.start()
        return t

    def run(self) -> None:
        while not self.stop.is_set():
            try:
                worked = self.poll_once()
            except Exception:
                log.exception("job poll failed")
                worked = False
            if not worked:
                self.stop.wait(self.poll_s)

    def poll_once(self) -> bool:
        """Claim and run at most one job. True if a job was run."""
        kinds = self.kinds or (LOCAL_KINDS if self.clock() < self.paused_until else KINDS)
        try:
            job = self._post("/agent/jobs/next", {"kinds": kinds}).get("job")
        except (httpx.HTTPError, UploadError) as e:
            log.warning("jobs/next failed: %s", e)
            return False
        if not job:
            return False
        self.run_job(job)
        return True

    def run_job(self, job: dict) -> None:
        jid, tok = job["id"], job["claim_token"]
        done = threading.Event()

        def beat():
            while not done.wait(self.heartbeat_s):
                try:
                    self._post(f"/agent/jobs/{jid}/heartbeat", {"claim_token": tok})
                except Exception as e:
                    log.warning("heartbeat %s failed: %s", jid, e)

        hb = threading.Thread(target=beat, daemon=True)
        hb.start()
        kind = job.get("kind", "parse_priors")
        try:
            p = job.get("payload") or {}
            if kind == "faces":
                result = self.faces_job(p["photo_id"])
            elif kind == "match":
                result = self.match_job(p)
            elif kind == "group":
                result = self.group_job()
            elif kind == "scenes":
                result = self.scenes_job()
            elif kind == "memories":
                result = memories(self.up)
            elif kind == "enrich":
                result = self.enricher(p)
            elif kind == "parse_note":
                result = self.noter(p)
            elif kind == "ingest_upload":
                result = ingest_upload(self.up, p["upload_id"], self.cfg.work)
            elif kind == "restore":
                result = restore_job(self.up, p, self.cfg.work, self.colorizer)
            elif kind == "view_copy":
                result = view_copy_job(self.up, p, self.cfg.work)
            elif kind == "recopy":
                result = recopy_job(self.up, p, self.cfg.work)
            elif kind == "edit":
                result = edit_job(self.up, p, self.cfg.work, self.colorizer)
            elif kind == "scanner":
                if self.scanner is None:
                    raise Refused("scanner control is off on the homelab")
                result = self.scanner(p)
            else:
                result = self.handler(p.get("context", ""), p.get("creator", ""))
            outcome = ("result", {"claim_token": tok, "result": result})
        except UsageLimit as e:
            pause = e.resets_at_ms / 1000 if e.resets_at_ms and e.resets_at_ms / 1000 > self.clock() \
                else self.clock() + DEFAULT_USAGE_PAUSE_S
            self.paused_until = pause
            log.warning("claude usage limit; no claims until %s", time.strftime("%H:%M:%S", time.localtime(pause)))
            outcome = ("fail", {"claim_token": tok, "error": "usage limit", "retry": True})
        except (Unreadable, Refused) as e:
            log.error("job %s: %s", jid, e)
            outcome = ("fail", {"claim_token": tok, "error": str(e), "retry": False})
        except Exception as e:
            log.error("job %s failed: %s", jid, e)
            # a scanner command is never run twice (a second flatbed scan); the person can send it again
            outcome = ("fail", {"claim_token": tok, "error": str(e)[:500], "retry": kind != "scanner"})
        finally:
            done.set()
        try:
            self._post(f"/agent/jobs/{jid}/{outcome[0]}", outcome[1])
        except Exception as e:
            log.error("posting %s for job %s failed: %s", outcome[0], jid, e)

    @property
    def store(self) -> facelib.FaceStore:
        if self._store is None:
            self._store = facelib.FaceStore(self.cfg.data / "faces.sqlite")
        return self._store

    def faces_job(self, photo_id: str) -> dict:
        meta = self.up.get_json(f"/agent/photos/{photo_id}")
        raw = self.up.get_bytes(f"/agent/photos/{photo_id}/web")
        with Image.open(io.BytesIO(raw)) as im:
            bgr = np.ascontiguousarray(np.asarray(im.convert("RGB"))[:, :, ::-1])
        rotation, found = facelib.detect_faces(bgr, meta.get("rotation") or 0, meta.get("rotation_source"),
                                               self.analyzer)
        ids = []
        for f in found:
            fid = facelib.new_ulid()
            ids.append(fid)
            self.store.put(fid, photo_id, f.embedding)
        labels = self.up.get_json("/agent/faces/labels")
        opens = [{"face_id": fid, "year_lo": meta.get("year_lo"), "year_hi": meta.get("year_hi"),
                  "date_locked": meta.get("date_locked")} for fid in ids]
        ups = {u["face_id"]: u for u in self._suggest(opens, labels)}
        out = []
        for fid, f in zip(ids, found):
            u = ups.get(fid, {})
            out.append({"id": fid, "x": f.x, "y": f.y, "w": f.w, "h": f.h, "det_score": f.det_score,
                        "age_estimate": f.age, "person_id": u.get("person_id"),
                        "match_score": u.get("match_score"), "match_basis": u.get("match_basis")})
        return {"faces": out, "rotation": rotation}

    def match_job(self, payload: dict | None = None) -> dict:
        """Posts an update for every open face that has an embedding (not just the changed ones). With a focus
        (photo ids), the Worker lists open faces in match order: same batch, then same place and period, then the rest."""
        focus = (payload or {}).get("focus") or []
        labels = self.up.get_json("/agent/faces/labels" + ("?focus=" + ",".join(focus) if focus else ""))
        return {"updates": self._suggest(labels["open"], labels)}

    def group_job(self) -> dict:
        """Groups the unknown faces that look alike (issue #9). Posts face ids only."""
        faces = self.up.get_json("/agent/faces/unknown")["faces"]
        emb = self.store.get_many(f["face_id"] for f in faces)
        return {"groups": grouplib.group_faces(faces, emb, self.cfg.group_t)}

    def scenes_job(self) -> dict:
        """Cross-batch scene pairs (issue #12). Fingerprints at most MAX_NEW new photos per run; posts ids and scores only,
        or {"unchanged": true} when nothing new was fingerprinted."""
        photos = self.up.get_json("/agent/scenes/photos")["photos"]
        st = self.scene_store
        new = 0
        for p in photos:
            pid, cv, rot = p["id"], p.get("copies_v"), p.get("rotation") or 0
            if st.current(pid, cv, rot) or new >= sceneslib.MAX_NEW:
                continue
            try:
                g, desc, kp = sceneslib.fingerprint(sceneslib.decode(self.up.get_bytes(f"/agent/photos/{pid}/web")), rot)
            except Exception as e:
                log.warning("scenes: photo %s skipped: %s", pid, e)
                continue
            st.put(pid, cv, rot, g, desc, kp)
            new += 1
        if not new:
            return {"unchanged": True}  # the Worker keeps the pairs it has
        fps = {}
        for p in photos:
            fp = st.get(p["id"])
            if fp:
                fps[p["id"]] = (p["batch_id"], *fp)
        return {"pairs": sceneslib.pair_photos(fps)}

    @property
    def scene_store(self) -> sceneslib.SceneStore:
        if self._scene_store is None:
            self._scene_store = sceneslib.SceneStore(self.cfg.data / "scenes.sqlite")
        return self._scene_store

    def _suggest(self, opens: list[dict], labels: dict) -> list[dict]:
        ids = {c["face_id"] for c in labels["confirmed"]} | {o["face_id"] for o in opens}
        return matchlib.suggest(opens, labels, self.store.get_many(ids), self.cfg.suggest_t)
