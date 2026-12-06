# Spine Viewer

Static viewer for Spine character art. It is served from the repository root (GitHub Pages). Zenless Zone Zero is the catalog's default title; other games are added as extra IPs without moving the original ZZZ files.

Open `index.html` through a static server (`python3 -m http.server`). The page loads `data/catalog.json`, fills the IP switcher and one icon per character, then plays that character's first spine variant. A character with several variants gets a dropdown at the top of the screen. ZZZ names in Japanese, English, and Chinese still come from `zenless_zone_zero_characters.csv`.

## Add a title, character, or icon

New spine sets go under `assets/<ip-id>/characters/<character-id>/<set-id>/`. The existing ZZZ skeletons stay at `assets/spine/` and icons stay at `assets/ui/`, which keeps current Pages URLs working. The import script registers either kind of character in `data/catalog.json`.

From the repo root, point the script at an extractor folder. That folder contains `organized/<set-id>/{name.json|name.skel, name.atlas, name.png}` and an optional `result.json`.

```bash
node scripts/import-spine.mjs \
  --ip <ip-id> \
  --ip-name "Game Title" \
  --input /path/to/extractor-out \
  --character <character-id> \
  --name "Character Name" \
  --icon /path/to/icon.png
```

`--ip-name` is used only the first time that IP is created. Re-running the same command replaces those set files and updates the same catalog entries. It does not add a second copy.

Check that every catalog path, atlas page, and animation name exists:

```bash
node scripts/import-spine.mjs --check
node --test scripts/import-spine.test.mjs
```

Then frame the new character (face in the upper third, same scale for every character, desktop and mobile):

```bash
python3 scripts/compute-framing.py --only <character-id>
```

It needs Playwright, Pillow, numpy and `opencv-python-headless<5`, and writes contact sheets to `framing-out/`.

`AGENTS.md` has the `result.json` fields, the set-id rules, and how to add an icon to a character that is already in the catalog.
