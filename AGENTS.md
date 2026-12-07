# Agent notes

This is a static site. GitHub Pages serves the repo root. Do not add a build step. Run commands from the repo root with Node (no npm install).

## How the viewer loads

1. `index.html` loads spine-webgl **4.2.119** from unpkg (an exact release: the floating `4.2.*` moved to 4.2.120, whose math differs by ~1e-6 from the official ZZZ / Genshin 4.2 runtimes), then `js/app.js`. Variants with `reader: "4.0"` play with spine-webgl **4.0.31** (`SPINE_RUNTIMES` in `js/app.js`), fetched on demand into its own namespace.
2. `js/app.js` fetches `data/catalog.json`.
3. The IP `<select>` lists `ips[].name`. The default is `defaultIp` (`zzz`).
4. Icons are built from the selected IP's `characters` array, sorted by `release_date` descending (newest first). Characters without a date follow, newer `added` first, then catalog order. The first character in that order loads unless the URL has `?ip=&character=&set=`.
5. Each character has `variants[]`. The icon list shows one icon per character. The first variant plays unless the URL has `?variant=`. Two or more variants show a dropdown at the top of the screen; one variant hides it.
6. Each variant has `skeleton` (`.json` or `.skel`), `atlas`, `animation`, `format` (`json` or `skel`), and `label`. Atlas texture paths are relative to the atlas file. ZZZ atlases point at `assets/spine/images/`.
   Several ZZZ web exports are Spine 4.1 JSON (`skeleton.spine` is `4.1.24` or `4.1-from-4.2-from-4.3.x`). 4.1 stores bone inheritance as `transform`; the 4.2 runtime only reads `inherit`, so `normalizeSkeletonJson` in `js/app.js` copies `transform` to `inherit` before parsing, as the official site's reader does. Do not remove it, and keep imported JSON byte-identical to the source.
   Each variant records `spineVersion` (the skeleton's `skeleton.spine`, or the `.skel` header version). The importer fills it in; `--check` fails when it is missing or stale.
7. If `character.names` has `ja` / `en` / `cn`, those are shown. Otherwise, when the IP has `namesFile`, the viewer loads that CSV. ZZZ still uses `zenless_zone_zero_characters.csv` and the original name matcher. The fallback label is `character.name`.
8. Camera: each variant's `framing` (written by `scripts/compute-framing.py`, see below) places the face at 28 % of the stage height, with the same face size on every character, and recomputes on resize / rotation / DPR change. The stage is the viewport right of the icon column. Narrow screens zoom out until `framing.width` fits, at most 1.3×. A variant without `framing` uses the old setup-pose bounds rule.
9. IPs with `events` (Genshin) get a キャラ / イベント switch next to the IP select, an event browser and an animation picker (`animationPicker: true`). See "Genshin Impact" below. ZZZ has neither and looks exactly as before.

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
| Genshin only: JSON `4.0.x`, `4.0-from-…` from an event page whose own runtime read it | imported; checked with `analyzeSkeletonJson(data, { pageRuntime })` (see Genshin) |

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

- `--exact` (use it for publishing): any non-zero bone, matrix, deform, colour or pixel difference fails, also in `--all-animations`.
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

## Genshin Impact (`genshin`)

Source: one extractor folder per official web event (`act.hoyoverse.com/ys/event/<slug>/`, older ones on `webstatic(-sea).mihoyo.com`), e.g. `/workspace/genshin-spine/out/<slug>/{result.json,organized/<set>/,bundle.js}`, plus `events.json` (`slug`, `url`, `en`, optional `ja`, `date`), optional `event-names-ja.json` (`{ "<slug>": { "ja", "source" } }`, official Japanese names; `events.json` `ja` wins) and `characters.json` (which sets are playable characters). The pipeline is re-runnable over all event folders.

Catalog shape (`ips[genshin]`, `modes: ["character", "event"]`, `animationPicker: true`):

- `events[]`: `{ id: <slug>, date, title: { en, ja? }, url, models[] }`. Each model: `id` (safe slug of the set name), `set` (original name), `label`, `skeleton`, `atlas`, `animation`, `format`, `spineVersion`, `event`, `contentKey`, `framing`, optional `reader: "4.0"`, `character` (id when the model is a playable character), `sharedWith` (`<event>/<model>` whose files it reuses).
- `characters[]`: from `characters.json` only (`[{ id, ja, en, cn, release_date, sets: [{ event, set, label }] }]`). Variants are those sets across events (`id` = `<event date>-<model id>`, label = `date title / label`) and point at the same files as the event models. Icons are generated face crops (`assets/genshin/characters/<id>/icon.webp`).

### Import an event (or all of them again)

```bash
node scripts/genshin-runtime.mjs --pin-from /workspace/genshin-spine/out      # pin new pages' Spine runtimes (review!)
node scripts/import-genshin-events.mjs --dry-run [--event slug,...] [--characters FILE]
node scripts/import-genshin-events.mjs [--event slug,...]
python3 scripts/genshin-textures.py              # PNG -> lossless WebP where pixel-identical and >=10 % smaller
node scripts/import-genshin-events.mjs           # again, so the catalog/atlases use the WebP manifest (no-op otherwise)
node scripts/import-spine.mjs --check
node scripts/genshin-provenance.mjs              # every skeleton must be the data its event page embeds (exit 1 otherwise)
# framing (below), then anim-check + render-sanity, then publish only what passed:
python3 scripts/anim-check.py --ip genshin --all-animations --exact
python3 scripts/render-sanity.py                 # no model may draw oversized parts (exit 1 lists them)
python3 scripts/genshin-publish.py anim-check-out/anim-report.json [later reports override earlier ones]
```

`genshin-publish.py` removes every Genshin model / variant whose own anim-check entry is missing or FAIL (and variants without framing), drops empty events / characters, records them in `data/genshin-skipped.json` → `excludedAfterCheck`, and deletes asset files no remaining model uses. Re-running the importer brings excluded models back, so always import → check → publish.

- A set is imported when skeleton + atlas + every page exist, every page has the pixel size its atlas declares (or is that page uniformly downscaled, recorded as `textureScale`; UVs are relative to the atlas `size:` so it draws as on the official page), every region / mesh attachment the skeleton uses is in the atlas, and `spine-version.mjs` supports it for that page's runtime (4.1 / 4.2 JSON everywhere; 4.0 JSON from pages whose runtime read it: 4.0 pages play it on spine-webgl 4.0 with `reader: "4.0"`, 4.2 pages that played 4.0 data get `pageRuntime: "4.2"` and the viewer's 4.2 reader, which ignores pre-4.1 deform exactly as the page did). Everything else goes to `data/genshin-skipped.json` with the reason: `_mismatch`, incomplete (missing / downscaled pages), unsupported (3.x, no version, a format the page runtime could not read), and sets byte-identical to another set of the same event (`*_02`, `*_03` copies). `characterSets` there lists `characters.json` entries that could not be used.
- **Extractor 1/atlas-scale rewrite.** When an atlas has `scale:` (e.g. `0.2`), the extractor's "pair" step (`spine_extractor_core.py` `apply_atlas_scale_to_attachments`) writes the skeleton JSON with `scaleX`/`scaleY` of *every* attachment multiplied by 1/scale. Spine does not scale attachments by the atlas scale, so region attachments of that copy draw 5× too large (Sandrone `yrz_muer`: her face region as a huge blob behind her). The official page embeds the unmodified JSON, which the extractor also writes (fallback `*_02` folder or `_mismatch`). The importer detects the rewrite (`undoAtlasScaleInjection` gives data equal to another JSON of the same event) and stores the unmodified bytes instead; the `*_02` copy then becomes a byte-identical duplicate. Such sets are listed in `data/genshin-skipped.json` → `restoredExtractorScale`; a rewrite without an unmodified copy is skipped. `--check` fails on any skeleton that still looks rewritten.
- anim-check feeds the catalog JSON to both the viewer and the page runtime, so it cannot see wrong *data*. `scripts/genshin-provenance.mjs` closes that gap: it compares every Genshin skeleton (canonical JSON, key order ignored) with the Spine JSON embedded in its event page bundle (`<src>/<event>/bundle.js`: webpack 5 object literals and webpack 4 `JSON.parse('…')` modules) and reports `match`, `rescaled`, `differs` or `unverified`.
- A set byte-identical to one in another event stays in that event's list and reuses the stored files. Texture pages are stored once per content hash (`data/genshin-textures.json`); atlases are copied byte-for-byte except their page lines, which name the stored file. Skeleton JSON is byte-identical.
- The default animation is the usual idle/loop choice among animations with a non-zero length.
- Files: `assets/genshin/events/<slug>/<model-id>/`. Never touch `assets/spine` / `assets/ui`.

