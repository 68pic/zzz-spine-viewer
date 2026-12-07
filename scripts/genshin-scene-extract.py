#!/usr/bin/env python3
"""Scene layouts of Genshin event pages: every Spine of the first screen, as the page shows it.

For each Genshin event with a page URL this opens the official page in headless Chromium
(desktop 1920x1080 and a phone 390x844 with a mobile user agent), waits until the set of
Spines the page draws is stable (the first screen after loading), freezes time and reads,
from the page's own three.js engine (scripts/genshin-scene-page.js):

  * every visible Spine mesh drawn in that frame (`createSpine` meshes, `userData.spineId`),
  * the affine map from its skeleton world coordinates to CSS pixels, through the page's
    camera(s) and composite passes (render targets shown on planes / full-screen masks),
  * the clip rectangle of those composite planes, the draw order (three.js sort per pass,
    composite planes first), skeleton x/y/scale, skin, colour alpha, material opacity,
  * every animation track (name, loop, time, timeScale) at that moment.

Nothing is tuned by hand: a value that cannot be read makes the event unsupported, with the
reason in data/genshin-scene-skipped.json. Pages that change screens or reveal content on
scroll are captured on their FIRST screen only (scene.notes says so).

It also measures each Spine's real on-screen footprint on the page (toggle that mesh off,
re-render the frozen frame, diff) for scripts/genshin-scene-check.py, and saves the page
screenshot. Output: data/catalog.json events[].scene, data/genshin-scene-skipped.json,
OUT/<event>/{desktop,mobile}.json + -page.png.

  python3 scripts/genshin-scene-extract.py [--event slug,...] [--layouts desktop,mobile] [--out scene-out]
                                           [--dry-run] [--keep]

Exit 0 when every selected event was handled (supported or recorded as skipped), 2 on a setup error.
"""
import argparse
import datetime
import io
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
PAGE_JS = os.path.join(HERE, "genshin-scene-page.js")

LAYOUTS = {
    "desktop": dict(viewport={"width": 1920, "height": 1080}, device_scale_factor=1),
    "mobile": dict(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True,
                   user_agent="Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
                              "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"),
}
ANIM_FRAMES = (0.5, 1.0)  # seconds after the captured moment, also compared by genshin-scene-check.py
MAX_AFFINE_ERROR = 1.0  # css px over the skeleton bounds: a Spine plane tilted against the camera is not a 2D affine map


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--root", default=REPO)
    ap.add_argument("--event", default="", help="comma list of event slugs (default: every Genshin event)")
    ap.add_argument("--layouts", default="desktop,mobile")
    ap.add_argument("--out", default="scene-out")
    ap.add_argument("--min-wait", type=float, default=10.0, help="seconds before the first stability poll")
    ap.add_argument("--max-wait", type=float, default=50.0)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--keep", action="store_true", help="keep scenes of events not selected (default with --event)")
    ap.add_argument("--no-footprints", action="store_true")
    ap.add_argument("--from-captures", action="store_true",
                    help="rebuild scenes from OUT/<event>/<layout>.json of an earlier run (no browser)")
    return ap.parse_args(argv)


def diff_box(a, b, thr=24):
    from PIL import ImageChops, ImageFilter
    r, g, bl = ImageChops.difference(a.convert("RGB"), b.convert("RGB")).split()
    d = ImageChops.lighter(ImageChops.lighter(r, g), bl).point(lambda v: 255 if v > thr else 0)  # max channel
    d = d.filter(ImageFilter.MinFilter(5)).filter(ImageFilter.MaxFilter(5))  # opening: drop specks
    return d.getbbox(), d


