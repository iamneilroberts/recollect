"""M3 step 0 spike: photos (+ back) -> 1024 px JPEGs in a temp dir -> claude -p with only Read, limited to that dir."""
import io, json, os, subprocess, sys, tempfile, time
from PIL import Image
from recollectd.config import Config
from recollectd.uploader import Uploader
from recollectd.priors import _env

ids = sys.argv[1].split(",")          # front ids
backs = json.loads(sys.argv[2])       # {front_id: back_id}
context = json.loads(sys.argv[3])     # {batch context, people on photos}
up = Uploader(Config.from_env())
work = tempfile.mkdtemp(prefix="enrich-", dir="/media/storage/recollect")
def save(pid, name):
    meta = up.get_json(f"/agent/photos/{pid}")
    im = Image.open(io.BytesIO(up.get_bytes(f"/agent/photos/{pid}/web"))).convert("RGB")
    if meta["rotation"]: im = im.rotate(-meta["rotation"], expand=True)  # clockwise, as shown
    im.thumbnail((1024, 1024))
    im.save(os.path.join(work, name), "JPEG", quality=85)
files = []
for i, pid in enumerate(ids):
    save(pid, f"p{i+1}.jpg"); files.append(f"p{i+1}.jpg")
    if pid in backs: save(backs[pid], f"p{i+1}-back.jpg"); files.append(f"p{i+1}-back.jpg")
FIELD = {"type": ["string", "null"]}
schema = {"type": "object", "required": ["photos"], "properties": {"photos": {"type": "array", "items": {"type": "object",
  "required": ["ref", "category", "caption", "description", "date_earliest", "date_latest", "date_evidence", "place", "place_evidence", "setting", "tags", "visible_text", "back_text"],
  "properties": {"ref": {"type": "string"}, "category": FIELD, "caption": FIELD, "description": FIELD, "date_earliest": FIELD, "date_latest": FIELD,
    "date_evidence": {"type": "array", "items": {"type": "string"}}, "place": FIELD, "place_evidence": {"type": "array", "items": {"type": "string"}},
    "setting": FIELD, "tags": {"type": "array", "items": {"type": "string"}}, "visible_text": FIELD, "back_text": FIELD,
    "confidence": {"type": "object", "additionalProperties": {"type": "number"}}}}}}}
system = ("You describe scanned family photo prints for a private family archive. Read each image file you are given with the Read tool. "
  "Never identify a person from their face: use only the names supplied with each photo (named faces, with their box position). Describing apparent age is fine. "
  "Give evidence for every date and place, and say null rather than guess. Dates are ISO (YYYY-MM-DD) as a range. "
  "category is one of: candid people, posed group, portrait, baby or child, event, scenery, building, vehicle, pet or animal, document or other. "
  "caption: one factual sentence. description: 2-4 sentences usable as alt text. setting: indoor or outdoor. "
  "visible_text: text visible on the front (date stamps, signs). back_text: transcription of handwriting or printing on the back image, if a back is given.")
stdin = json.dumps({"batch": context["batch"], "photos": [
  {"ref": f"p{i+1}", "image": f"p{i+1}.jpg", "back_image": (f"p{i+1}-back.jpg" if pid in backs else None),
   "named_faces": context["faces"].get(pid, [])} for i, pid in enumerate(ids)]}, ensure_ascii=False)
cmd = [os.environ.get("RECOLLECT_CLAUDE_BIN", "claude"), "-p", "--model", "sonnet", "--tools", "Read", "--output-format", "json",
       "--json-schema", json.dumps(schema), "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config",
       "--permission-mode", "dontAsk", "--system-prompt", system]
t = time.time()
r = subprocess.run(cmd, input="Describe these photos. Image files are in the current folder.\n" + stdin, capture_output=True, text=True, cwd=work, env=_env(), timeout=900)
dt = time.time() - t
out = json.loads(r.stdout) if r.stdout.strip().startswith("{") else {"raw": r.stdout[-2000:], "err": r.stderr[-2000:]}
print(json.dumps({"seconds": round(dt, 1), "files": files, "exit": r.returncode, "is_error": out.get("is_error"), "num_turns": out.get("num_turns"),
  "cost_equiv_usd": out.get("total_cost_usd"), "usage": out.get("usage"), "structured": out.get("structured_output"), "raw": out.get("raw"), "err": out.get("err")}, indent=1, ensure_ascii=False))
