#!/usr/bin/env python3
"""Verify Genshin scene mode against the official page captures.

For every event with `scene` (or --event) and each stored layout this opens the viewer's
scene mode (index.html?ip=genshin&mode=scene&event=...) at the layout's viewport (desktop
1920x1080, mobile 390x844 @2x), hides the UI, pauses every Spine at the captured track
times and measures each item's on-screen footprint the same way the extractor measured it on
the official page (draw without that item, diff, 5x5 opening, bounding box).

  * alignment per item (page mask = pixels that change when that Spine is hidden on the page,
    viewer mask likewise over the page backdrop): the shift within +-24 device px at which
    the masks overlap most must be within MAX_SHIFT css px of zero, and the median distance from
    the viewer mask's edges to the page mask's edges at most MAX_EDGE_MEDIAN css px. Both are
    robust to page foreground over a Spine (titles, buttons) and to light effects that
    re-sample the scene, which add or remove whole regions but do not move edges.
  * later animation frames (+0.5 s, +1.0 s after the capture, advanced on the page by its own
    AnimationState and in the viewer by seek()): the whole-scene Spine masks must align and the
    colours agree with the same limits.
  * a layout whose Spines are (almost) invisible on the page's first screen fails.
  * colour: on the page masks at most MAX_COLOUR_DIFFERING of the pixels may differ by more
    than 40 (max channel) between the page and the viewer. The page reference and backdrop are
    taken with the page's non-Spine foreground hidden (light / shadow overlays drawn over the
    Spines tint them on the page; scene mode does not show that page art).
  * box IoU of the footprints is reported for information.
  * side-by-side images: page screenshot | viewer screenshot, with every footprint box drawn
    (red = page, green = viewer), saved to COMPARE/<event>/{desktop,mobile}-side-by-side.png.

--prune removes scenes that fail from data/catalog.json and lists them in
data/genshin-scene-skipped.json ("verification failed: ...").

  python3 scripts/genshin-scene-check.py [BASE] [--event slug,...] [--captures scene-out]
                                         [--compare DIR] [--prune]

Exit 0 = every checked scene passes, 1 = some failed, 2 = setup error.
"""
import argparse
import functools
import http.server
import io
import json
import os
import sys
import threading
import urllib.parse

from PIL import ImageChops

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
MAX_SHIFT = 1          # css px: best mask overlap must be at a shift of at most this
MAX_EDGE_MEDIAN = 2.0  # css px: median distance from viewer mask edges to page mask edges
MIN_MASK_PIXELS = 200  # css px^2: smaller page masks (specks, faded Spines) are not scored
MAX_COLOUR_DIFFERING = 0.03  # share of Spine pixels differing by > 40 from the page (its foreground hidden)
LAYOUTS = {
    "desktop": dict(viewport={"width": 1920, "height": 1080}, device_scale_factor=1),
    "mobile": dict(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True),
}


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def serve(root):
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(QuietHandler, directory=root))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, f"http://127.0.0.1:{httpd.server_address[1]}/"


def iou(p, q):
    if not p or not q:
        return None
    ix = max(0, min(p[2], q[2]) - max(p[0], q[0]))
    iy = max(0, min(p[3], q[3]) - max(p[1], q[1]))
    u = (p[2] - p[0]) * (p[3] - p[1]) + (q[2] - q[0]) * (q[3] - q[1]) - ix * iy
    return ix * iy / u if u > 0 else None


def union(boxes):
    boxes = [b for b in boxes if b]
    if not boxes:
        return None
    return [min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes)]


def diff_box(a, b, thr=24):
    from PIL import ImageChops, ImageFilter
    r, g, bl = ImageChops.difference(a.convert("RGB"), b.convert("RGB")).split()
    d = ImageChops.lighter(ImageChops.lighter(r, g), bl).point(lambda v: 255 if v > thr else 0)  # max channel
    d = d.filter(ImageFilter.MinFilter(5)).filter(ImageFilter.MaxFilter(5))
    return d.getbbox(), d


