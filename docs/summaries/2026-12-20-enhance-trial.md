# Auto-enhance trial (2026-12-20)

Parked item: SPEC section 5 item 7, issue #7. Trial only, on copies; nothing in the app or the vault changed.

- Script: `~/recollect-calibration/scripts/enhance.py`. Output: `~/recollect-calibration/enhance-trial/` (10 acceptance originals pulled from R2, `sheet.jpg`, `compare/`, `params.json`; v1 kept as `*-v1`).
- Steps, on the column crop: scanner cast correction (G / 1.061, B / 1.008, from the 2026-12-18 white measurements), per-channel auto levels (0.5 / 99.5 percentile, strength 0.8, limits lo <= 0.25, hi >= 0.60), shadow lift when median luminance < 0.40 (gamma to a 0.42 target, min 0.55, lift capped at 3x), black-and-white detection (median saturation of lit pixels < 0.06).
- Neil's verdict: most look good. v1 made dark photo 01 too orange: color was scaled with brightness in the shadow lift. v2 grows color only by lift^0.5 (`CHROMA_EXP`); Neil confirmed 01 looks better.
- Bug found in the trial: the first B&W check counted near-black pixels as colorless and called 4 dark color prints B&W. Fixed by measuring saturation on lit pixels only.
- Open: 07 (warm wood room) and 03 (slight pink shift) unreviewed in detail; no B&W print tested; scope decision (override or keep parked) pending.

## Slice ME built and live (2026-12-20)

- Override by Neil: SPEC section 4 slice ME. Code: `recollectd/src/recollectd/enhance.py` (v1 settings = trial v2), applied to web and thumb in stage 0, plain copies if it fails. Settings in `photos.enhance` (migration 0002).
- Backfill `recollectd/scripts/backfill_enhance.py` ran on all 11 photos; two originals checked byte-identical afterwards.
- Neil checked photo 01 on his phone (private tab): looks good.
- ME acceptance still open: a real black-and-white print (synthetic test passes).
- Known: browsers cache `/img/*` for a day (`Cache-Control: private, max-age=86400`), so re-made copies show late on a device that already viewed them.
