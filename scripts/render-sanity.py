#!/usr/bin/env python3
"""Render sanity check for Genshin models: finds models that draw parts far too large.

For every Genshin event model and character variant (or --only / --event) it

  1. data provenance (node scripts/genshin-provenance.mjs): the skeleton JSON must be the
     data the official event page embeds. `rescaled` / `differs` are broken data even when
     anim-check passes, because anim-check feeds the same JSON to both runtimes.
  2. opens the model in the viewer (headless Chromium), freezes the catalog animation at
     t = 0 (Physics.pose) with the skin the viewer picked, and measures every drawn
     region / mesh attachment in world space:
       a. bounds:  skeleton bounds at t = 0 vs the editor's setup-pose bounds stored in the
                   JSON (`skeleton.width/height`). Flag `oversized-bounds` when the drawn box
                   is more than BOUNDS_AREA x the editor's area and one side is more than
                   BOUNDS_SIDE x the editor's side.
       b. texel density: world units per texture pixel of each attachment (sqrt of world
                   area / texel area over its triangles). Atlas pages of one model share one
                   export scale, so a part drawn DENSITY_RATIO x the model's median density
                   that also covers at least DENSITY_MIN_SHARE of the drawn box is flagged
                   `oversized-attachment` (the 1/atlas-scale rewrite draws regions 5x).
       c. official render: the official page draws the same data with its own runtime;
                   step 1 proves the data is the page's and anim-check (--exact) proves the
                   pose and pixels match that runtime, so (1) + anim-check stand in for a
                   full-page screenshot comparison.
       d. skins:   the skin the viewer chose automatically, the default skin and the page
                   engine's fallback (`skins[1]` when its scene config names no skin) are
                   reported (info only: pages switch skins in their own code).
  3. writes render-sanity-out/render-sanity.json and .md, plus a contact sheet of the
     flagged models (viewer frame at t = 0).

Thresholds (module constants): BOUNDS_AREA 4, BOUNDS_SIDE 2, DENSITY_RATIO 3,
DENSITY_MIN_SHARE 0.15, ALPHA_MIN 0.02 (fainter attachments are ignored).

  python3 scripts/render-sanity.py [BASE] [--only ids] [--event slugs] [--src DIR] [--out DIR]
                                   [--no-render] [--no-sheet]

Exit 0 when nothing is flagged, 1 when some model is flagged, 2 on a setup error.
Needs Python Playwright (Chromium) and Pillow, plus Node.
"""
import argparse
import functools
import http.server
import json
import os
import subprocess
import sys
import threading
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)

BOUNDS_AREA = 4.0
BOUNDS_SIDE = 2.0
DENSITY_RATIO = 3.0
DENSITY_MIN_SHARE = 0.15
ALPHA_MIN = 0.02

PAGE_JS = r"""
window.__sanity = {
  measure(alphaMin) {
    const app = currentApp, rt = app.rt || spine, sk = app.skeleton;
    const track = app.animationState.tracks[0];
    const pose = () => {
      sk.setToSetupPose();
      if (track) { track.trackTime = 0; app.animationState.apply(sk); }
      sk.updateWorldTransform(rt.Physics ? rt.Physics.pose : undefined);
    };
    app.update = pose;
    pose();
    const parts = [];
    for (const slot of sk.drawOrder) {
      const a = slot.getAttachment();
      if (!a || !slot.bone.active) continue;
      const alpha = slot.color.a * sk.color.a * (a.color ? a.color.a : 1);
      let verts, tris, uvs, type;
      if (a instanceof rt.RegionAttachment) {
        verts = new Float32Array(8); a.computeWorldVertices(slot, verts, 0, 2);
        tris = [0, 1, 2, 2, 3, 0]; uvs = a.uvs; type = 'region';
      } else if (a instanceof rt.MeshAttachment) {
        verts = new Float32Array(a.worldVerticesLength);
        a.computeWorldVertices(slot, 0, a.worldVerticesLength, verts, 0, 2);
        tris = a.triangles; uvs = a.uvs; type = 'mesh';
      } else continue;
      // Texel area in atlas-page pixels (the page `size:`; UVs are relative to it).
      const page = a.region && a.region.page;
      const pw = page ? page.width : 0, ph = page ? page.height : 0;
      let wArea = 0, tArea = 0;
      for (let i = 0; i + 2 < tris.length; i += 3) {
        const p = tris[i] * 2, q = tris[i + 1] * 2, r = tris[i + 2] * 2;
        wArea += Math.abs((verts[q] - verts[p]) * (verts[r + 1] - verts[p + 1]) - (verts[r] - verts[p]) * (verts[q + 1] - verts[p + 1])) / 2;
        tArea += Math.abs((uvs[q] - uvs[p]) * pw * (uvs[r + 1] - uvs[p + 1]) * ph - (uvs[r] - uvs[p]) * pw * (uvs[q + 1] - uvs[p + 1]) * ph) / 2;
      }
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < verts.length; i += 2) {
        x0 = Math.min(x0, verts[i]); x1 = Math.max(x1, verts[i]);
        y0 = Math.min(y0, verts[i + 1]); y1 = Math.max(y1, verts[i + 1]);
      }
      parts.push({ slot: slot.data.name, name: a.name, type, alpha, wArea, tArea,
                   density: tArea > 0 ? Math.sqrt(wArea / tArea) : null, box: [x0, y0, x1, y1],
                   scale: a.scaleX !== undefined ? [a.scaleX, a.scaleY] : null });
    }
    const o = new rt.Vector2(), s = new rt.Vector2();
    sk.getBounds(o, s, []);
    const data = sk.data;
    const skins = (data.skins || []).map((k) => k.name);
    return {
      bounds: [o.x, o.y, s.x, s.y],
      header: [data.x, data.y, data.width, data.height],
      parts,
      skin: app.skinName || null, autoSkin: app.autoSkin || null, skins,
      animation: track ? track.animation.name : null,
      runtime: app.runtimeVersion || null,
    };
  },
};
"""

