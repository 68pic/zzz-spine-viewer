#!/usr/bin/env python3
"""Animated multi-frame check: viewer vs the official ZZZ Spine runtime.

For every catalog variant (or the ones picked with --only / --ip) this opens
index.html?ip=&character=&variant= in headless Chromium, freezes the viewer
loop, and seeks the animation (AnimationState trackTime, not wall clock) to
0 / 25 / 50 / 75 % of its duration. At each frame it

  * poses the skeleton with the viewer (spine-webgl 4.2 + normalizeSkeletonJson),
  * poses the same JSON/atlas with the official zenless.hoyoverse.com spine-core
    (scripts/official-runtime.mjs builds it from a pinned, hash-checked chunk),
  * poses it with the stock, unpatched 4.2 reader (for the "before" column),
  * compares every bone's world transform, slot attachments/colours/deform and
    draw order, and renders viewer and official poses for a pixel diff.

A variant fails on any page error, a bone/deform/attachment/draw-order mismatch
over the thresholds, a pixel difference, a zero-length animation, a viewer that
plays a different animation than the catalog asks for, or a catalog
`spineVersion` that does not match the skeleton. Exit code: 0 all pass,
1 any mismatch, 2 setup error.

Usage (repo root):
  python3 scripts/anim-check.py                      # serves this repo on a free local port
  python3 scripts/anim-check.py http://127.0.0.1:8000/
  python3 scripts/anim-check.py https://68pic.github.io/zzz-spine-viewer/ --out live-check
  python3 scripts/anim-check.py --only kafka,sunbringer/form-01 --all-animations

Needs Python Playwright (Chromium) and Pillow, plus Node for the reference runtime.
"""
import argparse
import functools
import http.server
import json
import math
import os
import subprocess
import sys
import threading
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("base", nargs="?", help="viewer URL; omitted = serve --root on a local port")
    ap.add_argument("--root", default=REPO, help="repo root served when BASE is omitted (default: this repo)")
    ap.add_argument("--out", default="anim-check-out", help="report + frames directory (default: anim-check-out)")
    ap.add_argument("--contact-sheet", help="50%% frame of every variant (default: OUT/contact-sheet-anim.png)")
    ap.add_argument("--compare-sheet", help="before | viewer | official at 50%% (default: OUT/contact-sheet-compare.png)")
    ap.add_argument("--only", default="", help="comma list of character ids or character/variant")
    ap.add_argument("--ip", default="", help="only this IP id")
    ap.add_argument("--official", help="reference runtime JS (default: node scripts/official-runtime.mjs)")
    ap.add_argument("--fractions", default="0,0.25,0.5,0.75", help="animation fractions to sample")
    ap.add_argument("--all-animations", action="store_true",
                    help="also compare every other animation in each skeleton numerically (no screenshots)")
    ap.add_argument("--width", type=int, default=480)
    ap.add_argument("--height", type=int, default=640)
    ap.add_argument("--max-pos", type=float, default=0.5, help="max bone world position diff (skeleton units)")
    ap.add_argument("--max-mat", type=float, default=1e-3, help="max bone world matrix entry diff")
    ap.add_argument("--max-deform", type=float, default=0.5, help="max deform vertex diff")
    ap.add_argument("--exact", action="store_true",
                    help="strict zero: any non-zero bone, matrix, deform, colour or pixel difference fails "
                         "(also in --all-animations)")
    ap.add_argument("--max-pixel", type=float, default=1.0, help="max mean abs pixel diff (0-255) viewer vs official render")
    return ap.parse_args(argv)


def serve(root):
    handler = functools.partial(QuietHandler, directory=root)
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, f"http://127.0.0.1:{httpd.server_address[1]}/"


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def official_runtime(path):
    if path:
        return path
    try:
        res = subprocess.run(["node", os.path.join(HERE, "official-runtime.mjs")], check=True,
                             capture_output=True, text=True)
    except subprocess.CalledProcessError as e:
        sys.stderr.write(e.stderr)
        raise SystemExit("anim-check: could not build the official reference runtime")
    return res.stdout.strip().splitlines()[-1]