### Viewer modes

- シーン: see "Scene mode" below.
- キャラ: like ZZZ (icon column, variant dropdown, names from the catalog, face framing). `?ip=genshin&character=<id>&variant=<v>`.
- イベント: event `<select>` (newest first, `date title (count)`), model `<select>` with ◀ ▶ and ←/→ keys, all models of the event in catalog order. `?ip=genshin&mode=event&event=<slug>&model=<id>`. Non-character models use `framing.source: "bounds"` (centre + size of the skeleton bounds over its animation; the whole box is shown centred in the free area below the top controls, ×1.12 margin, recomputed on resize). Character models reuse the character's face framing.
- Animation picker (bottom left) lists every animation of the loaded skeleton; a non-default choice is kept in `&anim=`.
- Skins: many event models keep their art in named skins and draw little or nothing with the default skin. For IPs with `animationPicker` the viewer uses the named skin with the most attachments when it has more than the default skin, shows a スキン picker when there are two or more non-empty skins, and keeps a non-automatic choice in `&skin=`. anim-check applies the viewer's skin to the reference rigs.
- Framing: `ips[genshin].framingProfile: "fit"` makes compute-framing accept faces anywhere in the upper 80 % of the silhouette (chibis, busts, stickers; detector rank >= 0.8) and size the view so the whole silhouette fits with the face at 28 % (face sizes differ between models). Character variants that draw nothing at t = 0 get `source: "bounds"`.

