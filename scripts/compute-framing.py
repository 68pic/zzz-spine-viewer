#!/usr/bin/env python3
"""Per-variant camera framing for the viewer, from an offline face detection.

For every catalog variant (or the ones picked with --only / --ip) this opens
index.html?ip=&character=&variant= in headless Chromium, freezes the catalog
animation at its first frame, renders the whole skeleton on a transparent
canvas, and runs a local anime face detector (OpenCV + nagadomi's
lbpcascade_animeface, downloaded from a pinned commit and sha256-checked into
.cache/). From the face box and the drawn silhouette it computes

  "framing": {"x": .., "y": .., "height": .., "width": .., "source": "face"}

in skeleton (world) units, independent of the viewport:

  x, y    face centre (x pulled halfway to the body centre). The viewer puts it
          at the horizontal centre of the stage and FACE_ANCHOR (0.28) of the
          framed height from the top.
  height  world height the stage shows: face height / FACE_SCREEN, grown so the
          feet stay visible when they are at most FEET_FIT face heights down.
          The face is the same fraction of the screen for every character.
  width   body width (BODY_MASS quantiles of the drawn mass below the face);
          narrow screens zoom out until it fits (capped in js/app.js).

A face candidate counts only when it lies in the upper part of the silhouette
and the lowest drawn pixel is FEET_MIN..FEET_MAX face heights below it. With
no plausible candidate the upper half is re-rendered at full resolution and
searched again; then the framing is guessed from the silhouette
("source": "auto"). --manual-face id=X,Y,SIZE stores a hand-placed face
("source": "manual"); manual framings are kept unless --force. Finally it
takes a desktop (1920x1080) and a mobile (390x844 @3x) screenshot of every
selected variant through the real viewer and writes contact sheets
(OUT/<prefix>-{analysis,desktop,mobile}.png).

Usage (repo root):
  python3 scripts/compute-framing.py --only <character-id>[,<id>/<variant>]
  python3 scripts/compute-framing.py --dry-run           # print, write nothing to the catalog
  python3 scripts/compute-framing.py --shots-only        # only screenshots + contact sheets
  python3 scripts/compute-framing.py --force             # also recompute source:"manual"
  python3 scripts/compute-framing.py --only aria --manual-face aria=-487,3806,578

Needs Python Playwright (Chromium), Pillow, numpy and opencv-python-headless<5
(OpenCV 5 dropped the cascade classifier).
Exit code: 0 ok, 1 some variant had no face (framing fell back to "auto";
check its shots and hand-tune it if needed), 2 setup error.
"""
import argparse
import functools
import hashlib
import http.server
import json
import os
import sys
import threading
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)

CASCADE_URL = ("https://raw.githubusercontent.com/nagadomi/lbpcascade_animeface/"
               "4433ab1ae1166ea75acfe99eb0f18709dac329a0/lbpcascade_animeface.xml")
CASCADE_SHA256 = "9376d30ac38db6bda2a68b88b3b76bbd7e6aa33af47f7f5c76bc88ca75f1ce30"

# Keep in sync with FRAMING_* in js/app.js.
FACE_ANCHOR = 0.28        # face centre, fraction of the framed height from its top
FACE_SCREEN = 0.085       # face box height / framed height
FEET_FIT = 9.6            # grow the framed height to show feet up to this many face heights below the face
FEET_MIN, FEET_MAX = 4.0, 11.0  # plausible face-centre-to-lowest-pixel distance, in face heights

# Per-IP profile (`ips[].framingProfile`). "fullbody" (default, ZZZ): the rules above.
# "fit" (Genshin: chibis, busts, emotes and full bodies mixed): any face in the upper half of
# the silhouette counts, and the framed height is the smallest one that keeps the whole
# silhouette visible with the face at FACE_ANCHOR (so face sizes differ between models).
PROFILES = {
    "fullbody": {"feet": (FEET_MIN, FEET_MAX), "upper": 0.45, "fit": False, "minRank": None},
    "fit": {"feet": (0.3, FEET_MAX), "upper": 0.8, "fit": True, "minRank": 0.8},
}
PROFILE = PROFILES["fullbody"]
FIT_MARGIN = 1.06
BODY_MASS = (0.08, 0.92)  # drawn-mass quantiles (from the face down) that define the body width
ANALYSIS_PX = 1600        # longest side of the analysis render