def genshin_runtime(slug, cache):
    """Pinned runtime of the Genshin event page that played this skeleton (scripts/genshin-runtime.mjs)."""
    if slug not in cache:
        try:
            res = subprocess.run(["node", os.path.join(HERE, "genshin-runtime.mjs"), "--event", slug], check=True,
                                 capture_output=True, text=True)
        except subprocess.CalledProcessError as e:
            sys.stderr.write(e.stderr)
            raise SystemExit(f"anim-check: no verified reference runtime for Genshin event {slug}")
        cache[slug] = open(res.stdout.strip().splitlines()[-1], encoding="utf-8").read()
    return cache[slug]


def entry_query(ip_id, ch, v):
    if ch.get("_event"):
        return urllib.parse.urlencode({"ip": ip_id, "mode": "event", "event": ch["_event"], "model": v["id"]})
    return urllib.parse.urlencode({"ip": ip_id, "character": ch["id"], "variant": v["id"]})


def select_jobs(catalog, only, ip_filter):
    """Character variants, then event models (ids `<event>` or `<event>/<model>` in --only)."""
    want = [x.strip() for x in only.split(",") if x.strip()]
    jobs, used = [], set()
    for ip in catalog["ips"]:
        if ip_filter and ip["id"] != ip_filter:
            continue
        for ev in ip.get("events") or []:
            for m in ev.get("models") or []:
                hit = None
                for w in want:
                    if w == ev["id"] or w == f"{ev['id']}/{m['id']}":
                        hit = w
                if want and not hit:
                    continue
                used.add(hit)
                jobs.append((ip["id"], {"id": "event-" + ev["id"], "_event": ev["id"]}, m))
        for ch in ip["characters"]:
            variants = ch.get("variants") or ch.get("sets") or []
            for v in variants:
                hit = None
                for w in want:
                    if w == ch["id"] or w == f"{ch['id']}/{v['id']}":
                        hit = w
                if want and not hit:
                    continue
                used.add(hit)
                jobs.append((ip["id"], ch, v))
    missing = [w for w in want if w not in used]
    return jobs, missing


def finite(x):
    return x if isinstance(x, (int, float)) and math.isfinite(x) else float("inf")