def capture(browser, url, layout, out_dir, args):
    from PIL import Image
    ctx = browser.new_context(**LAYOUTS[layout])
    page = ctx.new_page()
    page.add_init_script(open(PAGE_JS, encoding="utf-8").read())
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)[:200]))
    try:
        page.goto(url, wait_until="load", timeout=90000)
    except Exception as e:  # noqa: BLE001
        ctx.close()
        return {"error": f"page did not load: {str(e).splitlines()[0][:120]}"}
    # first screen: the set of drawn Spines is unchanged for 4 polls (1 s apart)
    page.wait_for_timeout(int(args.min_wait * 1000))
    last, stable, waited = None, 0, args.min_wait
    while waited < args.max_wait:
        st = page.evaluate("window.__sceneStatus()")
        key = json.dumps(st["drawn"])
        stable = stable + 1 if key == last and st["renders"] else 0
        last = key
        if stable >= 4:
            break
        page.wait_for_timeout(1000)
        waited += 1
    status = page.evaluate("window.__sceneStatus()")
    if not status.get("renderers"):
        ctx.close()
        return {"error": "no three.js renderer captured (page engine not recognised)"}
    # the cookie consent banner is a DOM overlay, not page content: hide it for the screenshots
    page.evaluate("""() => { for (const el of document.querySelectorAll('body *')) {
        if (el.children.length < 8 && /uses cookies/i.test(el.textContent || '')) {
          let x = el; while (x && x !== document.body && getComputedStyle(x).position !== 'fixed') x = x.parentElement;
          if (x && x !== document.body) x.style.setProperty('display', 'none', 'important');
        } } }""")
    page.evaluate("window.__freezeTime()")
    page.add_style_tag(content="*,*::before,*::after{animation-play-state:paused!important;transition:none!important}")
    page.evaluate("window.__sceneFreeze()")
    page.wait_for_timeout(600)
    data = page.evaluate("window.__sceneCapture()")
    data.update({"url": url, "layout": layout, "pageErrors": errors, "stableAfter": waited,
                 "capturedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")})
    dpr = LAYOUTS[layout]["device_scale_factor"]

    def shot():
        page.evaluate("window.__sceneReplay()")
        page.wait_for_timeout(60)
        return Image.open(io.BytesIO(page.screenshot()))

    if not data.get("error"):
        # the page as a visitor sees it (left panel of the side-by-side)
        shot().save(os.path.join(out_dir, f"{layout}-page.png"))
        # Non-Spine meshes the page draws OVER the Spines (light / shadow overlays, pedestal
        # fronts) are page art that scene mode does not show; they also tint the Spines (album:
        # main_light_a overlay blend of the scene, main_top_yy shadow). Masks, the colour
        # reference and the backdrop are taken with them hidden.
        data["foreground"] = page.evaluate("window.__sceneHideForeground()")
        data["procedural"] = page.evaluate("window.__sceneNeutralizeProcedural()")
        base = shot()
        base.save(os.path.join(out_dir, f"{layout}-page-nofg.png"))
        if not args.no_footprints:
            for it in data["items"]:
                page.evaluate("([i, v]) => window.__sceneSetVisible(i, v)", [it["index"], False])
                off = shot()
                page.evaluate("([i, v]) => window.__sceneSetVisible(i, v)", [it["index"], True])
                box, mask = diff_box(base, off)
                it["footprint"] = [round(v / dpr, 1) for v in box] if box else None
                if box:
                    mask.save(os.path.join(out_dir, f"{layout}-mask-{it['uuid']}.png"))
        # backdrop: the same frozen frame with every captured Spine hidden (genshin-scene-check
        # draws it behind the viewer's Spines so both sides blend over the same pixels)
        for it in data["items"]:
            page.evaluate("([i, v]) => window.__sceneSetVisible(i, v)", [it["index"], False])
        shot().save(os.path.join(out_dir, f"{layout}-backdrop.png"))
        for it in data["items"]:
            page.evaluate("([i, v]) => window.__sceneSetVisible(i, v)", [it["index"], True])
        # later frames of the official animation (foreground hidden, procedural layer off)
        data["animFrames"] = []
        done = 0.0
        for t in ANIM_FRAMES:
            page.evaluate("dt => window.__sceneAdvance(dt)", t - done)
            done = t
            shot().save(os.path.join(out_dir, f"{layout}-anim-{t:g}.png"))
            data["animFrames"].append(t)
    ctx.close()
    return data


def load_json(path, default):
    return json.load(open(path, encoding="utf-8")) if os.path.exists(path) else default


def model_index(root, event, skipped):
    by_set = {m["set"]: m for m in event["models"]}
    alias = {}
    for s in skipped.get("skipped", []):
        if s.get("event") != event["id"] or not s.get("set"):
            continue
        reason = s.get("reason", "")
        if reason.startswith("duplicate: byte-identical to "):
            target = reason[len("duplicate: byte-identical to "):].split(" in the same event")[0]
            alias[s["set"]] = target
    return by_set, alias


def skeleton_hash(root, model):
    try:
        return json.load(open(os.path.join(root, model["skeleton"]), encoding="utf-8")).get("skeleton", {}).get("hash")
    except Exception:  # noqa: BLE001
        return None