# name: (css width, css height, devicePixelRatio). 390x844 is an iPhone 12-15 at DPR 3.
VIEWPORTS = {"desktop": (1920, 1080, 1), "mobile": (390, 844, 3)}


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("base", nargs="?", help="viewer URL; omitted = serve --root on a local port")
    ap.add_argument("--root", default=REPO, help="repo root served when BASE is omitted (default: this repo)")
    ap.add_argument("--catalog", default=None, help="catalog to update (default: ROOT/data/catalog.json)")
    ap.add_argument("--only", default="", help="comma list of character ids or character/variant")
    ap.add_argument("--ip", default="", help="only this IP id")
    ap.add_argument("--dry-run", action="store_true", help="compute and print, do not write the catalog")
    ap.add_argument("--force", action="store_true", help='also overwrite framings with "source": "manual"')
    ap.add_argument("--shots-only", action="store_true", help="skip detection; only screenshots and contact sheets")
    ap.add_argument("--no-shots", action="store_true", help="skip the desktop/mobile screenshots")
    ap.add_argument("--viewports", default="desktop,mobile", help="screenshot viewports (desktop,mobile)")
    ap.add_argument("--out", default="framing-out", help="analysis images, shots and sheets (default: framing-out)")
    ap.add_argument("--sheet-prefix", default="contact", help="contact sheet name prefix (OUT/<prefix>-desktop.png)")
    ap.add_argument("--manual-face", action="append", default=[], metavar="ID[/VARIANT]=X,Y,SIZE",
                    help='hand-placed face centre and height in world units; stored as "source": "manual" '
                         "(repeatable; read the coordinates off OUT/<prefix>-analysis.png / framing-report.json)")
    ap.add_argument("--events", action="store_true",
                    help="event models (ips[].events[].models) instead of characters: whole-skeleton bounds "
                         "framing (source \"bounds\") for non-character models; --only takes event ids or event/model")
    ap.add_argument("--event-sample", type=int, default=0, metavar="N",
                    help="with --events --shots-only: shoot only N models spread over the selected events")
    ap.add_argument("--cascade", help="lbpcascade_animeface.xml (default: download the pinned copy into .cache/)")
    return ap.parse_args(argv)


def serve(root):
    handler = functools.partial(QuietHandler, directory=root)
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, f"http://127.0.0.1:{httpd.server_address[1]}/"


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def cascade_path(path):
    if path:
        return path
    dest = os.path.join(REPO, ".cache", "animeface", "lbpcascade_animeface.xml")
    if os.path.exists(dest):
        data = open(dest, "rb").read()
    else:
        with urllib.request.urlopen(CASCADE_URL, timeout=60) as r:
            data = r.read()
    if hashlib.sha256(data).hexdigest() != CASCADE_SHA256:
        raise SystemExit(f"compute-framing: {CASCADE_URL} sha256 changed; review it before updating the pin")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    if not os.path.exists(dest):
        open(dest, "wb").write(data)
    return dest


def event_entry(ev):
    """Pseudo character for an event model job (index.html?mode=event&event=&model=)."""
    return {"id": "event-" + ev["id"], "_event": ev["id"]}


def select_event_jobs(catalog, only, ip_filter, sample=0):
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
                jobs.append((ip, event_entry(ev), m))
    if sample and len(jobs) > sample:
        step = len(jobs) / sample
        jobs = [jobs[int(i * step)] for i in range(sample)]
    return jobs, [w for w in want if w not in used]


def select_jobs(catalog, only, ip_filter):
    want = [x.strip() for x in only.split(",") if x.strip()]
    jobs, used = [], set()
    for ip in catalog["ips"]:
        if ip_filter and ip["id"] != ip_filter:
            continue
        for ch in ip["characters"]:
            for v in ch.get("variants") or ch.get("sets") or []:
                hit = None
                for w in want:
                    if w == ch["id"] or w == f"{ch['id']}/{v['id']}":
                        hit = w
                if want and not hit:
                    continue
                used.add(hit)
                jobs.append((ip, ch, v))
    return jobs, [w for w in want if w not in used]


# In-page helpers. `currentApp` is the viewer's CharacterApp.
PAGE_JS = r"""
window.__framing = {
  // Freeze the viewer at the first frame of its animation (Physics.pose: no simulation).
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
    return { animation: track ? track.animation.name : null };
  },
  bounds() {
    const rt = currentApp.rt || spine, o = new rt.Vector2(), s = new rt.Vector2();
    currentApp.skeleton.getBounds(o, s, []);
    return { x: o.x, y: o.y, w: s.x, h: s.y };
  },
  // Union of the skeleton bounds over `n` evenly spaced frames of the catalog animation.
  animBounds(n) {
    const app = currentApp;
    const track = app.animationState.tracks[0];
    const dur = track ? track.animation.duration : 0;
    const rt = currentApp.rt || spine, o = new rt.Vector2(), s = new rt.Vector2();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i <= n; i++) {
      app.skeleton.setToSetupPose();
      if (track) { track.trackTime = dur * i / n; app.animationState.apply(app.skeleton); }
      app.skeleton.updateWorldTransform((app.rt || spine).Physics ? (app.rt || spine).Physics.pose : undefined);
      app.skeleton.getBounds(o, s, []);
      if (![o.x, o.y, s.x, s.y].every(Number.isFinite) || s.x <= 0 || s.y <= 0) continue;
      x0 = Math.min(x0, o.x); y0 = Math.min(y0, o.y); x1 = Math.max(x1, o.x + s.x); y1 = Math.max(y1, o.y + s.y);
    }
    if (track) { track.trackTime = 0; }
    return Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0, duration: dur } : null;
  },
  // Pin the camera: world (x, y) at the canvas centre, `zoom` world units per canvas pixel.
  pin(x, y, zoom) {
    const app = currentApp;
    app.frameCamera = function () {};
    const cam = spineCanvas.renderer.camera;
    cam.position.x = x; cam.position.y = y; cam.zoom = zoom;
  },
};
"""