def check_variant(page, base, ip_id, ch, v, args, fractions, official_src, page_src, frames_dir):
    from PIL import Image, ImageChops, ImageStat

    key = f"{ch['id']}__{v['id']}"
    rec = {"ip": ip_id, "character": ch["id"], "variant": v["id"], "skeleton": v["skeleton"],
           "catalogAnimation": v.get("animation"), "catalogSpineVersion": v.get("spineVersion"),
           "errors": [], "failures": [], "frames": []}
    runtime_urls = []
    page.on("response", lambda r: runtime_urls.append(r.url) if "spine-webgl@" in r.url else None)
    page.on("pageerror", lambda e: rec["errors"].append(str(e)))
    q = entry_query(ip_id, ch, v)
    page.goto(base + "index.html?" + q, wait_until="load", timeout=120000)
    page.wait_for_function(
        "typeof currentApp !== 'undefined' && currentApp && currentApp.skeleton && currentApp.character.jsonUrl === %s"
        % json.dumps(v["skeleton"]), timeout=180000)
    page.add_style_tag(content=".ui-overlay,#loading{display:none!important} body{background:#202020!important}")
    page.add_script_tag(content=official_src)
    page.add_script_tag(content=page_src)
    info = page.evaluate("window.__animCheck.setup()")
    rec.update(info)
    vers = [u.split("spine-webgl@")[1].split("/")[0] for u in runtime_urls]
    rec["viewerRuntime"] = info.get("viewerRuntime") if info.get("viewerRuntime") not in (None, "4.2") else \
        next((x for x in vers if "*" not in x), vers[0] if vers else None)

    fail = rec["failures"]
    if not info["duration"] > 0 and any(d > 0 for _, d in info.get("animations") or []):
        # A static pose is fine only when the skeleton has no moving animation at all.
        fail.append(f"animation {info['animName']!r} has zero duration")
    if v.get("animation") and info["animName"] != v["animation"]:
        fail.append(f"viewer plays {info['animName']!r}, catalog asks for {v['animation']!r}")
    if v.get("spineVersion") != info.get("dataVersion"):
        fail.append(f"catalog spineVersion {v.get('spineVersion')!r} != skeleton {info.get('dataVersion')!r}")

    worst = {"maxPos": 0, "maxMat": 0, "maxDeform": 0, "attMismatch": 0, "orderMismatch": False, "worstBone": None}
    before = {"maxPos": 0, "worstBone": None}
    motion = 0.0
    for f in fractions:
        t = info["duration"] * f
        cmp = page.evaluate("t => window.__animCheck.compareAt(t)", t)
        vo, uo = cmp["viewerVsOfficial"], cmp["unpatchedVsOfficial"]
        for k in ("maxPos", "maxMat", "maxDeform"):
            vo[k] = finite(vo[k])
        rec["frames"].append({"fraction": f, "time": t, "motionFromStart": cmp["motionFromStart"], **vo})
        motion = max(motion, cmp["motionFromStart"] or 0)
        if vo["maxPos"] >= worst["maxPos"]:
            worst["worstBone"] = vo["worstBone"]
        for k in ("maxPos", "maxMat", "maxDeform"):
            worst[k] = max(worst[k], vo[k])
        worst["attMismatch"] = max(worst["attMismatch"], finite(vo["attMismatch"]))
        worst["orderMismatch"] = worst["orderMismatch"] or vo["orderMismatch"]
        if finite(uo["maxPos"]) >= before["maxPos"]:
            before = {"maxPos": finite(uo["maxPos"]), "worstBone": uo["worstBone"]}
        tag = f"{round(f * 100):03d}"
        for which in ["viewer", "official"] + (["unpatched"] if abs(f - 0.5) < 1e-9 else []):
            page.evaluate("([w,t]) => window.__animCheck.pose(w,t)", [which, t])
            page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
            page.screenshot(path=os.path.join(frames_dir, f"{key}__{which}_{tag}.png"))
    rec["motion"] = motion
    pix = 0.0
    for f in fractions:
        tag = f"{round(f * 100):03d}"
        a = Image.open(os.path.join(frames_dir, f"{key}__viewer_{tag}.png")).convert("RGB")
        b = Image.open(os.path.join(frames_dir, f"{key}__official_{tag}.png")).convert("RGB")
        pix = max(pix, sum(ImageStat.Stat(ImageChops.difference(a, b)).mean) / 3)
    rec["pixelDiffMax"] = pix
    rec["worst"] = worst
    rec["unpatched"] = before

    if args.exact:
        max_color = max((fr.get("maxColor") or 0) for fr in rec["frames"]) if rec["frames"] else 0
        nonzero = {k: v for k, v in (("maxPos", worst["maxPos"]), ("maxMat", worst["maxMat"]), ("maxDeform", worst["maxDeform"]),
                                     ("maxColor", max_color), ("pixel", pix)) if v}
        if nonzero:
            fail.append("not exactly zero: " + ", ".join(f"{k}={v:.3g}" for k, v in nonzero.items()))
    if worst["maxPos"] > args.max_pos:
        fail.append(f"bone position off by {worst['maxPos']:.4g} ({worst['worstBone']})")
    if worst["maxMat"] > args.max_mat:
        fail.append(f"bone matrix off by {worst['maxMat']:.3g}")
    if worst["maxDeform"] > args.max_deform:
        fail.append(f"deform off by {worst['maxDeform']:.4g}")
    if worst["attMismatch"]:
        fail.append(f"{worst['attMismatch']} slot attachment mismatch(es)")
    if worst["orderMismatch"]:
        fail.append("draw order mismatch")
    if pix > args.max_pixel:
        fail.append(f"render differs from official by {pix:.2f}")

    if args.all_animations:
        rec["animationsChecked"] = page.evaluate("f => window.__animCheck.compareAnimations(f)", fractions)
        for a in rec["animationsChecked"]:
            bad = (finite(a["maxPos"]) > args.max_pos or finite(a["maxMat"]) > args.max_mat
                   or finite(a["maxDeform"]) > args.max_deform or a["attMismatch"] or a["orderMismatch"])
            if args.exact and not bad and (a["maxPos"] or a["maxMat"] or a["maxDeform"] or a.get("maxColor")):
                fail.append(f"animation {a['name']!r} not exactly zero (pos {a['maxPos']:.3g}, mat {a['maxMat']:.3g}, "
                            f"deform {a['maxDeform']:.3g})")
            if bad:
                fail.append(f"animation {a['name']!r} differs from official (pos {a['maxPos']:.4g} at {a['time']:.2f}s, {a['worstBone']})")
    return rec


