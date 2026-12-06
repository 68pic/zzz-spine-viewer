# Agent notes

This is a static site. GitHub Pages serves the repo root. Do not add a build step. Run commands from the repo root with Node (no npm install).

## How the viewer loads

1. `index.html` loads Spine 4.2 from unpkg, then `js/app.js`.
2. `js/app.js` fetches `data/catalog.json`.
3. The IP `<select>` lists `ips[].name`. The default is `defaultIp` (`zzz`).
4. Icons are built from the selected IP's `characters` array, sorted by `release_date` descending (newest first). Characters without a date follow, newer `added` first, then catalog order. The first character in that order loads unless the URL has `?ip=&character=&set=`.
5. Each character has `variants[]`. The icon list shows one icon per character. The first variant plays unless the URL has `?variant=`. Two or more variants show a dropdown at the top of the screen; one variant hides it.
6. Each variant has `skeleton` (`.json` or `.skel`), `atlas`, `animation`, `format` (`json` or `skel`), and `label`. Atlas texture paths are relative to the atlas file. ZZZ atlases point at `assets/spine/images/`.
   Several ZZZ web exports are Spine 4.1 JSON (`skeleton.spine` is `4.1.24` or `4.1-from-4.2-from-4.3.x`). 4.1 stores bone inheritance as `transform`; the 4.2 runtime only reads `inherit`, so `normalizeSkeletonJson` in `js/app.js` copies `transform` to `inherit` before parsing, as the official site's reader does. Do not remove it, and keep imported JSON byte-identical to the source.
   Each variant records `spineVersion` (the skeleton's `skeleton.spine`, or the `.skel` header version). The importer fills it in; `--check` fails when it is missing or stale.
7. If `character.names` has `ja` / `en` / `cn`, those are shown. Otherwise, when the IP has `namesFile`, the viewer loads that CSV. ZZZ still uses `zenless_zone_zero_characters.csv` and the original name matcher. The fallback label is `character.name`.
8. Camera: each variant's `framing` (written by `scripts/compute-framing.py`, see below) places the face at 28 % of the stage height, with the same face size on every character, and recomputes on resize / rotation / DPR change. The stage is the viewport right of the icon column. Narrow screens zoom out until `framing.width` fits, at most 1.3×. A variant without `framing` uses the old setup-pose bounds rule.

Do not move or rename anything under `assets/spine/` or `assets/ui/`. Those URLs are already public. Do not retarget a ZZZ `default` set unless you mean to stop using the legacy files. New imports write to `assets/<ip-id>/characters/<character-id>/<set-id>/` and leave the legacy files on disk.

## Add an IP

Importing an unknown `--ip` appends it. `--ip-name` is stored only when the IP is created. The first IP in an empty catalog becomes `defaultIp`; an existing `defaultIp` is left alone, so ZZZ stays the default.

```bash
node scripts/import-spine.mjs \
  --ip example-game \
  --ip-name "Example Game" \
  --input /path/to/extractor-out \
  --character hero \
  --name "Hero"
```

IP ids and `--character` ids must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,64}$`.

To rename an IP later, edit `name` / `shortName` / `names` / `accent` in `data/catalog.json`. `shortName` is used in the document title (`ZZZ` stays `ZZZ Spine Viewer`).

## Spine versions (automatic)

The viewer runs spine-webgl 4.2. `scripts/spine-version.mjs` detects every skeleton's version when it is imported, before any file is copied:

| skeleton | result |
|---|---|
| JSON `4.2.x`, `4.2-from-4.3.x` | imported as is |
| JSON `4.1.x`, `4.1-from-…` | imported byte-identical. Bones with the 4.1 key `transform` are counted and printed; `normalizeSkeletonJson` maps them to `inherit` at load |
| `.skel` `4.2.x` | imported as is |
| JSON 3.x / 4.0 / 4.3+ not downgraded, `.skel` other than 4.2, no version string | **import fails**, nothing is written |

`bones[].transform` is the only key the 4.2 JSON reader stopped reading (spine-core 4.1.56 vs 4.2 `SkeletonJson`). 4.2 only added keys (physics constraints and timelines, bone `inherit` timelines, `referenceScale`, `visible`, skeleton `audio`), so 4.1 data needs no other conversion. The importer also fails on pre-4.1 `animations.*.deform` timelines (4.2 ignores them) and warns about bone/slot keys or timelines the 4.2 reader would ignore and about physics in a file labelled 4.1. Read the warnings. If a new difference shows up, handle it in `normalizeSkeletonJson` and in `spine-version.mjs`, with a test.

`node scripts/import-spine.mjs --record-spine-versions` rewrites `spineVersion` for every variant from the files (use it after a hand edit).

## Add characters

Extractor directory:

```text
extractor-out/
  result.json                 optional
  organized/
    <set-id>/
      <name>.json or <name>.skel
      <name>.atlas
      <name>.png / .webp      next to the atlas, or under images/