def build_layout(root, event, cap, skipped):
    """Layout for one capture, or (None, reason)."""
    if cap.get("error"):
        return None, cap["error"]
    by_set, alias = model_index(root, event, skipped)
    vw, vh = cap["viewport"]["width"], cap["viewport"]["height"]
    items, problems = [], []
    for it in cap["items"]:
        a, b, c, d, e, f = it["affine"]
        bx, by, bw, bh = it["bounds"]
        corners = [(bx, by), (bx + bw, by), (bx, by + bh), (bx + bw, by + bh)]
        xs = [a * x + c * y + e for x, y in corners]
        ys = [b * x + d * y + f for x, y in corners]
        on_screen = bw > 0 and bh > 0 and max(xs) > 0 and min(xs) < vw and max(ys) > 0 and min(ys) < vh
        if not on_screen:
            continue  # its bounds are entirely outside the viewport (a footprint there is a page side effect)
        if it["alpha"] * (it["opacity"] if isinstance(it["opacity"], (int, float)) else 1) <= 0 and not it.get("footprint"):
            continue  # fully transparent
        sid = it["id"]
        model = by_set.get(sid) or by_set.get(alias.get(sid, ""))
        if not model:
            why = next((x.get("reason") for x in skipped.get("skipped", []) if x.get("event") == event["id"] and x.get("set") == sid), None)
            problems.append(f"Spine `{sid}` is not in the catalog ({why or 'not in the extractor output for this event'})")
            continue
        h = skeleton_hash(root, model)
        if it["skeleton"].get("hash") and h and it["skeleton"]["hash"] != h:
            problems.append(f"Spine `{sid}`: page skeleton hash {it['skeleton']['hash']} != catalog {h}")
            continue
        if it.get("effects"):
            problems.append(f"Spine `{sid}`: page shader effect {', '.join(it['effects'])} (not reproduced)")
            continue
        if it["affineError"] > MAX_AFFINE_ERROR:
            problems.append(f"Spine `{sid}`: not a 2D affine projection (error {it['affineError']:.2f}px)")
            continue
        items.append({
            "model": model["id"],
            "spine": sid,
            "node": it.get("node"),
            "uuid": it.get("uuid"),
            "affine": it["affine"],
            "clip": it.get("clip"),
            "z": it["z"],
            "skeleton": {k: it["skeleton"][k] for k in ("x", "y", "scaleX", "scaleY")},
            "skin": it.get("skin"),
            "alpha": it["alpha"],
            "opacity": it["opacity"] if isinstance(it["opacity"], (int, float)) else 1,
            "timeScale": it.get("stateTimeScale") if it.get("stateTimeScale") is not None else 1,
            "tracks": [{k: t[k] for k in ("track", "animation", "loop", "time", "timeScale")} for t in it["tracks"]],
            "footprint": it.get("footprint"),
        })
    for s in cap.get("skipped", []):
        if s["why"] not in ("hidden", "scene not rendered this frame", "no skeleton"):
            problems.append(f"Spine `{s['id']}`: {s['why']}")
    if problems:
        return None, "; ".join(sorted(set(problems)))
    if not items:
        return None, "no Spine drawn on the first screen"
    for i, it in enumerate(sorted(items, key=lambda x: x["z"])):
        it["z"] = i
    return {"width": vw, "height": vh, "items": sorted(items, key=lambda x: x["z"]),
            "capture": {"url": cap["url"], "capturedAt": cap["capturedAt"], "passes": len(cap["passes"]),
                        "stableAfter": cap["stableAfter"], "notes": cap.get("notes", [])}}, None