def main(argv=None):
    args = parse_args(argv)
    try:
        fractions = [float(x) for x in args.fractions.split(",") if x.strip()]
    except ValueError:
        raise SystemExit("anim-check: --fractions must be numbers")
    if 0.5 not in fractions:
        fractions.append(0.5)  # contact sheets use the 50 % frame
    try:
        from playwright.sync_api import sync_playwright  # noqa: F401
        import PIL  # noqa: F401
    except ImportError as e:
        sys.stderr.write(f"anim-check: missing dependency ({e}). Install playwright + pillow.\n")
        return 2

    httpd = None
    if args.base:
        base = args.base if args.base.endswith("/") else args.base + "/"
    else:
        httpd, base = serve(os.path.abspath(args.root))
    out = os.path.abspath(args.out)
    frames_dir = os.path.join(out, "frames")
    os.makedirs(frames_dir, exist_ok=True)

    with urllib.request.urlopen(base + "data/catalog.json") as r:
        catalog = json.load(r)
    jobs, missing = select_jobs(catalog, args.only, args.ip)
    if missing:
        sys.stderr.write(f"anim-check: not in catalog: {', '.join(missing)}\n")
        return 2
    if not jobs:
        sys.stderr.write("anim-check: no variants selected\n")
        return 2

    need_zzz = any(not (ip_id == "genshin" and (ch.get("_event") or v.get("event"))) for ip_id, ch, v in jobs)
    official_src = open(official_runtime(args.official), encoding="utf-8").read() if need_zzz else ""
    page_src = open(os.path.join(HERE, "anim-check-page.js"), encoding="utf-8").read()
    print(f"anim-check: {len(jobs)} variant(s) at {', '.join(f'{f:.0%}' for f in fractions)} against {base}", flush=True)

    from playwright.sync_api import sync_playwright
    results = []
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=[
            "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--renderer-process-limit=1"])
        ctx = browser.new_context(viewport={"width": args.width, "height": args.height})
        genshin_cache = {}
        for ip_id, ch, v in jobs:
            slug = ch.get("_event") or v.get("event")
            ref_src = genshin_runtime(slug, genshin_cache) if (ip_id == "genshin" and slug) else official_src
            for attempt in (1, 2):
                # A busy machine can time out a load or screenshot; try once more before failing.
                page = ctx.new_page()
                page.set_default_timeout(120000)
                try:
                    rec = check_variant(page, base, ip_id, ch, v, args, fractions, ref_src, page_src, frames_dir)
                    retry = False
                except Exception as e:  # noqa: BLE001
                    rec = {"ip": ip_id, "character": ch["id"], "variant": v["id"], "skeleton": v.get("skeleton"),
                           "errors": [repr(e)], "failures": []}
                    retry = "Timeout" in repr(e)
                page.close()
                if not retry:
                    break
            if rec["errors"]:
                rec["failures"].append("page error: " + rec["errors"][0][:300])
            rec["pass"] = not rec["failures"]
            results.append(rec)
            w = rec.get("worst", {})
            print(("PASS" if rec["pass"] else "FAIL"), f"{rec['character']}/{rec['variant']}", rec.get("dataVersion"),
                  f"ref={rec.get('officialRuntime')}",
                  f"{rec.get('animName')} ({rec.get('duration', 0) or 0:.2f}s)",
                  "maxPos=%.4g" % w.get("maxPos", -1), "unpatchedMaxPos=%.4g" % rec.get("unpatched", {}).get("maxPos", -1),
                  "pixel=%.2f" % rec.get("pixelDiffMax", -1),
                  ("; ".join(rec["failures"]) if rec["failures"] else ""), flush=True)
        browser.close()
    if httpd:
        httpd.shutdown()

    report = {"base": base, "fractions": fractions,
              "thresholds": {"maxPos": args.max_pos, "maxMat": args.max_mat, "maxDeform": args.max_deform,
                             "maxPixel": args.max_pixel},
              "results": results}
    with open(os.path.join(out, "anim-report.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=1)
    write_table(results, os.path.join(out, "anim-report.md"), args.max_pos)
    contact_sheets(results, frames_dir,
                   args.contact_sheet or os.path.join(out, "contact-sheet-anim.png"),
                   args.compare_sheet or os.path.join(out, "contact-sheet-compare.png"),
                   args.width, args.height)
    failed = [r for r in results if not r["pass"]]
    print(f"{len(results) - len(failed)}/{len(results)} passed; report {os.path.join(out, 'anim-report.md')}")
    for r in failed:
        print(f"  FAIL {r['character']}/{r['variant']}: {'; '.join(r['failures'])}")
    return 1 if failed else 0


def write_table(results, path, max_pos):
    lines = ["| character | variant | `skeleton.spine` | 4.1 `transform` bones | animation (s) | viewer runtime vs reference | "
             "viewer vs official max bone pos / mat | stock 4.2 (no normalise) vs official | max motion | pixel diff | result |",
             "|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in results:
        w, u = r.get("worst", {}), r.get("unpatched", {})
        res = "PASS" if r["pass"] else "FAIL: " + "; ".join(r["failures"]).replace("|", "/")[:200]
        lines.append("| {c} | {v} | {sv} | {lb} | {an} ({d:.2f}) | spine-webgl {vr} vs {ref} | {p:.3g} / {m:.2g} | {up:.3g}{ub} | {mo:.3g} | {px:.2f} | {res} |".format(
            c=r["character"], v=r["variant"], sv=r.get("dataVersion"), lb=r.get("legacyBones"), an=r.get("animName"),
            d=r.get("duration", 0) or 0, vr=r.get("viewerRuntime"), ref=r.get("officialRuntime"), p=w.get("maxPos", -1), m=w.get("maxMat", -1),
            up=u.get("maxPos", -1), ub=f" ({u.get('worstBone')})" if u.get("maxPos", 0) > max_pos else "",
            mo=r.get("motion", -1), px=r.get("pixelDiffMax", -1), res=res))
    open(path, "w", encoding="utf-8").write("\n".join(lines) + "\n")


def font(size):
    from PIL import ImageFont
    for p in ["/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
              "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"]:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def contact_sheets(results, frames_dir, anim_path, compare_path, w, h):
    from PIL import Image, ImageDraw
    tw, th = w // 2, h // 2
    f = font(14)
    ok = [r for r in results if os.path.exists(os.path.join(frames_dir, f"{r['character']}__{r['variant']}__viewer_050.png"))]
    if not ok:
        return
    label = lambda r: r["character"] + ("" if r["variant"] == "default" else "/" + r["variant"])  # noqa: E731
    color = lambda r: (120, 255, 120) if r["pass"] else (255, 90, 90)  # noqa: E731

    cols = min(8, len(ok))
    rows = (len(ok) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * tw, rows * (th + 22)), (20, 20, 20))
    d = ImageDraw.Draw(sheet)
    for i, r in enumerate(ok):
        im = Image.open(os.path.join(frames_dir, f"{r['character']}__{r['variant']}__viewer_050.png")).convert("RGB").resize((tw, th))
        x, y = (i % cols) * tw, (i // cols) * (th + 22)
        sheet.paste(im, (x, y + 22))
        d.text((x + 4, y + 2), label(r), fill=color(r), font=f)
    os.makedirs(os.path.dirname(os.path.abspath(anim_path)), exist_ok=True)
    sheet.save(anim_path)

    per_row = min(2, len(ok))
    rows = (len(ok) + per_row - 1) // per_row
    sheet = Image.new("RGB", (per_row * 3 * tw, rows * (th + 40)), (20, 20, 20))
    d = ImageDraw.Draw(sheet)
    for i, r in enumerate(ok):
        key = f"{r['character']}__{r['variant']}"
        x0, y = (i % per_row) * 3 * tw, (i // per_row) * (th + 40)
        d.text((x0 + 4, y + 2), f"{label(r)}  [{r.get('dataVersion')}]", fill=color(r), font=f)
        for j, (which, cap) in enumerate([("unpatched", "stock 4.2 reader"), ("viewer", "viewer"), ("official", "official runtime")]):
            pth = os.path.join(frames_dir, f"{key}__{which}_050.png")
            if os.path.exists(pth):
                sheet.paste(Image.open(pth).convert("RGB").resize((tw, th)), (x0 + j * tw, y + 40))
            d.text((x0 + j * tw + 4, y + 20), cap, fill=(200, 200, 200), font=f)
    os.makedirs(os.path.dirname(os.path.abspath(compare_path)), exist_ok=True)
    sheet.save(compare_path)


if __name__ == "__main__":
    sys.exit(main())