READY_JS = ("typeof currentApp !== 'undefined' && currentApp && currentApp.skeleton"
            " && currentApp.character.jsonUrl === %s")


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("base", nargs="?", help="viewer URL; omitted = serve --root on a local port")
    ap.add_argument("--root", default=REPO)
    ap.add_argument("--src", default="/workspace/genshin-spine/out", help="extractor output with <event>/bundle.js")
    ap.add_argument("--only", default="", help="comma list: <event>, <event>/<model>, <character>, <character>/<variant>")
    ap.add_argument("--event", default="", help="comma list of event slugs (their models and the variants using them)")
    ap.add_argument("--out", default="render-sanity-out")
    ap.add_argument("--no-render", action="store_true", help="provenance only")
    ap.add_argument("--no-sheet", action="store_true")
    return ap.parse_args(argv)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def serve(root):
    handler = functools.partial(QuietHandler, directory=root)
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, f"http://127.0.0.1:{httpd.server_address[1]}/"


def select_jobs(ip, only, events):
    want = [w.strip() for w in only.split(",") if w.strip()]
    evs = [e.strip() for e in events.split(",") if e.strip()]
    jobs, used = [], set()
    for ev in ip.get("events") or []:
        for m in ev["models"]:
            keys = [ev["id"], f"{ev['id']}/{m['id']}"]
            hit = [w for w in want if w in keys]
            if (want or evs) and not hit and ev["id"] not in evs:
                continue
            used.update(hit)
            jobs.append({"kind": "event", "key": f"{ev['id']}/{m['id']}", "event": ev["id"], "id": m["id"], "entry": m,
                         "query": {"ip": "genshin", "mode": "event", "event": ev["id"], "model": m["id"]}})
    for ch in ip.get("characters") or []:
        for v in ch["variants"]:
            keys = [ch["id"], f"{ch['id']}/{v['id']}"]
            hit = [w for w in want if w in keys]
            if (want or evs) and not hit and v.get("event") not in evs:
                continue
            used.update(hit)
            jobs.append({"kind": "character", "key": f"{ch['id']}/{v['id']}", "event": v.get("event"), "id": v["id"],
                         "entry": v, "query": {"ip": "genshin", "character": ch["id"], "variant": v["id"]}})
    return jobs, [w for w in want if w not in used]


def median(xs):
    xs = sorted(xs)
    n = len(xs)
    return None if not n else (xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2)