def main(argv=None):
    args = parse_args(argv)
    try:
        from playwright.sync_api import sync_playwright
        import PIL  # noqa: F401
    except ImportError as e:
        sys.stderr.write(f"genshin-scene-extract: missing dependency ({e})\n")
        return 2
    root = os.path.abspath(args.root)
    cat_path = os.path.join(root, "data", "catalog.json")
    catalog = json.load(open(cat_path, encoding="utf-8"))
    ip = next((i for i in catalog["ips"] if i["id"] == "genshin"), None)
    if not ip:
        sys.stderr.write("genshin-scene-extract: no genshin IP\n")
        return 2
    skipped = load_json(os.path.join(root, "data", "genshin-skipped.json"), {})
    sk_path = os.path.join(root, "data", "genshin-scene-skipped.json")
    scene_skipped = load_json(sk_path, {"note": "", "skipped": []})
    want = [x.strip() for x in args.event.split(",") if x.strip()]
    events = [e for e in ip["events"] if not want or e["id"] in want]
    missing = [w for w in want if w not in {e["id"] for e in ip["events"]}]
    if missing:
        sys.stderr.write(f"genshin-scene-extract: unknown event(s): {', '.join(missing)}\n")
        return 2
    keep = args.keep or bool(want)
    layouts = [x.strip() for x in args.layouts.split(",") if x.strip()]
    results = {}
    with sync_playwright() as pw:
        browser = None if args.from_captures else pw.chromium.launch(args=["--use-gl=angle", "--ignore-gpu-blocklist"])
        for ev in events:
            out_dir = os.path.join(args.out, ev["id"])
            os.makedirs(out_dir, exist_ok=True)
            if not ev.get("url"):
                results[ev["id"]] = (None, "no page URL")
                continue
            built, reasons, caps = {}, {}, {}
            for lay in layouts:
                cap_path = os.path.join(out_dir, f"{lay}.json")
                if args.from_captures:
                    cap = load_json(cap_path, {"error": "no earlier capture"})
                else:
                    cap = capture(browser, ev["url"], lay, out_dir, args)
                    json.dump(cap, open(cap_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
                caps[lay] = cap
                layout, why = build_layout(root, ev, cap, skipped)
                if layout:
                    built[lay] = layout
                else:
                    reasons[lay] = why
            print(f"{ev['id']}: " + ", ".join(
                f"{lay} {len(built[lay]['items'])} item(s)" if lay in built else f"{lay} unsupported ({reasons[lay][:140]})"
                for lay in layouts), flush=True)
            if reasons:
                results[ev["id"]] = (None, "; ".join(f"{k}: {v}" for k, v in reasons.items()))
                continue
            notes = ["First screen only: the page's initial view after loading, before any click or scroll."]
            for lay, layout in built.items():
                for n in layout["capture"]["notes"]:
                    notes.append(f"{lay}: {n}")
                proc = sorted({x["id"] for x in caps[lay].get("procedural") or []} & {i["spine"] for i in layout["items"]})
                if proc:
                    notes.append(f"{lay}: the page also moves these Spines procedurally (engine `extra` / `extraSlot`: bone noise, slot blinking), which scene mode does not reproduce: {', '.join(proc)}")
                fg = sorted(set(caps[lay].get("foreground") or []))
                if fg:
                    notes.append(f"{lay}: page art drawn over the Spines is not shown (it also tints them on the page): {', '.join(fg[:12])}{' …' if len(fg) > 12 else ''}")
            scene = {
                "source": {
                    "url": ev["url"],
                    "method": "runtime read of the page's three.js scene (scripts/genshin-scene-extract.py, scripts/genshin-scene-page.js): "
                              "createSpine meshes, their cameras and composite passes",
                },
                "notes": notes,
                "layouts": built,
            }
            results[ev["id"]] = (scene, None)
    # write
    sk = {s["event"]: s for s in scene_skipped.get("skipped", [])} if keep else {}
    for ev in ip["events"]:
        if ev["id"] not in results:
            if not keep:
                ev.pop("scene", None)
            continue
        scene, why = results[ev["id"]]
        if scene:
            ev["scene"] = scene
            sk.pop(ev["id"], None)
        else:
            ev.pop("scene", None)
            sk[ev["id"]] = {"event": ev["id"], "reason": why}
    supported = [e["id"] for e in ip["events"] if e.get("scene")]
    report = {
        "note": "Generated by scripts/genshin-scene-extract.py (+ genshin-scene-check.py). Genshin events without "
                "scene mode and why. Supported scenes show the FIRST screen of the page only.",
        "supported": len(supported),
        "total": len(ip["events"]),
        "skipped": sorted(sk.values(), key=lambda s: s["event"]),
    }
    modes = ip.get("modes") or ["character", "event"]
    if supported and "scene" not in modes:
        ip["modes"] = modes + ["scene"]
    if args.dry_run:
        print(json.dumps({"supported": supported, "skipped": report["skipped"]}, ensure_ascii=False, indent=1))
        return 0
    json.dump(catalog, open(cat_path, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    open(cat_path, "a", encoding="utf-8").write("\n")
    json.dump(report, open(sk_path, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    open(sk_path, "a", encoding="utf-8").write("\n")
    print(f"scene mode: {len(supported)}/{len(ip['events'])} events; skipped list: {sk_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