### Scene mode (`event.scene`)

シーン shows every Spine of an event's **first screen** (after loading, before any click or scroll) where the official page puts it: position, scale, rotation, draw order, skin, animation and track time. `?ip=genshin&mode=scene&event=<slug>`; the event `<select>` lists only events with a scene. Only Spines are drawn: page art (backgrounds, titles, DOM) is not.

All Genshin pages use the same in-house three.js engine. `scripts/genshin-scene-page.js` is injected before the page's code: it records every `createSpine` mesh (`playerType = 3`, `userData.spineId`), the cameras and the WebGLRenderer, logs each render pass, and can freeze time. Nothing is read from screenshots or tuned by hand:

- `scripts/genshin-scene-extract.py` opens the live page at 1920×1080 and as a phone (390×844, mobile UA), waits until the set of drawn Spines and their opacity is stable, freezes time and resolves each visible Spine through the page's camera and composite passes (render targets shown on planes or sampled by `gl_FragCoord`; a node-graph shader that offsets `uv` is evaluated with its live uniforms and accepted only when the offset is exactly 0). It also measures the canvas's CSS transform (some pages rotate the landscape canvas 90° on phones).
- Stored per layout (`desktop`, `mobile`): `width`/`height` of the page viewport and `items[]` with `model`, `spine`, `node`, `uuid` (provenance in the page scene graph), `affine` `[a,b,c,d,e,f]` (skeleton world → CSS px), `clip`, `z`, `skeleton` x/y/scale, `skin`, `alpha`, `opacity` (the engine's SPINE shader uniform), `timeScale`, `tracks[]` (animation, loop, time, timeScale). `scene.source` names the page and the method, `scene.notes` the limits (first screen only, page art drawn over the Spines, procedural `extra`/`extraSlot` motion).
- The viewer letterboxes the design viewport into the window; portrait windows use the `mobile` layout when there is one. It plays each item from its captured track time.
- Unsupported (listed in `data/genshin-scene-skipped.json` with the reason): a visible Spine whose set is not in the catalog (the importer's skip reason is quoted, e.g. a missing texture page), a page skeleton hash different from the catalog's, an engine shader effect on a Spine (`BLEND_MODE`, `USE_GRADIENT`, `ALPHA_TEST`), a composite path that cannot be resolved, a projection that is not 2D affine (> 1 px), no Spine visible, or a failed verification.

`scripts/genshin-scene-check.py` verifies every scene against the page capture: the viewer is drawn over the page's own frame with its Spines hidden, and per item the page mask (pixels that change when the Spine is hidden on the page) and the viewer mask must align (best overlap within 1 css px of zero shift, median edge distance ≤ 2 css px), and colour inside the masks must agree (≤ 3 % of pixels off by > 40). The same alignment and colour limits apply to two later animation frames (+0.5 s and +1.0 s: the extractor advances the page's own `AnimationState`, the check calls the viewer's `seek()`), compared on the whole-scene Spine mask. The page reference is taken with the page's non-Spine foreground hidden and its procedural motion switched off: page layers drawn over the Spines tint them (album: `main_light_a` overlay blend of the scene, `main_top_yy` shadow), which scene mode does not reproduce. It writes `<compare>/<event>/{desktop,mobile}-side-by-side.png` (official page as seen | viewer) and with `--prune` removes failing scenes.

```bash
python3 scripts/genshin-scene-extract.py [--event slug,...] --out scene-out      # live pages; writes catalog scenes
python3 scripts/genshin-scene-check.py --captures scene-out --prune               # needs opencv + numpy
node scripts/import-spine.mjs --check                                             # validates event.scene
```

Re-imports keep a scene while every model it places is still in the event.

### Reference runtimes and `reader: "4.0"`

Each event page ships its own Spine runtime in its webpack `vendors_*.js`: spine-threejs **4.0** on pages up to 2024-05 (they also play 4.1 and 4.2 data), spine-core **4.2** with the same `transform`→`inherit` patch as the ZZZ site from 2024-06 on. `scripts/genshin-runtime.mjs` (webpack 5 `self.webpackChunk*` and webpack 4 `window.webpackJsonp` chunks) pins every page (URL + sha256 of the chunk + sha256 of the built runtime) in `scripts/genshin-runtimes.json`, extracts the spine-core webpack module into `.cache/spine-reference/genshin/` and `anim-check.py` compares every Genshin variant against the runtime of **its own event page**. A page whose chunk cannot be extracted (modern ESM build with minified exports) may be aliased to a sibling page's runtime of the same family with `--alias SLUG=PINNED --reason TEXT`; the reason is stored in the pin file.

Models from 4.0-runtime pages carry `reader: "4.0"`. The viewer plays them with the open-source spine-webgl 4.0.31 (same spine-core 4.0 as those pages; every 4.0.x release reproduces them bit for bit) on the raw JSON, so they read and pose exactly as on the official page: no inherit, physics, sequences or 4.1+ attachment deform, and the same float math. Emulating the 4.0 reader on the 4.2 runtime left ~1e-6 differences (IK, transform constraints, inheritance modes) and one 0.04 mismatch. anim-check uses the variant's runtime (`currentApp.rt`) for the viewer rig.

### Checks and framing for Genshin

```bash
python3 scripts/anim-check.py --ip genshin --all-animations          # every event model and character variant
python3 scripts/compute-framing.py --ip genshin                      # face framing for characters (+ copies to their event models)
python3 scripts/compute-framing.py --events --ip genshin             # bounds framing for the other event models
python3 scripts/genshin-icons.py                                     # icons from the face (after framing)
python3 scripts/compute-framing.py --events --shots-only --event-sample 24 --sheet-prefix events   # event-mode contact sheets
```

`anim-check.py --only` accepts `<event>` or `<event>/<model>` for event models. A zero-length default animation fails only if the skeleton has a moving one.

### Render sanity (`scripts/render-sanity.py`)

Finds models that draw parts far too large, over every Genshin event model and character variant (`--only`, `--event` to narrow; BASE URL like anim-check; `--out` default `render-sanity-out/`, gitignored). Per model: provenance (above; `data-rescaled` / `data-differs` flags), then the viewer at t = 0 with the skin it picked (390×844):

- `oversized-bounds`: the drawn bounds are more than 4× the area (and one side more than 2×) of the editor's setup bounds stored in the JSON (`skeleton.width/height`).
- `oversized-attachment`: one region / mesh is drawn at ≥ 3× the model's median texel density (world units per atlas pixel) and covers ≥ 15 % of the drawn box (attachments under 2 % alpha are ignored). The 1/atlas-scale rewrite shows up here as `x5.0 density, scale 5/5`.
- Skins: the viewer's automatic skin vs the page engine's fallback (`skins[1]` when a scene names no skin) is reported as information only.

Heuristic hits whose data matches the page (stretched backgrounds, particles that leave the setup bounds) are reviewed by eye and listed in `data/render-sanity-reviewed.json` (`key`, `class`, `note`); they are still reported but do not fail. Add an entry only after looking at the frame and confirming provenance `match`.

Outputs `render-sanity.json` / `.md` and `contact-flagged.png` (viewer frame of every flagged model). Exit 0 = nothing flagged, 1 = flagged models listed, 2 = setup error. The official page draws the same data with its own runtime: provenance proves the data is the page's and anim-check `--exact` proves the pose and pixels match that runtime, which stands in for a full-page screenshot comparison.

## Verify

```bash
node scripts/import-spine.mjs --check
node --test scripts/import-spine.test.mjs scripts/genshin.test.mjs
python3 scripts/anim-check.py
python3 scripts/compute-framing.py --shots-only   # look at framing-out/contact-{desktop,mobile}.png
python3 scripts/compute-framing.py --events --shots-only --event-sample 24 --sheet-prefix events
python3 -m http.server 8000
```

`--check` fails if a skeleton's Spine version is unsupported or does not match `spineVersion`, or if a skeleton, atlas, atlas page, icon, names file, or JSON animation name is missing, if an atlas page's pixel size does not match its `size:` line, if the same texture bytes are stored under two different paths (one file shared by several sets is fine), or if a `framing` is malformed. It validates `ips[].events[].models[]` the same way. Preview the site at `http://127.0.0.1:8000/` and confirm the IP switcher, the ZZZ icon column, and a playing skeleton. `file://` will not load the catalog.

Commit imported binaries with the catalog update. Do not commit extractor scratch directories.