def analyse(m):
    """Flags for one measurement (see the module docstring)."""
    flags = []
    parts = [p for p in m["parts"] if p["alpha"] >= ALPHA_MIN and p["wArea"] > 0]
    bx, by, bw, bh = m["bounds"]
    hx, hy, hw, hh = m["header"]
    if hw and hh and bw > 0 and bh > 0:
        area_ratio = (bw * bh) / (hw * hh)
        side_ratio = max(bw / hw, bh / hh)
        if area_ratio > BOUNDS_AREA and side_ratio > BOUNDS_SIDE:
            flags.append({"class": "oversized-bounds",
                          "detail": f"drawn {bw:.0f}x{bh:.0f} vs editor {hw:.0f}x{hh:.0f} (area x{area_ratio:.1f})"})
    dens = [p["density"] for p in parts if p["density"]]
    med = median(dens)
    if med and parts:
        x0 = min(p["box"][0] for p in parts); y0 = min(p["box"][1] for p in parts)
        x1 = max(p["box"][2] for p in parts); y1 = max(p["box"][3] for p in parts)
        total = max((x1 - x0) * (y1 - y0), 1e-9)
        big = []
        for p in parts:
            if not p["density"] or p["density"] < DENSITY_RATIO * med:
                continue
            share = (p["box"][2] - p["box"][0]) * (p["box"][3] - p["box"][1]) / total
            if share >= DENSITY_MIN_SHARE:
                big.append(f"{p['slot']}/{p['name']} {p['type']} x{p['density'] / med:.1f} density, {share:.0%} of box"
                           + (f", scale {p['scale'][0]:g}/{p['scale'][1]:g}" if p.get("scale") else ""))
        if big:
            flags.append({"class": "oversized-attachment", "detail": "; ".join(big[:6]) + (f" (+{len(big) - 6})" if len(big) > 6 else "")})
    return flags, med