READY_JS = ("typeof currentApp !== 'undefined' && currentApp && currentApp.skeleton"
            " && currentApp.character.jsonUrl === %s"
            " && Array.from(document.images).every(i => i.complete)")


def entry_query(ip_id, ch, v):
    if ch.get("_event"):
        return urllib.parse.urlencode({"ip": ip_id, "mode": "event", "event": ch["_event"], "model": v["id"]})
    return urllib.parse.urlencode({"ip": ip_id, "character": ch["id"], "variant": v["id"]})


def open_variant(page, base, ip_id, ch, v, errors):
    page.on("pageerror", lambda e: errors.append(str(e)))
    q = entry_query(ip_id, ch, v)
    page.goto(base + "index.html?" + q, wait_until="load", timeout=120000)
    page.wait_for_function(READY_JS % json.dumps(v["skeleton"]), timeout=180000)
    page.add_script_tag(content=PAGE_JS)
    page.evaluate("window.__framing.freeze()")


def two_frames(page):
    page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")


# ---------------------------------------------------------------- analysis

def analyse(browser, base, ip_id, ch, v, detector, out_dir):
    """Render the frozen first frame on a transparent canvas; return measurements in world units."""
    import numpy as np
    from PIL import Image

    key = f"{ch['id']}__{v['id']}"
    errors = []
    # Probe the bounds with a small page, then render at a size that matches their aspect.
    ctx = browser.new_context(viewport={"width": 400, "height": 400}, device_scale_factor=1)
    page = ctx.new_page()
    open_variant(page, base, ip_id, ch, v, errors)
    b = page.evaluate("window.__framing.bounds()")
    ctx.close()
    margin = 1.04
    bw, bh = max(b["w"], 1.0) * margin, max(b["h"], 1.0) * margin
    scale = ANALYSIS_PX / max(bw, bh)
    W, H = max(64, int(round(bw * scale))), max(64, int(round(bh * scale)))
    zoom = 1.0 / scale
    cx, cy = b["x"] + b["w"] / 2, b["y"] + b["h"] / 2

    png = os.path.join(out_dir, f"{key}__analysis.png")
    render(browser, base, ip_id, ch, v, errors, cx, cy, zoom, W, H, png)
    rgba = np.asarray(Image.open(png).convert("RGBA")).astype(np.float32)
    H, W = rgba.shape[:2]
    alpha = rgba[..., 3] / 255.0

    def to_world(px, py):
        return cx + (px - W / 2) * zoom, cy - (py - H / 2) * zoom

    solid = alpha > 0.5
    rows = np.where(solid.any(axis=1))[0]
    cols = np.where(solid.any(axis=0))[0]
    if not len(rows):
        return {"key": key, "errors": errors + ["nothing drawn"], "bounds": b}
    sil = {"top": int(rows[0]), "bottom": int(rows[-1]), "left": int(cols[0]), "right": int(cols[-1])}

    rec = {
        "key": key, "errors": errors, "bounds": b, "zoom": zoom, "size": [W, H], "center": [cx, cy],
        "silhouette_px": sil, "analysis": png,
    }
    top = to_world(0, sil["top"])[1]
    bottom = to_world(0, sil["bottom"])[1]
    rec["silhouette"] = {"top": top, "bottom": bottom,
                         "left": to_world(sil["left"], 0)[0], "right": to_world(sil["right"], 0)[0]}
    rec["_solid"] = solid
    candidates = detector.detect(rgba, solid) if detector else []
    for c in candidates:
        c["pass"] = 1
    if detector and not any(plausible(c, sil, zoom, bottom, to_world) for c in candidates):
        # Pass 2: the face may be too small in the whole-bounds render (wings, effects,
        # long props). Render the upper part of the silhouette at full resolution.
        sh = (sil["bottom"] - sil["top"]) * 0.5
        sw = sil["right"] - sil["left"]
        x0, y0 = sil["left"], sil["top"]
        z2 = zoom * max(sw, sh) / ANALYSIS_PX
        W2, H2 = max(64, int(round(sw * zoom / z2))), max(64, int(round(sh * zoom / z2)))
        c2x, c2y = to_world(x0 + sw / 2, y0 + sh / 2)
        png2 = os.path.join(out_dir, f"{key}__analysis-top.png")
        render(browser, base, ip_id, ch, v, errors, c2x, c2y, z2, W2, H2, png2)
        rgba2 = np.asarray(Image.open(png2).convert("RGBA")).astype(np.float32)
        H2, W2 = rgba2.shape[:2]
        k = z2 / zoom  # pass-2 pixel -> pass-1 pixel
        for c in detector.detect(rgba2, rgba2[..., 3] > 127):
            bx, by, bw, bh = c["box"]
            c["box"] = [int(round(x0 + (sw - W2 * k) / 2 + bx * k)), int(round(y0 + (sh - H2 * k) / 2 + by * k)),
                        max(1, int(round(bw * k))), max(1, int(round(bh * k)))]
            c["pass"] = 2
            candidates.append(c)
        candidates.sort(key=lambda c: -c["rank"])
    for c in candidates:
        fx, fy, fw, fh = c["box"]
        wx, wy = to_world(fx + fw / 2, fy + fh / 2)
        c["world"] = {"x": wx, "y": wy, "size": fh * zoom}
        c["feetFaces"] = (wy - bottom) / (fh * zoom)
        c["upper"] = (fy + fh / 2 - sil["top"]) / max(1, sil["bottom"] - sil["top"])
        c["plausible"] = plausible(c, sil, zoom, bottom, to_world)
    good = [c for c in candidates if c["plausible"]]
    if good:
        rec["face"] = dict(good[0]["world"], score=good[0]["rank"])
        candidates.remove(good[0])
        candidates.insert(0, good[0])
    rec["faces_px"] = [{k: c[k] for k in ("box", "rank", "feetFaces", "upper", "plausible", "pass")}
                       for c in candidates[:6]]
    return rec


