#!/usr/bin/env python3
"""Keep only Genshin entries that passed anim-check, then prune unreferenced assets.

Reads one or more anim-check reports (anim-report.json, later reports override earlier ones
for the same entry) and filters ips[genshin] in data/catalog.json:

  * an event model stays only if its own entry (`event-<slug>/<model>`) passed;
  * a character variant stays only if its own entry passed, the event model with the same
    skeleton passed too, and it has a framing;
  * events / characters left empty are dropped.

Everything removed is appended to data/genshin-skipped.json under `excludedAfterCheck`
with the reason (FAIL detail, "not checked", "no framing"). Files under assets/genshin/events
that no remaining model references are deleted, and data/genshin-textures.json is trimmed.
ZZZ entries are never touched.

  python3 scripts/genshin-publish.py anim-check-out/anim-report.json [more reports...] [--dry-run]
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)


def atlas_pages(text):
    lines = text.splitlines()
    out = []
    for i, line in enumerate(lines):
        if not line or line[0] in " \t":
            continue
        nxt = next((l.strip() for l in lines[i + 1:] if l.strip()), "")
        if nxt.startswith("size:"):
            out.append(line.strip())
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("reports", nargs="+")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    results = {}
    for path in args.reports:
        for r in json.load(open(path, encoding="utf-8"))["results"]:
            if r.get("ip") == "genshin":
                results[f"{r['character']}/{r['variant']}"] = r

    def verdict(key):
        r = results.get(key)
        if r is None:
            return False, "not checked by anim-check"
        if not r.get("pass"):
            return False, "anim-check FAIL: " + "; ".join(r.get("failures") or ["?"])
        return True, None

    cat_path = os.path.join(REPO, "data", "catalog.json")
    catalog = json.load(open(cat_path, encoding="utf-8"))
    ip = next(i for i in catalog["ips"] if i["id"] == "genshin")
    excluded = []
    passed_skeletons = set()
    events = []
    for ev in ip["events"]:
        keep = []
        for m in ev["models"]:
            ok, why = verdict(f"event-{ev['id']}/{m['id']}")
            if ok:
                keep.append(m)
                passed_skeletons.add(m["skeleton"])
            else:
                excluded.append({"event": ev["id"], "set": m.get("set"), "model": m["id"], "reason": why})
        if keep:
            events.append(dict(ev, models=keep))
        else:
            excluded.append({"event": ev["id"], "set": None, "model": None, "reason": "event has no model that passed"})
    chars = []
    for ch in ip["characters"]:
        keep = []
        for v in ch["variants"]:
            ok, why = verdict(f"{ch['id']}/{v['id']}")
            if ok and v["skeleton"] not in passed_skeletons:
                ok, why = False, "its event model did not pass"
            if ok and not v.get("framing"):
                ok, why = False, "no framing"
            if ok:
                keep.append(v)
            else:
                excluded.append({"character": ch["id"], "variant": v["id"], "event": v.get("event"), "set": v.get("set"), "reason": why})
        if keep:
            chars.append(dict(ch, variants=keep))
        else:
            excluded.append({"character": ch["id"], "variant": None, "reason": "no variant passed"})
    char_ids = {c["id"] for c in chars}
    for ev in events:
        for m in ev["models"]:
            if m.get("character") and m["character"] not in char_ids:
                del m["character"]
    ip["events"] = events
    ip["characters"] = chars

    # Files still referenced.
    keep_files = set()
    for ev in events:
        for m in ev["models"]:
            keep_files.add(os.path.normpath(os.path.join(REPO, m["skeleton"])))
            atlas = os.path.normpath(os.path.join(REPO, m["atlas"]))
            keep_files.add(atlas)
            for page in atlas_pages(open(atlas, encoding="utf-8").read()):
                keep_files.add(os.path.normpath(os.path.join(os.path.dirname(atlas), page)))
    base = os.path.join(REPO, "assets", "genshin", "events")
    prune = []
    for root, _, files in os.walk(base):
        for f in files:
            p = os.path.normpath(os.path.join(root, f))
            if p not in keep_files:
                prune.append(p)

    print(f"events {len(events)}, models {sum(len(e['models']) for e in events)}, "
          f"characters {len(chars)}, variants {sum(len(c['variants']) for c in chars)}, "
          f"excluded {len(excluded)}, files to prune {len(prune)}")
    for e in excluded:
        print("  excluded", json.dumps(e, ensure_ascii=False)[:240])
    if args.dry_run:
        return 0
    for p in prune:
        os.remove(p)
    for root, dirs, files in os.walk(base, topdown=False):
        if not os.listdir(root) and root != base:
            os.rmdir(root)
    tex_path = os.path.join(REPO, "data", "genshin-textures.json")
    tex = json.load(open(tex_path, encoding="utf-8"))
    tex["textures"] = {k: v for k, v in tex["textures"].items()
                       if os.path.normpath(os.path.join(REPO, v["path"])) in keep_files}
    with open(tex_path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(tex, ensure_ascii=False, indent=2) + "\n")
    skip_path = os.path.join(REPO, "data", "genshin-skipped.json")
    skipped = json.load(open(skip_path, encoding="utf-8"))
    skipped["excludedAfterCheck"] = excluded
    with open(skip_path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(skipped, ensure_ascii=False, indent=2) + "\n")
    with open(cat_path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