def check_layout(browser, base, event, name, layout, backdrop=None, anim_frames=()):
    from PIL import Image
    ctx = browser.new_context(**LAYOUTS[name])
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)[:200]))
    q = urllib.parse.urlencode({"ip": "genshin", "mode": "scene", "event": event["id"]})
    page.goto(base + "index.html?" + q, wait_until="load", timeout=120000)
    page.wait_for_function("typeof currentApp !== 'undefined' && currentApp instanceof SceneApp && currentApp.byLayout"
                           " && currentApp.event.id === %s" % json.dumps(event["id"]), timeout=180000)
    page.evaluate("() => { currentApp.paused = true; currentApp.seek(0); }")
    page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))")
    plain = Image.open(io.BytesIO(page.screenshot()))  # scene mode as a visitor sees it
    page.add_style_tag(content=".ui-overlay,#loading{display:none!important} body,html{background:#000!important}")
    if backdrop and os.path.exists(backdrop):
        import base64
        url = "data:image/png;base64," + base64.b64encode(open(backdrop, "rb").read()).decode()
        page.evaluate("u => currentApp.setBackdrop(u)", url)
    dpr = LAYOUTS[name]["device_scale_factor"]

    def shot():
        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))")
        return Image.open(io.BytesIO(page.screenshot()))

    used = page.evaluate("currentApp.layoutName")
    base_img = shot()
    entries = page.evaluate("currentApp.byLayout[currentApp.layoutName].map(e => e.item.z)")
    fps = {}
    masks = {}
    for i, z in enumerate(entries):
        page.evaluate("i => { currentApp.byLayout[currentApp.layoutName][i].hidden = true; }", i)
        off = shot()
        page.evaluate("i => { currentApp.byLayout[currentApp.layoutName][i].hidden = false; }", i)
        box, mask = diff_box(base_img, off)
        masks[z] = mask
        if os.environ.get("SCENE_CHECK_DEBUG"):
            dbg = os.environ["SCENE_CHECK_DEBUG"]
            os.makedirs(dbg, exist_ok=True)
            base_img.save(os.path.join(dbg, f"{event['id']}-{name}-base.png"))
            off.save(os.path.join(dbg, f"{event['id']}-{name}-off-{z}.png"))
        fps[z] = [round(v / dpr, 1) for v in box] if box else None
    anim = {}
    for t in anim_frames:
        page.evaluate("t => currentApp.seek(t)", t)
        anim[t] = shot()
    ctx.close()
    return {"layoutUsed": used, "image": base_img, "plain": plain, "footprints": fps, "masks": masks, "anim": anim, "errors": errors, "dpr": dpr}


def load_mask(path):
    from PIL import Image
    return Image.open(path).convert("L") if os.path.exists(path) else None


def count(mask):
    return mask.histogram()[255] if mask is not None else 0


def coverage(mp, mv):
    """recall: share of the page's visible pixels of one Spine that the viewer's Spine also
    covers (the page may draw foreground over a Spine, so viewer-only pixels are not errors);
    extra: viewer pixels outside the page mask (reported)."""
    from PIL import ImageChops
    n = count(mp)
    if mp is None or n == 0:
        return {"pagePixels": 0, "recall": None, "extra": count(mv)}
    if mv is None:
        return {"pagePixels": n, "recall": 0.0, "extra": 0}
    mv = mv.resize(mp.size)
    both = count(ImageChops.multiply(mp, mv).point(lambda v: 255 if v else 0))
    extra = count(ImageChops.subtract(mv, mp))
    return {"pagePixels": n, "recall": both / n, "extra": extra}


