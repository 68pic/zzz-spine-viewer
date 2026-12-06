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
7. If `character.names` has `ja` / `en` / `cn`, those are shown. Otherwise, when the IP has `namesFile`, the viewer loads that CSV. ZZZ still uses `zenless_zone_zero_characters.csv` and the original name matcher. The fallback label is `character.name`.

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

`--dry-run` writes nothing. `--json` prints the plan or the result as JSON.

## Add icons

Pass `--icon` on a single-character import. The file is copied to `assets/<ip-id>/characters/<character-id>/icon.<ext>` (png, webp, jpg, jpeg, gif). Importing a new icon replaces that path. A previous `icon.*` inside that character folder is deleted. Icons outside that folder, including `assets/ui/icon_*.png`, are never deleted.

`result.json` `icon`, or `characters[].icon`, is a path inside the extractor folder and is copied the same way when `--icon` is omitted.

You can also drop an image in place and set `character.icon` yourself. ZZZ icons stay on their current `assets/ui/icon_*.png` paths.

## Verify

```bash
node scripts/import-spine.mjs --check
node --test scripts/import-spine.test.mjs
python3 -m http.server 8000
```

`--check` fails if a skeleton, atlas, atlas page, icon, names file, or JSON animation name is missing, if an atlas page's pixel size does not match its `size:` line, or if a texture is byte-identical across different sets. Preview the site at `http://127.0.0.1:8000/` and confirm the IP switcher, the ZZZ icon column, and a playing skeleton. `file://` will not load the catalog.

Commit imported binaries with the catalog update. Do not commit extractor scratch directories.