```

`result.json` (every field optional):

```json
{
  "characterId": "hero",
  "characterName": "Hero",
  "names": { "ja": "", "en": "Hero", "cn": "" },
  "rarity": "S",
  "animation": "idle",
  "icon": "icon.png",
  "sets": [{ "id": "combat", "dir": "organized/combat", "animation": "attack", "label": "Combat" }],
  "characters": [
    { "id": "hero", "name": "Hero", "names": { "en": "Hero" }, "sets": ["combat"] }
  ]
}
```

Precedence:

1. `--character` attaches every selected set to that one character.
2. Else `characters` groups sets by folder name or set id.
3. Else `characterId` / `character` receives every set.
4. Else each `organized/<set-id>` folder becomes its own character.

If `sets` / `animations` is present, only those folders are imported. Otherwise every `organized/*` directory that contains a skeleton is imported.

The set id is the folder name when it is a safe slug, or `result.json`'s set `id`. A non-ascii folder name is rewritten to a stable slug plus a short hash (`safeId` in `scripts/import-spine.mjs`). Re-running the import keeps that id.

Animation choice: `--animation` or the set's `animation` when the skeleton contains it, otherwise the first of `idle`, `Idle`, `loop`, `Loop`, `loop3`, then any name containing `idle` or `loop`, then the first animation. `.skel` files are not parsed; pass `--animation` or the catalog stores `idle`. If both `.json` and `.skel` exist, the `.json` that shares the atlas basename wins.

A repeated character id is updated in place. A repeated variant id replaces that variant's skeleton, atlas, animation, and format and keeps any extra fields (`alt`, legacy `icon`, other variants). A new variant id is appended. Importing without `--character` also updates an existing variant when the skeleton file name already belongs to one, so a re-extract keeps that character's grouping, labels, and icon. Pass `--character` (or group folders in `result.json` `characters`) to attach another outfit, pose, or `*_body` / `*_01` set to someone already in the catalog. The viewer then shows one icon and a variant dropdown.

A character records `release_date` (`YYYY-MM-DD`) when the import source has one (`result.json`, or `manifest.json` / `manifest_all.json` when `result.json` is absent). Re-importing the same date leaves it in place. The icon list sorts by that date, newest first. `added` is still a monotonic import order for characters that have no release date.

`manifest.json` is an array of sets. Each set becomes one character. `character_en` is the id (`Starlight Billy` → `starlight-billy`). `character_ja` / `character_en` are the names. `organized/<set>/icon.png` is the character icon. The set is stored as variant `default`.

Atlas pages whose image file is not in the set are filled with a transparent PNG of the page size, so the skeleton still loads and those regions draw empty. The filled page names are printed to stderr.

```bash
node scripts/import-spine.mjs --ip zzz --input /path/to/extractor-out --character new-id --name "New" --dry-run
node scripts/import-spine.mjs --ip zzz --input /path/to/extractor-out --character new-id --name "New"
```

`--dry-run` writes nothing. `--json` prints the plan or the result as JSON. Both print each set's Spine version and legacy `transform` bone count on stderr. `--json` also returns it under `characters[].variants[].spine`.

### Required flow before publishing

1. `node scripts/import-spine.mjs ... --dry-run`, then the real import. A Spine version error stops here. Do not work around it; get a 4.2 (or 4.1 JSON) export.
2. `node scripts/import-spine.mjs --check`
3. `node --test scripts/import-spine.test.mjs`
4. Animated check of the new characters against the official runtime:
   ```bash
   python3 scripts/anim-check.py --only <character-id>[,<id>/<variant>] --all-animations
   ```
   It must print `N/N passed` and exit 0. Exit 1 means the viewer pose differs from the official runtime at some sampled frame. **Do not commit or publish on a failure.** Fix the cause (usually a Spine version difference) and run it again. Open the contact sheets (`anim-check-out/contact-sheet-anim.png`, `contact-sheet-compare.png`) and look at the 50 % frames.
5. Framing of the new characters (after 1–4 pass):
   ```bash
   python3 scripts/compute-framing.py --only <character-id>[,<id>/<variant>]
   ```
   It writes `framing` into the catalog and saves desktop (1920×1080) and mobile (390×844 @3x) shots plus `framing-out/contact-{analysis,desktop,mobile}.png`. Open all three. In the analysis sheet the green box must be on the character's face. On both shots the face must be fully visible in the upper part and the body large and not cut at the sides. Exit 1 lists variants without a detected face (`source: "auto"`). Those, and any wrong detection, get a hand-placed face (below). Run `node scripts/import-spine.mjs --check` again.
6. Before the push, run it for every character: `python3 scripts/anim-check.py`.

## Add icons

Pass `--icon` on a single-character import. The file is copied to `assets/<ip-id>/characters/<character-id>/icon.<ext>` (png, webp, jpg, jpeg, gif). Importing a new icon replaces that path. A previous `icon.*` inside that character folder is deleted. Icons outside that folder, including `assets/ui/icon_*.png`, are never deleted.

`result.json` `icon`, or `characters[].icon`, is a path inside the extractor folder and is copied the same way when `--icon` is omitted.

You can also drop an image in place and set `character.icon` yourself. ZZZ icons stay on their current `assets/ui/icon_*.png` paths.

## Animated check (`scripts/anim-check.py`)

For each variant it loads `index.html?ip=&character=&variant=` in headless Chromium and stops the viewer loop. It seeks the track to 0 / 25 / 50 / 75 % of the animation (`--fractions`). At each frame it compares the viewer (spine-webgl 4.2 + `normalizeSkeletonJson`) with the official ZZZ spine-core: every bone world transform, slot attachment, colour, deform and draw order. It also renders both poses and diffs the pixels. Static first frames are not enough: a 4.1 inheritance bug only shows once parent bones rotate.

- A variant fails on page errors or bone position > 0.5 units, matrix > 1e-3, deform > 0.5, any attachment or draw-order mismatch, or mean pixel diff > 1.0. It also fails on a zero-length animation, a different animation from the catalog, or `spineVersion` that does not match the file. Exit 0 = all pass, 1 = mismatch, 2 = setup error (unknown `--only` id, missing deps, reference runtime unavailable).
- BASE omitted: serves `--root` (default this repo) on a free local port. Or pass a URL: `python3 scripts/anim-check.py http://127.0.0.1:8000/`, or the live site.
- `--only kafka,sunbringer/form-01`, `--ip zzz`, `--all-animations` (also compares every other animation numerically), `--out DIR` (default `anim-check-out/`, gitignored), `--contact-sheet PATH`, `--compare-sheet PATH`, `--official PATH`.
- Output: `anim-report.md` / `anim-report.json`, `frames/<id>__<variant>__{viewer,official}_{000,025,050,075}.png`, and contact sheets. The compare sheet shows stock 4.2 reader | viewer | official.
- Reference runtime: `scripts/official-runtime.mjs` downloads the official page chunk from a pinned URL and checks its sha256. It extracts the spine-core module and verifies the built file against a pinned sha256. The cache is `.cache/spine-reference/` (gitignored); nothing third-party is committed. If the URL or hash changes, the check exits 2. Review the new chunk before you update the pins.
- Needs Python Playwright (Chromium) + Pillow and Node. One Chromium process, run sequentially. Use `nice -n 10` on shared machines.

## Framing (`scripts/compute-framing.py`)

Per-variant camera framing, stored in the catalog in skeleton units (independent of the viewport):

```json
"framing": { "x": -120, "y": 7193, "height": 10984, "width": 3741, "source": "face" }
```

`(x, y)` is the face centre (x is pulled halfway to the body centre). `height` is the world height the stage shows: face height / 0.085, grown up to about 9.6 face heights so the feet stay visible. `width` is the body width (8–92 % of the drawn mass below the face). `source` is `face` (detected), `manual` (hand-placed face), or `auto` (no face; guessed from the silhouette top, so check it). `--check` validates the fields. The viewer constants in `js/app.js` (`FRAMING_*`) must match the script's `FACE_ANCHOR` (a test checks this).

How it works: it serves the repo, opens each variant in headless Chromium, and freezes the catalog animation at t = 0 (`Physics.pose`). It renders the skeleton bounds on a transparent canvas (longest side 1600 px) and runs OpenCV with nagadomi's `lbpcascade_animeface.xml` over white, black and grey backgrounds. The cascade is downloaded from a pinned commit into `.cache/animeface/` and sha256-checked. A candidate counts only when it lies in the upper 45 % of the solid silhouette and the lowest drawn pixel is 4–11 face heights below it. This rejects chest emblems and small companions' faces. When no candidate counts, the upper half of the silhouette is rendered again at full resolution and searched again.

- `--only ids`, `--ip`, `--dry-run` (print only), `--force` (also recompute `source: "manual"`; otherwise manual framings are kept), `--no-shots`, `--shots-only` (screenshots and sheets only, no detection), `--viewports desktop,mobile`, `--out DIR` (default `framing-out/`, gitignored), `--sheet-prefix`, `BASE` URL like anim-check.
- Hand tuning: read the face centre and size off `framing-out/<prefix>-analysis.png` / `framing-report.json` (`center`, `zoom` map analysis pixels to world: `wx = cx + (px - W/2)·zoom`, `wy = cy - (py - H/2)·zoom`). Use the detector's box convention: the box is about 1.15× the bare face width, including some hair. Then run:
  `python3 scripts/compute-framing.py --only aria --manual-face aria=-487,3806,578`
  This stores `source: "manual"`. If the feet are still cut, raise the size a little.
- Exit 0 = every selected variant has a face or manual framing, 1 = some fell back to `auto`, 2 = setup error.
- Needs Python Playwright (Chromium), Pillow, numpy and `opencv-python-headless<5` (OpenCV 5 removed `CascadeClassifier`). For example, use a venv with `--system-site-packages`. One Chromium process. Use `nice -n 10`.

## Verify

```bash
node scripts/import-spine.mjs --check
node --test scripts/import-spine.test.mjs
python3 scripts/anim-check.py
python3 scripts/compute-framing.py --shots-only   # look at framing-out/contact-{desktop,mobile}.png
python3 -m http.server 8000
```

`--check` fails if a skeleton's Spine version is unsupported or does not match `spineVersion`, or if a skeleton, atlas, atlas page, icon, names file, or JSON animation name is missing, if an atlas page's pixel size does not match its `size:` line, if a texture is byte-identical across different sets, or if a `framing` is malformed. Preview the site at `http://127.0.0.1:8000/` and confirm the IP switcher, the ZZZ icon column, and a playing skeleton. `file://` will not load the catalog.

Commit imported binaries with the catalog update. Do not commit extractor scratch directories.