def alignment(mp, mv, max_shift=24):
    """Geometry of one Spine, robust to page foreground (occlusion) and light effects that
    re-sample the scene (extra page pixels): the shift (dx, dy) within +-max_shift device px at
    which the viewer mask overlaps the page mask most, and the median distance from the viewer
    mask's edge pixels to the page mask's edge pixels."""
    import cv2
    import numpy as np
    a = (np.asarray(mp) > 0).astype(np.float32)
    b = (np.asarray(mv.resize(mp.size)) > 0).astype(np.float32)
    if a.sum() == 0 or b.sum() == 0:
        return None
    best, best_shift = -1.0, (0, 0)
    pad = max_shift
    A = np.pad(a, pad)
    for dy in range(-max_shift, max_shift + 1, 2):
        for dx in range(-max_shift, max_shift + 1, 2):
            v = float((A[pad + dy:pad + dy + b.shape[0], pad + dx:pad + dx + b.shape[1]] * b).sum())
            if v > best:
                best, best_shift = v, (dx, dy)
    # refine around the coarse optimum at 1 px
    cx, cy = best_shift
    for dy in range(cy - 2, cy + 3):
        for dx in range(cx - 2, cx + 3):
            if abs(dx) > max_shift or abs(dy) > max_shift:
                continue
            v = float((A[pad + dy:pad + dy + b.shape[0], pad + dx:pad + dx + b.shape[1]] * b).sum())
            if v > best or (v == best and abs(dx) + abs(dy) < abs(best_shift[0]) + abs(best_shift[1])):
                best, best_shift = v, (dx, dy)
    k = np.ones((3, 3), np.uint8)
    ea = cv2.morphologyEx((a * 255).astype(np.uint8), cv2.MORPH_GRADIENT, k) > 0
    eb = cv2.morphologyEx((b * 255).astype(np.uint8), cv2.MORPH_GRADIENT, k) > 0
    if not ea.any() or not eb.any():
        return {"shift": list(best_shift), "edgeMedian": None}
    dist = cv2.distanceTransform((~ea).astype(np.uint8), cv2.DIST_L2, 3)
    return {"shift": list(best_shift), "edgeMedian": float(np.median(dist[eb]))}


def colour_match(page_png, viewer_img, mask, thr=40, blur=1):
    """Share of the page's visible Spine pixels whose colour differs by more than `thr` (max
    channel) between the page and the viewer drawn over the page backdrop."""
    from PIL import Image, ImageChops
    if mask is None or not os.path.exists(page_png) or count(mask) == 0:
        return None
    from PIL import ImageFilter
    a = Image.open(page_png).convert("RGB")
    b = viewer_img.convert("RGB").resize(a.size)
    # interior only: edges are resampled differently (the page draws into a larger render
    # target and, on phones, rotates its canvas with CSS)
    mask = mask.filter(ImageFilter.MinFilter(5))
    # colour, not sub-pixel registration (alignment is checked separately)
    a = a.filter(ImageFilter.GaussianBlur(blur))
    b = b.filter(ImageFilter.GaussianBlur(blur))
    if count(mask) == 0:
        return None
    r, g, bl = ImageChops.difference(a, b).split()
    mx = ImageChops.lighter(ImageChops.lighter(r, g), bl)
    over = count(ImageChops.multiply(mx.point(lambda v: 255 if v > thr else 0), mask))
    return {"differing": over / count(mask), "pixels": count(mask)}


