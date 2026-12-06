#!/usr/bin/env python3
"""Character icons for IPs without official icons (Genshin Impact): a rendered face crop.

For every character of --ip (default genshin) that has no icon file yet (or all with
--force), this opens the character's first variant in the viewer (headless Chromium),
freezes the first frame, pins the camera on the face and saves a small square
lossy WebP (quality 82, 96x96 by default; icons only, never textures) to
assets/<ip>/characters/<id>/icon.webp, then sets `icon` in the catalog.

The face comes from framing-out/framing-report.json (scripts/compute-framing.py) when it
has one for that variant, else from the variant's `framing` (y is the face centre;
size ~ height * FACE_SCREEN). Run compute-framing first.

  python3 scripts/genshin-icons.py [--only id,id] [--force] [--size 96] [--crop 2.4]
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

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
FACE_SCREEN = 0.085  # keep in sync with scripts/compute-framing.py

PAGE_JS = r"""
window.__icon = {
  freeze() {
    const app = currentApp;
    const track = app.animationState.tracks[0];
    const pose = () => {
      app.skeleton.setToSetupPose();
      if (track) { track.trackTime = 0; app.animationState.apply(app.skeleton); }
      app.skeleton.updateWorldTransform((app.rt || spine).Physics ? (app.rt || spine).Physics.pose : undefined);
    };
    app.update = pose;
    pose();
  },
  pin(x, y, zoom) {
    currentApp.frameCamera = function () {};
    const cam = spineCanvas.renderer.camera;
    cam.position.x = x; cam.position.y = y; cam.zoom = zoom;
  },
};
"""


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--ip", default="genshin")
    ap.add_argument("--only", default="")
    ap.add_argument("--force", action="store_true", help="replace existing icons")
    ap.add_argument("--size", type=int, default=96, help="icon size in pixels")
    ap.add_argument("--crop", type=float, default=2.4, help="crop side in face heights")
    ap.add_argument("--report", default=os.path.join(REPO, "framing-out", "framing-report.json"))
    ap.add_argument("--face", action="append", default=[], metavar="ID=X,Y,SIZE", help="face override (world units)")
    args = ap.parse_args(argv)
    from PIL import Image
    from playwright.sync_api import sync_playwright

    catalog_path = os.path.join(REPO, "data", "catalog.json")
    catalog = json.load(open(catalog_path, encoding="utf-8"))
    ip = next((i for i in catalog["ips"] if i["id"] == args.ip), None)
    if not ip:
        sys.stderr.write(f"genshin-icons: no IP {args.ip}\n")
        return 2
    want = {x.strip() for x in args.only.split(",") if x.strip()}
    faces = {}
    if os.path.exists(args.report):
        for rec in json.load(open(args.report, encoding="utf-8")):
            if rec.get("face"):
                faces[rec["key"]] = rec["face"]
    overrides = {}
    for item in args.face:
        key, vals = item.split("=", 1)
        x, y, size = [float(t) for t in vals.split(",")]
        overrides[key] = {"x": x, "y": y, "size": size}

    handler = functools.partial(Quiet, directory=REPO)
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}/"
    px = args.size * 2
    changed = 0
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=[
            "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--renderer-process-limit=1"])
        for ch in ip["characters"]:
            if want and ch["id"] not in want:
                continue
            rel = f"assets/{ip['id']}/characters/{ch['id']}/icon.webp"
            dest = os.path.join(REPO, rel)
            if os.path.exists(dest) and not args.force and ch["id"] not in overrides:
                if ch.get("icon") != rel:
                    ch["icon"] = rel
                    changed += 1
                continue
            v = ch["variants"][0]
            fr = v.get("framing")
            face = overrides.get(ch["id"]) or faces.get(f"{ch['id']}__{v['id']}")
            if not face and fr:
                face = {"x": fr["x"], "y": fr["y"], "size": fr["height"] * FACE_SCREEN}
            if not face:
                print(f"skip {ch['id']}: no framing (run compute-framing.py first)")
                continue
            ctx = browser.new_context(viewport={"width": px, "height": px}, device_scale_factor=1)
            page = ctx.new_page()
            q = urllib.parse.urlencode({"ip": ip["id"], "character": ch["id"], "variant": v["id"]})
            page.goto(base + "index.html?" + q, wait_until="load", timeout=120000)
            page.wait_for_function("typeof currentApp !== 'undefined' && currentApp && currentApp.skeleton"
                                   " && currentApp.character.jsonUrl === %s" % json.dumps(v["skeleton"]), timeout=180000)
            page.add_script_tag(content=PAGE_JS)
            page.add_style_tag(content=".ui-overlay,#loading{display:none!important} html,body{background:transparent!important}")
            page.evaluate("window.__icon.freeze()")
            # Face slightly above the centre so a little of the shoulders shows.
            zoom = face["size"] * args.crop / px
            page.evaluate("([x,y,z]) => window.__icon.pin(x,y,z)", [face["x"], face["y"] - face["size"] * 0.25, zoom])
            page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
            png = page.screenshot(omit_background=True)
            ctx.close()
            im = Image.open(io.BytesIO(png)).convert("RGBA").resize((args.size, args.size), Image.LANCZOS)
            bg = Image.new("RGBA", im.size, (38, 44, 58, 255))
            bg.alpha_composite(im)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            bg.convert("RGB").save(dest, "WEBP", quality=82, method=6)
            print(f"icon {ch['id']}: {rel} ({os.path.getsize(dest)} bytes)")
            if ch.get("icon") != rel:
                ch["icon"] = rel
            changed += 1
        browser.close()
    httpd.shutdown()
    if changed:
        with open(catalog_path, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