def render(browser, base, ip_id, ch, v, errors, cx, cy, zoom, W, H, png):
    """Frozen first frame, world (cx, cy) at the centre, `zoom` world units per pixel, transparent."""
    ctx = browser.new_context(viewport={"width": W, "height": H}, device_scale_factor=1)
    page = ctx.new_page()
    open_variant(page, base, ip_id, ch, v, errors)
    page.add_style_tag(content=".ui-overlay,#loading{display:none!important} html,body{background:transparent!important}")
    page.evaluate("([x,y,z]) => window.__framing.pin(x,y,z)", [cx, cy, zoom])
    two_frames(page)
    page.screenshot(path=png, omit_background=True)
    ctx.close()


def plausible(c, sil, zoom, bottom, to_world):
    """A face candidate is plausible when it sits in the upper part of the drawn silhouette
    and the lowest drawn pixel is FEET_MIN..FEET_MAX face heights below it."""
    fx, fy, fw, fh = c["box"]
    wy = to_world(fx + fw / 2, fy + fh / 2)[1]
    feet = (wy - bottom) / (fh * zoom)
    upper = (fy + fh / 2 - sil["top"]) / max(1, sil["bottom"] - sil["top"])
    lo, hi = PROFILE["feet"]
    if PROFILE["minRank"] is not None and c.get("rank", 0) < PROFILE["minRank"]:
        return False
    return lo <= feet <= hi and upper <= PROFILE["upper"]


def body_extent(rec, face):
    """World x range holding most of the drawn mass from the face down (props far out are dropped)."""
    import numpy as np
    solid = rec["_solid"]
    H, W = solid.shape
    cx, cy = rec["center"]
    z = rec["zoom"]
    row = int(np.clip(H / 2 - (face["y"] + face["size"] * 0.6 - cy) / z, 0, H - 1))
    mass = solid[row:].sum(axis=0).astype(np.float64)
    if mass.sum() <= 0:
        mass = solid.sum(axis=0).astype(np.float64)
    cdf = np.cumsum(mass) / mass.sum()
    lo, hi = int(np.searchsorted(cdf, BODY_MASS[0])), int(np.searchsorted(cdf, BODY_MASS[1]))
    return cx + (lo - W / 2) * z, cx + (hi - W / 2) * z


def guess_face(rec):
    """No detection: assume an upright figure whose face is just under the top of the silhouette."""
    sil = rec["silhouette"]
    size = (sil["top"] - sil["bottom"]) / 9.0
    return {"x": (sil["left"] + sil["right"]) / 2, "y": sil["top"] - 1.3 * size, "size": size}