def side_by_side(page_png, viewer_img, items, fps, dpr, path, plain=None):
    from PIL import Image, ImageDraw
    left = Image.open(page_png).convert("RGB") if page_png and os.path.exists(page_png) else Image.new("RGB", viewer_img.size, (40, 0, 0))
    right = viewer_img.convert("RGB")
    w, h = left.size
    panels = 3 if plain is not None else 2
    out = Image.new("RGB", (w * panels + 12 * (panels - 1), h + 40), (20, 20, 20))
    out.paste(left, (0, 40))
    out.paste(right.resize((w, h)), (w + 12, 40))
    d = ImageDraw.Draw(out)
    d.text((8, 12), "official page (red: page footprints)", fill=(255, 120, 120))
    d.text((w + 20, 12), "viewer Spines over the page backdrop (green: viewer footprints, red: page)", fill=(120, 255, 120))
    if plain is not None:
        out.paste(plain.convert("RGB").resize((w, h)), (2 * (w + 12), 40))
        d.text((2 * (w + 12) + 8, 12), "viewer scene mode as shown", fill=(200, 200, 255))
    for it in items:
        p = it.get("footprint")
        v = fps.get(it["z"])
        if p:
            box = [p[0] * dpr, p[1] * dpr + 40, p[2] * dpr, p[3] * dpr + 40]
            d.rectangle(box, outline=(255, 60, 60), width=2)
            d.rectangle([box[0] + w + 12, box[1], box[2] + w + 12, box[3]], outline=(255, 60, 60), width=1)
        if v:
            d.rectangle([v[0] * dpr + w + 12, v[1] * dpr + 40, v[2] * dpr + w + 12, v[3] * dpr + 40], outline=(60, 255, 60), width=2)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    out.save(path)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("base", nargs="?")
    ap.add_argument("--root", default=REPO)
    ap.add_argument("--event", default="")
    ap.add_argument("--captures", default="scene-out", help="extractor output (page screenshots)")
    ap.add_argument("--compare", default="/workspace/genshin-spine/scene-compare")
    ap.add_argument("--report", default=None, help="report JSON (default CAPTURES/scene-check.json)")
    ap.add_argument("--prune", action="store_true")
    args = ap.parse_args(argv)
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as e:
        sys.stderr.write(f"genshin-scene-check: missing dependency ({e})\n")
        return 2
    root = os.path.abspath(args.root)
    cat_path = os.path.join(root, "data", "catalog.json")
    catalog = json.load(open(cat_path, encoding="utf-8"))
    ip = next(i for i in catalog["ips"] if i["id"] == "genshin")
    want = [x.strip() for x in args.event.split(",") if x.strip()]
    events = [e for e in ip["events"] if e.get("scene") and (not want or e["id"] in want)]
    if want and len(events) != len(want):
        sys.stderr.write("genshin-scene-check: some --event ids have no scene\n")
    httpd = None
    base = args.base
    if not base:
        httpd, base = serve(root)
    if not base.endswith("/"):
        base += "/"
    report = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--use-gl=angle", "--ignore-gpu-blocklist"])
        for ev in events:
            rec = {"event": ev["id"], "layouts": {}, "ok": True, "problems": []}
            for name, layout in ev["scene"]["layouts"].items():
                cap_dir = os.path.join(args.captures, ev["id"])
                frames = sorted(float(f[len(f"{name}-anim-"):-4]) for f in os.listdir(cap_dir)
                                if f.startswith(f"{name}-anim-") and f.endswith(".png")) if os.path.isdir(cap_dir) else []
                r = check_layout(browser, base, ev, name, layout, os.path.join(cap_dir, f"{name}-backdrop.png"), frames)
                items = layout["items"]
                page_png = os.path.join(cap_dir, f"{name}-page.png")
                ref_png = os.path.join(cap_dir, f"{name}-page-nofg.png")
                if not os.path.exists(ref_png):
                    ref_png = page_png
                per = []
                page_union = None
                for it in items:
                    p, v = it.get("footprint"), r["footprints"].get(it["z"])
                    mp = load_mask(os.path.join(cap_dir, f"{name}-mask-{it.get('uuid')}.png"))
                    mv = r["masks"].get(it["z"])
                    cov = coverage(mp, mv)
                    if mp is not None:
                        page_union = mp if page_union is None else ImageChops.lighter(page_union, mp)
                    al = None
                    ok = True
                    if cov["pagePixels"] >= MIN_MASK_PIXELS * r["dpr"] ** 2:
                        al = alignment(mp, mv) if mv is not None else None
                        tol = MAX_SHIFT * r["dpr"]
                        ok = bool(al) and abs(al["shift"][0]) <= tol and abs(al["shift"][1]) <= tol \
                            and al["edgeMedian"] is not None and al["edgeMedian"] <= MAX_EDGE_MEDIAN * r["dpr"]
                        if not ok:
                            rec["problems"].append(f"{name} {it['spine']} (z {it['z']}): " + (
                                f"best overlap at shift {al['shift']} device px, edge median {al['edgeMedian']}" if al else "viewer draws nothing"))
                    per.append({"z": it["z"], "spine": it["spine"], "page": p, "viewer": v, "iou": iou(p, v), **cov, "alignment": al, "ok": ok})
                colour = colour_match(ref_png, r["image"], page_union, blur=r["dpr"])
                if r["layoutUsed"] != name:
                    rec["problems"].append(f"{name}: viewer picked layout {r['layoutUsed']}")
                if r["errors"]:
                    rec["problems"].append(f"{name}: page errors {r['errors'][:2]}")
                if colour is not None and colour["differing"] > MAX_COLOUR_DIFFERING:
                    rec["problems"].append(f"{name}: {colour['differing']:.1%} of the page's Spine pixels differ in colour by > 40")
                visible = sum(x["pagePixels"] for x in per)
                if visible < MIN_MASK_PIXELS * r["dpr"] ** 2:
                    rec["problems"].append(f"{name}: the Spines are (almost) invisible on the page's first screen ({visible} device px)")
                    rec["invisible"] = True
                scene_iou = iou(union([x["page"] for x in per]), union([x["viewer"] for x in per]))
                # later animation frames: whole-scene Spine masks (frame vs backdrop) on both sides
                anim_res = []
                bd = os.path.join(cap_dir, f"{name}-backdrop.png")
                for t, vimg in sorted(r["anim"].items()):
                    ppng = os.path.join(cap_dir, f"{name}-anim-{t:g}.png")
                    if not (os.path.exists(ppng) and os.path.exists(bd)):
                        continue
                    from PIL import Image
                    bimg = Image.open(bd)
                    pm = diff_box(Image.open(ppng), bimg)[1]
                    vm = diff_box(vimg, bimg)[1]
                    al2 = alignment(pm, vm) if count(pm) else None
                    col2 = colour_match(ppng, vimg, pm, blur=r["dpr"]) if count(pm) else None
                    ok2 = al2 is not None and max(abs(al2["shift"][0]), abs(al2["shift"][1])) <= MAX_SHIFT * r["dpr"] \
                        and al2["edgeMedian"] is not None and al2["edgeMedian"] <= MAX_EDGE_MEDIAN * r["dpr"] \
                        and (col2 is None or col2["differing"] <= MAX_COLOUR_DIFFERING)
                    anim_res.append({"t": t, "alignment": al2, "colour": col2, "ok": ok2})
                    if not ok2:
                        rec["problems"].append(f"{name} +{t:g}s: animation frame differs (alignment {al2}, colour {col2 and round(col2['differing'], 4)})")
                aligned = [x["alignment"] for x in per if x["alignment"]]
                rec["layouts"][name] = {"sceneBoxIou": scene_iou, "items": per, "colour": colour, "animFrames": anim_res,
                                        "maxShift": max([max(abs(a["shift"][0]), abs(a["shift"][1])) / r["dpr"] for a in aligned], default=None),
                                        "maxEdgeMedian": max([a["edgeMedian"] / r["dpr"] for a in aligned if a["edgeMedian"] is not None], default=None)}
                side_by_side(os.path.join(args.captures, ev["id"], f"{name}-page.png"), r["image"], items, r["footprints"],
                             r["dpr"], os.path.join(args.compare, ev["id"], f"{name}-side-by-side.png"), r.get("plain"))
                L = rec["layouts"][name]
                print(f"{ev['id']} {name}: {len(items)} item(s), max shift {L['maxShift']} css px, "
                      f"max edge median {L['maxEdgeMedian'] if L['maxEdgeMedian'] is None else round(L['maxEdgeMedian'], 2)} css px, "
                      f"colour differing {colour and round(colour['differing'] * 100, 2)}%, box IoU {scene_iou and round(scene_iou, 3)}, "
                      f"anim frames {sum(1 for x in anim_res if x['ok'])}/{len(anim_res)} ok", flush=True)
            rec["ok"] = not rec["problems"]
            if rec["problems"]:
                print("  FAIL: " + "; ".join(rec["problems"][:6]), flush=True)
            report.append(rec)
        browser.close()
    if httpd:
        httpd.shutdown()
    rpath = args.report or os.path.join(args.captures, "scene-check.json")
    os.makedirs(os.path.dirname(os.path.abspath(rpath)), exist_ok=True)
    json.dump(report, open(rpath, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    failed = [r for r in report if not r["ok"]]
    print(f"{len(report) - len(failed)}/{len(report)} scene(s) passed; report {rpath}")
    if args.prune and failed:
        sk_path = os.path.join(root, "data", "genshin-scene-skipped.json")
        sk = json.load(open(sk_path, encoding="utf-8")) if os.path.exists(sk_path) else {"skipped": []}
        bad = {r["event"]: r for r in failed}
        entries = {s["event"]: s for s in sk.get("skipped", [])}
        for ev in ip["events"]:
            if ev["id"] in bad:
                ev.pop("scene", None)
                entries[ev["id"]] = {"event": ev["id"], "reason": "verification failed: " + "; ".join(bad[ev["id"]]["problems"][:4])}
        sk["skipped"] = sorted(entries.values(), key=lambda s: s["event"])
        sk["supported"] = sum(1 for e in ip["events"] if e.get("scene"))
        if not sk["supported"] and "scene" in (ip.get("modes") or []):
            ip["modes"] = [m for m in ip["modes"] if m != "scene"]
        open(cat_path, "w", encoding="utf-8").write(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n")
        open(sk_path, "w", encoding="utf-8").write(json.dumps(sk, ensure_ascii=False, indent=2) + "\n")
        print(f"pruned {len(failed)} scene(s)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
