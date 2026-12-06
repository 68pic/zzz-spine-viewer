#!/usr/bin/env python3
"""Losslessly recompress stored Genshin texture pages (PNG -> lossless WebP).

For every entry in data/genshin-textures.json whose stored file is a PNG:

  * skip it when the PNG carries colour metadata a browser may act on
    (iCCP, cHRM, or a gAMA chunk without an sRGB chunk), so the decoded
    texture stays the same in every browser;
  * encode RGBA lossless WebP with exact=True (transparent pixels keep their RGB);
  * decode it again and require every RGBA byte to equal the PNG's;
  * keep it only when it is at least --min-saving smaller.

Accepted files replace the PNG, every atlas under assets/genshin that names
the page is rewritten to the .webp file, and the manifest is updated, so
re-running scripts/import-genshin-events.mjs keeps using the WebP. Pixels are
never changed (no quantisation, no oxipng/pngquant).

  python3 scripts/genshin-textures.py [--dry-run] [--min-saving 0.10]
"""
import argparse
import glob
import io
import json
import os
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
MANIFEST = os.path.join(REPO, "data", "genshin-textures.json")


def png_chunks(buf):
    pos, names = 8, []
    while pos + 8 <= len(buf):
        length = struct.unpack(">I", buf[pos:pos + 4])[0]
        names.append(buf[pos + 4:pos + 8].decode("latin1"))
        pos += 12 + length
    return names


def colour_managed(buf):
    chunks = set(png_chunks(buf))
    return "iCCP" in chunks or "cHRM" in chunks or ("gAMA" in chunks and "sRGB" not in chunks)


def atlas_pages(text):
    lines = text.splitlines()
    out = []
    for i, line in enumerate(lines):
        if not line or line[0] in " \t":
            continue
        nxt = next((l.strip() for l in lines[i + 1:] if l.strip()), "")
        if nxt.startswith("size:"):
            out.append((i, line.strip()))
    return out


def rewrite_atlases(renamed):
    """Point atlas page lines that resolve to a key of `renamed` (abs paths) at its value."""
    edits = 0
    for atlas in glob.glob(os.path.join(REPO, "assets", "genshin", "**", "*.atlas"), recursive=True):
        raw = open(atlas, "rb").read().decode("utf-8")
        newline = "\r\n" if "\r\n" in raw else "\n"
        lines = raw.split(newline)
        changed = False
        for i, name in atlas_pages(raw):
            target = os.path.normpath(os.path.join(os.path.dirname(atlas), name))
            if target in renamed:
                lines[i] = os.path.relpath(renamed[target], os.path.dirname(atlas)).replace(os.sep, "/")
                changed = True
        if changed:
            open(atlas, "wb").write(newline.join(lines).encode("utf-8"))
            edits += 1
    return edits


def dedupe_stored(manifest):
    """Two sources with the same pixels but different PNG encodings become the same WebP.
    Keep one file per stored content hash, repoint atlases and the manifest, delete the rest."""
    import hashlib
    first, renamed = {}, {}
    for sha, entry in sorted(manifest["textures"].items()):
        path = os.path.join(REPO, entry["path"])
        if not os.path.exists(path):
            continue
        digest = hashlib.sha256(open(path, "rb").read()).hexdigest()
        if digest in first and first[digest] != entry["path"]:
            renamed[os.path.normpath(path)] = os.path.normpath(os.path.join(REPO, first[digest]))
            entry["path"] = first[digest]
        else:
            first[digest] = entry["path"]
    if renamed:
        rewrite_atlases(renamed)
        for path in renamed:
            os.remove(path)
        with open(MANIFEST, "w", encoding="utf-8") as fh:
            json.dump(manifest, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
    return len(renamed)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--min-saving", type=float, default=0.10)
    args = ap.parse_args(argv)
    from PIL import Image

    manifest = json.load(open(MANIFEST, encoding="utf-8"))
    converted, kept, before, after = [], 0, 0, 0
    items = sorted(manifest["textures"].items())
    for n, (sha, entry) in enumerate(items):
        if n % 50 == 0:
            print(f"  {n}/{len(items)}", flush=True)
        rel = entry["path"]
        if not rel.lower().endswith(".png"):
            continue
        src = os.path.join(REPO, rel)
        if not os.path.exists(src):
            continue
        buf = open(src, "rb").read()
        if colour_managed(buf):
            kept += 1
            continue
        im = Image.open(io.BytesIO(buf))
        im.load()
        rgba = im.convert("RGBA")
        out = io.BytesIO()
        rgba.save(out, "WEBP", lossless=True, exact=True, quality=100, method=4)
        data = out.getvalue()
        back = Image.open(io.BytesIO(data)).convert("RGBA")
        if back.size != rgba.size or back.tobytes() != rgba.tobytes():
            sys.stderr.write(f"{rel}: WebP round trip differs, kept PNG\n")
            kept += 1
            continue
        if len(data) > len(buf) * (1 - args.min_saving):
            kept += 1
            continue
        dest_rel = rel[:-4] + ".webp"
        converted.append((sha, rel, dest_rel, data))
        before += len(buf)
        after += len(data)

    renamed = {os.path.join(REPO, r): os.path.join(REPO, d) for _, r, d, _ in converted}
    atlas_edits = 0
    if not args.dry_run:
        for _, rel, dest_rel, data in converted:
            open(os.path.join(REPO, dest_rel), "wb").write(data)
        for atlas in glob.glob(os.path.join(REPO, "assets", "genshin", "**", "*.atlas"), recursive=True):
            raw = open(atlas, "rb").read().decode("utf-8")
            newline = "\r\n" if "\r\n" in raw else "\n"
            lines = raw.split(newline)
            changed = False
            for i, name in atlas_pages(raw):
                target = os.path.normpath(os.path.join(os.path.dirname(atlas), name))
                if target in renamed:
                    lines[i] = os.path.relpath(renamed[target], os.path.dirname(atlas)).replace(os.sep, "/")
                    changed = True
            if changed:
                open(atlas, "wb").write(newline.join(lines).encode("utf-8"))
                atlas_edits += 1
        for sha, rel, dest_rel, data in converted:
            os.remove(os.path.join(REPO, rel))
            manifest["textures"][sha].update({"path": dest_rel, "bytes": len(data), "losslessWebpFrom": "png"})
        with open(MANIFEST, "w", encoding="utf-8") as fh:
            json.dump(manifest, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
    deduped = 0 if args.dry_run else dedupe_stored(manifest)
    if deduped:
        print(f"{deduped} stored texture(s) were byte-identical to another; atlases now share one file")
    print(f"{len(converted)} PNG -> lossless WebP ({before / 1e6:.1f} MB -> {after / 1e6:.1f} MB), "
          f"{kept} kept as PNG, {atlas_edits} atlas file(s) updated{' (dry run)' if args.dry_run else ''}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