class Detector:
    def __init__(self, cascade):
        import cv2
        self.cv2 = cv2
        if not hasattr(cv2, "CascadeClassifier"):
            raise SystemExit(f"compute-framing: OpenCV {cv2.__version__} has no CascadeClassifier; "
                             "install opencv-python-headless<5")
        self.cc = cv2.CascadeClassifier(cascade)
        if self.cc.empty():
            raise SystemExit(f"compute-framing: could not load cascade {cascade}")

    def detect(self, rgba, solid):
        """Faces as [{"box": [x, y, w, h], "score": s}] best first (analysis pixels)."""
        import numpy as np
        cv2 = self.cv2
        H, W = solid.shape
        found = []
        a = rgba[..., 3:4] / 255.0
        for bg in (255.0, 0.0, 128.0):
            rgb = rgba[..., :3] * a + bg * (1 - a)
            gray = cv2.cvtColor(rgb.astype(np.uint8), cv2.COLOR_RGB2GRAY)
            gray = cv2.equalizeHist(gray)
            mn = max(24, int(min(W, H) * 0.02))
            boxes, _, weights = self.cc.detectMultiScale3(
                gray, scaleFactor=1.05, minNeighbors=4, minSize=(mn, mn), outputRejectLevels=True)
            for box, w in zip(list(boxes), list(np.ravel(weights)) if len(boxes) else []):
                x, y, bw, bh = [int(t) for t in box]
                inside = float(solid[y:y + bh, x:x + bw].mean())
                if inside < 0.5:
                    continue
                found.append({"box": [x, y, bw, bh], "score": float(w), "bg": bg, "inside": inside})
        # merge duplicates across backgrounds: keep best score per overlapping cluster
        found.sort(key=lambda f: -f["score"])
        merged = []
        for f in found:
            if any(iou(f["box"], m["box"]) > 0.3 for m in merged):
                for m in merged:
                    if iou(f["box"], m["box"]) > 0.3:
                        m["votes"] = m.get("votes", 1) + 1
                continue
            merged.append(f)
        for m in merged:
            m["rank"] = m["score"] + 1.5 * (m.get("votes", 1) - 1)
        merged.sort(key=lambda f: -f["rank"])
        return merged


def iou(a, b):
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    ix = max(0, min(ax + aw, bx + bw) - max(ax, bx))
    iy = max(0, min(ay + ah, by + bh) - max(ay, by))
    inter = ix * iy
    return inter / float(aw * ah + bw * bh - inter)


def framing_from(rec, face=None, source=None):
    """Viewport-independent framing (world units) from a face (x, y, size) and the silhouette."""
    if face is None:
        face = rec.get("face")
        source = "face" if face else "auto"
        if not face:
            face = guess_face(rec)
            # centre the guess on the body under it
            lo, hi = body_extent(rec, face)
            face = dict(face, x=(lo + hi) / 2)
    size = face["size"]
    if PROFILE["fit"]:
        sil = rec["silhouette"]
        below = max(face["y"] - sil["bottom"], size * 0.6)
        above = max(sil["top"] - face["y"], size * 0.6)
        height = max(below / (1 - FACE_ANCHOR), above / FACE_ANCHOR) * FIT_MARGIN
        lo, hi = body_extent(rec, face)
        x = 0.5 * face["x"] + 0.5 * (lo + hi) / 2
        span = max(x - sil["left"], sil["right"] - x)
        width = max(2 * span, 2 * size) * 1.04
        return {"x": num(x), "y": num(face["y"]), "height": num(height), "width": num(width), "source": source}
    height = size / FACE_SCREEN
    # Show the feet when that costs at most a little scale: grow `height` until the lowest
    # drawn pixel (capped at FEET_MAX face heights below the face) fits under the anchor.
    below = min(face["y"] - rec["silhouette"]["bottom"], FEET_FIT * size) * 1.04
    height = max(height, below / (1 - FACE_ANCHOR))
    lo, hi = body_extent(rec, face)
    x = 0.5 * face["x"] + 0.5 * (lo + hi) / 2
    width = max(2 * max(x - lo, hi - x, abs(face["x"] - x) + size), 3.0 * size) * 1.04
    return {"x": num(x), "y": num(face["y"]), "height": num(height), "width": num(width), "source": source}


def num(v):
    v = round(float(v), 1)
    return int(v) if v.is_integer() else v


# ---------------------------------------------------------------- shots