def main(argv=None):
    args = parse_args(argv)
    root = os.path.abspath(args.root)
    catalog = json.load(open(os.path.join(root, "data", "catalog.json"), encoding="utf-8"))
    ip = next((i for i in catalog["ips"] if i["id"] == "genshin"), None)
    if not ip:
        sys.stderr.write("render-sanity: no genshin IP\n")
        return 2
    jobs, missing = select_jobs(ip, args.only, args.event)
    if missing:
        sys.stderr.write(f"render-sanity: not in catalog: {', '.join(missing)}\n")
        return 2
    os.makedirs(args.out, exist_ok=True)

    # 1. provenance (event models; variants share their files)
    try:
        res = subprocess.run(["node", os.path.join(HERE, "genshin-provenance.mjs"), "--root", root, "--src", args.src, "--json"],
                             capture_output=True, text=True, check=False)
        prov = {r["skeleton"]: r for r in json.loads(res.stdout)["results"]}
    except Exception as e:  # noqa: BLE001
        sys.stderr.write(f"render-sanity: provenance failed: {e}\n")
        return 2

    results = []
    for j in jobs:
        p = prov.get(j["entry"]["skeleton"], {"status": "unverified", "reason": "not an event model file"})
        rec = {"key": j["key"], "kind": j["kind"], "event": j["event"], "skeleton": j["entry"]["skeleton"],
               "provenance": p["status"], "flags": []}
        if p["status"] in ("rescaled", "differs"):
            rec["flags"].append({"class": f"data-{p['status']}", "detail": p.get("reason", "")})
        results.append((j, rec))

    if not args.no_render:
        try:
            from playwright.sync_api import sync_playwright
        except ImportError as e:
            sys.stderr.write(f"render-sanity: missing dependency ({e})\n")
            return 2
        httpd = None
        base = args.base
        if not base:
            httpd, base = serve(root)
        if not base.endswith("/"):
            base += "/"
        frames = os.path.join(args.out, "frames")
        os.makedirs(frames, exist_ok=True)
        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            page = browser.new_page(viewport={"width": 390, "height": 844})
            page.add_init_script("window.__sanityErrors = []; window.addEventListener('error', e => window.__sanityErrors.push(String(e.message)));")
            for n, (j, rec) in enumerate(results, 1):
                try:
                    page.goto(base + "index.html?" + urllib.parse.urlencode(j["query"]), wait_until="load", timeout=120000)
                    page.wait_for_function(READY_JS % json.dumps(j["entry"]["skeleton"]), timeout=180000)
                    page.add_script_tag(content=PAGE_JS)
                    m = page.evaluate("a => window.__sanity.measure(a)", ALPHA_MIN)
                    flags, med = analyse(m)
                    rec["flags"] += flags
                    rec.update({"bounds": [round(x, 1) for x in m["bounds"]], "editorBounds": m["header"],
                                "medianDensity": med, "skin": m["skin"], "autoSkin": m["autoSkin"],
                                "skins": m["skins"], "animation": m["animation"], "runtime": m["runtime"]})
                    if len(m["skins"]) > 1:
                        fallback = m["skins"][1]
                        rec["skinInfo"] = {"viewer": m["skin"], "pageFallback": fallback, "same": m["skin"] == fallback}
                    if rec["flags"]:
                        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                        shot = os.path.join(frames, j["key"].replace("/", "__") + ".png")
                        page.screenshot(path=shot)
                        rec["frame"] = shot
                except Exception as e:  # noqa: BLE001
                    rec["flags"].append({"class": "load-error", "detail": str(e).splitlines()[0][:200]})
                if n % 50 == 0:
                    sys.stderr.write(f"render-sanity: {n}/{len(results)}\n")
            browser.close()
        if httpd:
            httpd.shutdown()

    out = [rec for _, rec in results]
    # Flags reviewed by eye (data matches the page, drawn the same there): reported, not failing.
    reviewed_path = os.path.join(root, "data", "render-sanity-reviewed.json")
    reviewed = set()
    if os.path.exists(reviewed_path):
        for item in json.load(open(reviewed_path, encoding="utf-8")).get("reviewed", []):
            reviewed.add((item["key"], item["class"]))
    for r in out:
        for f in r["flags"]:
            # character variants share their event model's files: match on either key
            ev_key = f"{r['event']}/{r['skeleton'].split('/')[-2]}" if r.get("event") else None
            f["reviewed"] = (r["key"], f["class"]) in reviewed or (ev_key, f["class"]) in reviewed
        r["reviewedOnly"] = bool(r["flags"]) and all(f["reviewed"] for f in r["flags"])
    flagged = [r for r in out if r["flags"] and not r["reviewedOnly"]]
    reviewed_hits = [r for r in out if r["reviewedOnly"]]
    classes = {}
    for r in flagged:
        for f in r["flags"]:
            classes[f["class"]] = classes.get(f["class"], 0) + 1
    skin_diff = [r for r in out if r.get("skinInfo") and not r["skinInfo"]["same"]]
    summary = {"checked": len(out), "flagged": len(flagged), "classes": classes, "reviewed": len(reviewed_hits),
               "skinDiffersFromPageFallback": len(skin_diff),
               "thresholds": {"BOUNDS_AREA": BOUNDS_AREA, "BOUNDS_SIDE": BOUNDS_SIDE, "DENSITY_RATIO": DENSITY_RATIO,
                              "DENSITY_MIN_SHARE": DENSITY_MIN_SHARE, "ALPHA_MIN": ALPHA_MIN}}
    with open(os.path.join(args.out, "render-sanity.json"), "w", encoding="utf-8") as f:
        json.dump({"summary": summary, "results": out}, f, ensure_ascii=False, indent=1)
    lines = ["# render-sanity", "", f"{len(out)} checked, {len(flagged)} flagged: {classes or 'none'}"
             f" ({len(reviewed_hits)} more flagged but reviewed, data/render-sanity-reviewed.json)",
             f"skin chosen by the viewer differs from the page engine's skins[1] fallback (info): {len(skin_diff)}", ""]
    for r in flagged:
        for fl in r["flags"]:
            lines.append(f"- `{r['key']}` **{fl['class']}**: {fl['detail']}")
    if reviewed_hits:
        lines += ["", "Reviewed (not failing):"]
        for r in reviewed_hits:
            for fl in r["flags"]:
                lines.append(f"- `{r['key']}` {fl['class']}: {fl['detail']}")
    open(os.path.join(args.out, "render-sanity.md"), "w", encoding="utf-8").write("\n".join(lines) + "\n")
    print("\n".join(lines[:3]))
    for r in flagged[:60]:
        print(f"  {r['key']}: " + "; ".join(f"{f['class']}: {f['detail']}" for f in r["flags"]))

    if (flagged or reviewed_hits) and not args.no_render and not args.no_sheet:
        try:
            from PIL import Image, ImageDraw
            shots = [r for r in flagged + reviewed_hits if r.get("frame")][:120]
            if shots:
                w, h, cols = 195, 422 + 18, 10
                sheet = Image.new("RGB", (w * min(cols, len(shots)), h * ((len(shots) + cols - 1) // cols)), (16, 16, 16))
                d = ImageDraw.Draw(sheet)
                for i, r in enumerate(shots):
                    im = Image.open(r["frame"]).convert("RGB").resize((w, 422))
                    x, y = (i % cols) * w, (i // cols) * h
                    sheet.paste(im, (x, y + 18))
                    d.text((x + 3, y + 3), r["key"][-34:], fill=(255, 200, 80))
                path = os.path.join(args.out, "contact-flagged.png")
                sheet.save(path)
                print(f"contact sheet: {path}")
        except Exception as e:  # noqa: BLE001
            sys.stderr.write(f"render-sanity: sheet failed: {e}\n")
    return 1 if flagged else 0


if __name__ == "__main__":
    sys.exit(main())