def shoot(browser, base, ip_id, ch, v, viewport, path):
    w, h, dpr = VIEWPORTS[viewport]
    ctx = browser.new_context(viewport={"width": w, "height": h}, device_scale_factor=dpr,
                              is_mobile=viewport == "mobile", has_touch=viewport == "mobile")
    page = ctx.new_page()
    errors = []
    open_variant(page, base, ip_id, ch, v, errors)
    page.add_style_tag(content="#loading{display:none!important}")
    two_frames(page)
    page.screenshot(path=path)
    ctx.close()
    return errors


def font(size):
    from PIL import ImageFont
    for p in ["/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
              "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"]:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def contact_sheet(items, path, tile_w, cols, title):
    """items: [(label, png, colour)]"""
    from PIL import Image, ImageDraw
    if not items:
        return
    first = Image.open(items[0][1])
    tw, th = tile_w, int(round(first.height * tile_w / first.width))
    cols = min(cols, len(items))
    rows = (len(items) + cols - 1) // cols
    head, lab = 34, 20
    sheet = Image.new("RGB", (cols * (tw + 4) + 4, head + rows * (th + lab + 4) + 4), (16, 16, 16))
    d = ImageDraw.Draw(sheet)
    d.text((8, 6), title, fill=(230, 230, 230), font=font(18))
    f = font(13)
    for i, (label, png, colour) in enumerate(items):
        x = 4 + (i % cols) * (tw + 4)
        y = head + (i // cols) * (th + lab + 4)
        d.text((x + 2, y + 2), label, fill=colour, font=f)
        sheet.paste(Image.open(png).convert("RGB").resize((tw, th), Image.LANCZOS), (x, y + lab))
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    sheet.save(path)


def analysis_sheet(results, path, tile_w=260, cols=10):
    """Analysis renders with the detections (red: candidates, green: chosen face), the solid
    silhouette (yellow) and the resulting framing box (cyan: height x width, face at FACE_ANCHOR)."""
    from PIL import Image, ImageDraw
    recs = [r for r in results if r.get("analysis") and os.path.exists(r["analysis"])]
    if not recs:
        return
    tiles = []
    for r in recs:
        im = Image.open(r["analysis"]).convert("RGBA")
        bg = Image.new("RGBA", im.size, (70, 70, 70, 255))
        bg.alpha_composite(im)
        d = ImageDraw.Draw(bg)
        W, H = im.size
        cx, cy = r["center"]
        z = r["zoom"]
        px = lambda wx: (wx - cx) / z + W / 2  # noqa: E731
        py = lambda wy: H / 2 - (wy - cy) / z  # noqa: E731
        sil = r["silhouette_px"]
        d.rectangle([sil["left"], sil["top"], sil["right"], sil["bottom"]], outline=(255, 220, 0), width=4)
        for f in r.get("faces_px", [])[1:]:
            x, y, w, h = f["box"]
            d.rectangle([x, y, x + w, y + h], outline=(255, 60, 60), width=4)
        if r.get("faces_px") and r.get("face"):
            x, y, w, h = r["faces_px"][0]["box"]
            d.rectangle([x, y, x + w, y + h], outline=(0, 255, 0), width=8)
        fr = r.get("framing")
        if fr:
            top, bottom = fr["y"] + FACE_ANCHOR * fr["height"], fr["y"] - (1 - FACE_ANCHOR) * fr["height"]
            d.rectangle([px(fr["x"] - fr["width"] / 2), py(top), px(fr["x"] + fr["width"] / 2), py(bottom)],
                        outline=(0, 230, 255), width=6)
        th = int(round(H * tile_w / W))
        if th > tile_w * 1.6:
            th = int(tile_w * 1.6)
        im2 = bg.convert("RGB")
        im2.thumbnail((tile_w, th), Image.LANCZOS)
        src = (r.get("framing") or {}).get("source")
        tiles.append((r["key"].replace("__default", "").replace("__", "/") + f" [{src}]", im2, SOURCE_COLOUR.get(src)))
    th = int(tile_w * 1.6)
    rows = (len(tiles) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * (tile_w + 4) + 4, rows * (th + 24) + 4), (16, 16, 16))
    d = ImageDraw.Draw(sheet)
    f = font(13)
    for i, (label, im, colour) in enumerate(tiles):
        x, y = 4 + (i % cols) * (tile_w + 4), 4 + (i // cols) * (th + 24)
        d.text((x + 2, y + 2), label, fill=colour, font=f)
        sheet.paste(im, (x + (tile_w - im.width) // 2, y + 22))
    sheet.save(path)
    print(f"analysis sheet: {path}")


SOURCE_COLOUR = {"face": (120, 255, 120), "manual": (120, 200, 255), "auto": (255, 200, 80), None: (200, 200, 200)}


# ---------------------------------------------------------------- main

def main(argv=None):
    global PROFILE
    args = parse_args(argv)
    try:
        from playwright.sync_api import sync_playwright
        import PIL  # noqa: F401
        if not args.shots_only:
            import numpy  # noqa: F401
            import cv2  # noqa: F401
    except ImportError as e:
        sys.stderr.write(f"compute-framing: missing dependency ({e}). Install playwright, pillow, numpy, "
                         "opencv-python-headless<5.\n")
        return 2
    viewports = [x.strip() for x in args.viewports.split(",") if x.strip()]
    bad = [x for x in viewports if x not in VIEWPORTS]
    if bad:
        sys.stderr.write(f"compute-framing: unknown viewport {', '.join(bad)}\n")
        return 2

    manual = {}
    for item in args.manual_face:
        try:
            key, vals = item.split("=", 1)
            x, y, size = [float(t) for t in vals.split(",")]
            if size <= 0:
                raise ValueError
        except ValueError:
            sys.stderr.write(f"compute-framing: bad --manual-face {item!r} (want id[/variant]=x,y,size)\n")
            return 2
        manual[key.strip()] = {"x": x, "y": y, "size": size}

    root = os.path.abspath(args.root)
    catalog_path = os.path.abspath(args.catalog or os.path.join(root, "data", "catalog.json"))
    catalog = json.load(open(catalog_path, encoding="utf-8"))
    if args.events:
        jobs, missing = select_event_jobs(catalog, args.only, args.ip, args.event_sample if args.shots_only else 0)
    else:
        jobs, missing = select_jobs(catalog, args.only, args.ip)
    unknown = [k for k in manual if not any(k in (ch["id"], f"{ch['id']}/{v['id']}") for _, ch, v in jobs)]
    if unknown:
        sys.stderr.write(f"compute-framing: --manual-face for a variant that is not selected: {', '.join(unknown)}\n")
        return 2
    if missing:
        sys.stderr.write(f"compute-framing: not in catalog: {', '.join(missing)}\n")
        return 2
    if not jobs:
        sys.stderr.write("compute-framing: no variants selected\n")
        return 2

    httpd = None
    if args.base:
        base = args.base if args.base.endswith("/") else args.base + "/"
    else:
        httpd, base = serve(root)
    out = os.path.abspath(args.out)
    os.makedirs(os.path.join(out, "analysis"), exist_ok=True)
    os.makedirs(os.path.join(out, "shots"), exist_ok=True)

    if args.events and not args.shots_only:
        return bounds_framing(args, jobs, catalog, catalog_path, base, httpd, out, viewports)
    detector = None if args.shots_only else Detector(cascade_path(args.cascade))
    results, no_face, changed = [], [], 0
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=[
            "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--renderer-process-limit=1"])
        if not args.shots_only:
            for ip, ch, v in jobs:
                PROFILE = PROFILES.get(ip.get("framingProfile") or "fullbody", PROFILES["fullbody"])
                label = f"{ch['id']}/{v['id']}"
                old = v.get("framing")
                try:
                    rec = analyse(browser, base, ip["id"], ch, v, detector, os.path.join(out, "analysis"))
                except Exception as e:  # noqa: BLE001
                    print(f"ERROR {label}: {e!r}", flush=True)
                    results.append({"key": label, "errors": [repr(e)]})
                    continue
                if "silhouette" not in rec:
                    print(f"ERROR {label}: {'; '.join(rec['errors'])}", flush=True)
                    results.append(rec)
                    continue
                hand = manual.get(label) or manual.get(ch["id"])
                fr = framing_from(rec, hand, "manual") if hand else framing_from(rec)
                rec["framing"] = fr
                results.append(rec)
                keep = not hand and old and old.get("source") == "manual" and not args.force
                if fr["source"] == "auto" and not keep:
                    no_face.append(label)
                face = rec.get("face")
                if keep:
                    print(f"KEEP {label:28s} manual x={old['x']:.0f} y={old['y']:.0f} h={old['height']:.0f} "
                          f"w={old['width']:.0f} (pass --force to recompute)", flush=True)
                    continue
                print(f"     {label:28s} {fr['source']:5s} "
                      f"x={fr['x']:.0f} y={fr['y']:.0f} h={fr['height']:.0f} w={fr['width']:.0f}"
                      + (f" face={face['x']:.0f},{face['y']:.0f},{face['size']:.0f}@{face['score']:.2f}"
                         if face else " (no face)")
                      + (f" errors={rec['errors'][:1]}" if rec["errors"] else ""), flush=True)
                if args.dry_run:
                    continue
                if old != fr:
                    v["framing"] = fr
                    changed += 1
            analysis_sheet(results, os.path.join(out, f"{args.sheet_prefix}-analysis.png"))
            with open(os.path.join(out, "framing-report.json"), "w", encoding="utf-8") as fh:
                json.dump([{k: v for k, v in r.items() if not k.startswith("_")} for r in results],
                          fh, ensure_ascii=False, indent=1)
            if changed and not args.dry_run:
                sync_event_framing(catalog)
                write_catalog(catalog_path, catalog)
                print(f"compute-framing: updated {changed} framing(s) in {os.path.relpath(catalog_path)}")

        if not args.no_shots:
            sheets = {vp: [] for vp in viewports}
            for ip, ch, v in jobs:
                label = (ch["_event"] + "/" + v["id"]) if ch.get("_event") else ch["id"] + ("" if v["id"] == "default" else "/" + v["id"])
                src = (v.get("framing") or {}).get("source")
                for vp in viewports:
                    png = os.path.join(out, "shots", f"{ch['id']}__{v['id']}__{vp}.png")
                    errs = shoot(browser, base, ip["id"], ch, v, vp, png)
                    if errs:
                        print(f"page error {label} {vp}: {errs[0][:200]}", flush=True)
                    sheets[vp].append((label + (f"  [{src}]" if src else ""), png, SOURCE_COLOUR.get(src)))
            for vp, items in sheets.items():
                w, h, dpr = VIEWPORTS[vp]
                path = os.path.join(out, f"{args.sheet_prefix}-{vp}.png")
                tile_w, cols = (384, 8) if vp == "desktop" else (195, 10)
                what = "event mode, sample of models" if args.events else "first frame of each variant"
                contact_sheet(items, path, tile_w, cols, f"{vp} {w}x{h} @{dpr}x — {what}")
                print(f"contact sheet: {path}")
        browser.close()
    if httpd:
        httpd.shutdown()
    if no_face:
        print(f"no face found (framing source \"auto\"; check the shots, hand-tune with --manual-face): "
              f"{', '.join(no_face)}")
    return 1 if no_face else 0


def sync_event_framing(catalog):
    """Event models that show a playable character reuse that character variant's framing."""
    for ip in catalog["ips"]:
        by_skeleton = {}
        for ch in ip.get("characters") or []:
            for v in ch.get("variants") or []:
                if v.get("framing"):
                    by_skeleton[v["skeleton"]] = v["framing"]
        for ev in ip.get("events") or []:
            for m in ev.get("models") or []:
                if m.get("character") and m["skeleton"] in by_skeleton:
                    m["framing"] = by_skeleton[m["skeleton"]]


BOUNDS_FRAMES = 24


def bounds_framing(args, jobs, catalog, catalog_path, base, httpd, out, viewports):
    """source "bounds": centre and size of the skeleton bounds over the catalog animation.
    Character models are skipped (they reuse the character's face framing)."""
    from playwright.sync_api import sync_playwright
    changed, failed = 0, []
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=[
            "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--renderer-process-limit=1"])
        ctx = browser.new_context(viewport={"width": 400, "height": 400}, device_scale_factor=1)
        for ip, ch, m in jobs:
            label = f"{ch['_event']}/{m['id']}"
            if m.get("character"):
                print(f"skip {label:50s} character model ({m['character']}): face framing", flush=True)
                continue
            old = m.get("framing")
            if old and old.get("source") == "manual" and not args.force:
                print(f"KEEP {label} manual", flush=True)
                continue
            errors = []
            page = ctx.new_page()
            try:
                open_variant(page, base, ip["id"], ch, m, errors)
                b = page.evaluate(f"window.__framing.animBounds({BOUNDS_FRAMES})")
            except Exception as e:  # noqa: BLE001
                errors.append(repr(e))
                b = None
            page.close()
            if not b or errors:
                failed.append(label)
                print(f"ERROR {label}: {errors[:1] or 'no bounds'}", flush=True)
                continue
            fr = {"x": num(b["x"] + b["w"] / 2), "y": num(b["y"] + b["h"] / 2),
                  "height": num(max(b["h"], 1)), "width": num(max(b["w"], 1)), "source": "bounds"}
            print(f"     {label:50s} bounds x={fr['x']} y={fr['y']} w={fr['width']} h={fr['height']}", flush=True)
            if not args.dry_run and old != fr:
                m["framing"] = fr
                changed += 1
        ctx.close()
        browser.close()
    sync_event_framing(catalog)
    if changed and not args.dry_run:
        write_catalog(catalog_path, catalog)
        print(f"compute-framing: updated {changed} bounds framing(s) in {os.path.relpath(catalog_path)}")
    if httpd:
        httpd.shutdown()
    return 1 if failed else 0


def write_catalog(path, catalog):
    text = json.dumps(catalog, ensure_ascii=False, indent=2) + "\n"
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)


if __name__ == "__main__":
    sys.exit(main())
