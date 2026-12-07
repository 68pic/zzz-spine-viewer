// Tests for the Genshin Impact pipeline: event import, reference-runtime extraction,
// the viewer's 4.0-reader emulation and catalog validation of events.
//   node --test scripts/import-spine.test.mjs scripts/genshin.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { checkCatalog, validateCatalog } from "./import-spine.mjs";
import {
  animationDurations,
  chooseGenshinAnimation,
  dateFromSlug,
  importGenshinEvents,
  rewriteAtlasPages,
  variantIdFor,
} from "./import-genshin-events.mjs";
import { buildGenshinCore, chunkFromExtractorBundle, loadPins, runtimeFamily } from "./genshin-runtime.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function crc32(buf) {
  let crc = ~0;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])));
  return Buffer.concat([len, Buffer.from(type), data, crc]);
}

function png(w, h, seed) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + w * 3, seed);
  row[0] = 0;
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function writeSet(dir, name, { spine = "4.2.35", seed = 1, size = [2, 2], actual = null, anims = { idle: 1 }, missingPage = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const animations = {};
  for (const [k, t] of Object.entries(anims)) animations[k] = t ? { bones: { root: { rotate: [{ time: 0 }, { time: t, value: 10 }] } } } : {};
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ skeleton: { spine }, bones: [{ name: "root" }], slots: [], animations }));
  fs.writeFileSync(path.join(dir, `${name}.atlas`), `${name}.png\nsize: ${size[0]}, ${size[1]}\nfilter: Linear, Linear\nbox\nbounds: 0, 0, 1, 1\n`);
  if (!missingPage) fs.writeFileSync(path.join(dir, `${name}.png`), png(...(actual || size), seed));
}

function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "genshin-import-"));
  const src = path.join(tmp, "src");
  const root = path.join(tmp, "repo");
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "catalog.json"), JSON.stringify({ version: 1, defaultIp: "zzz", ips: [{ id: "zzz", name: "ZZZ", characters: [] }] }));
  const a = path.join(src, "out", "e20240101alpha-x");
  const b = path.join(src, "out", "e20240301beta-y");
  writeSet(path.join(a, "organized", "hero"), "hero", { seed: 1, anims: { still: 0, loop: 2 } });
  writeSet(path.join(a, "organized", "hero_02"), "hero_02", { seed: 1, anims: { still: 0, loop: 2 } }); // same bytes as hero
  writeSet(path.join(a, "organized", "old"), "old", { spine: "4.0-from-4.1.24", seed: 2 });
  writeSet(path.join(a, "organized", "gone"), "gone", { seed: 3, missingPage: true });
  writeSet(path.join(a, "organized", "small"), "small", { seed: 4, size: [40, 40], actual: [26, 26] }); // served at 0.65
  writeSet(path.join(a, "organized", "warped"), "warped", { seed: 6, size: [40, 40], actual: [20, 30] });
  writeSet(path.join(b, "organized", "hero"), "hero", { seed: 1, anims: { still: 0, loop: 2 } }); // same as alpha/hero
  writeSet(path.join(b, "organized", "tree"), "tree", { spine: "4.1.24", seed: 5 });
  fs.mkdirSync(path.join(a, "organized", "_mismatch"), { recursive: true });
  const sets = (names) => ({ sets: names.map((name) => ({ name, spine: [{ spine_version: "4.2.35" }] })) });
  fs.writeFileSync(path.join(a, "result.json"), JSON.stringify(sets(["hero", "hero_02", "old", "gone", "small", "warped", "_mismatch"])));
  fs.writeFileSync(path.join(b, "result.json"), JSON.stringify(sets(["hero", "tree"])));
  fs.writeFileSync(path.join(src, "events.json"), JSON.stringify([
    { slug: "e20240101alpha-x", en: "Alpha", ja: "アルファ", date: "2024-01-02", url: "https://example.invalid/a/index.html" },
    { slug: "e20240301beta-y", en: "Beta", date: "2024-03-01" },
  ]));
  fs.writeFileSync(path.join(src, "event-names-ja.json"), JSON.stringify({
    "e20240301beta-y": { ja: "ベータ", source: "https://example.invalid/ja" },
    "e20240101alpha-x": { ja: "使われない", source: "x" }, // events.json `ja` wins
  }));
  fs.writeFileSync(path.join(src, "characters.json"), JSON.stringify([
    { id: "hero", ja: "ヒーロー", en: "Hero", cn: "英雄", release_date: "2024-01-01", sets: [
      { event: "e20240301beta-y", set: "hero", label: "KV" },
      { event: "e20240101alpha-x", set: "hero" },
      { event: "e20240101alpha-x", set: "old" },
    ] },
  ]));
  return { tmp, src, root };
}

test("event import: complete sets in, everything else listed with a reason", () => {
  const { src, root } = fixture();
  const result = importGenshinEvents({ src, root });
  const catalog = JSON.parse(fs.readFileSync(path.join(root, "data", "catalog.json"), "utf8"));
  assert.equal(catalog.defaultIp, "zzz", "an existing default IP is kept");
  const ip = catalog.ips.find((x) => x.id === "genshin");
  assert.deepEqual(ip.events.map((e) => e.id), ["e20240301beta-y", "e20240101alpha-x"], "newest event first");
  const alpha = ip.events[1];
  assert.deepEqual(alpha.models.map((m) => m.id), ["hero", "small"]);
  assert.equal(alpha.models[1].textureScale, 0.65, "uniformly downscaled pages are imported and recorded");
  assert.equal(alpha.models[0].textureScale, undefined);
  assert.deepEqual(alpha.title, { en: "Alpha", ja: "アルファ" });
  assert.equal(alpha.date, "2024-01-02");
  assert.equal(alpha.models[0].animation, "loop", "a moving animation beats a zero-length pose");
  const beta = ip.events[0];
  assert.deepEqual(beta.models.map((m) => m.id), ["hero", "tree"]);
  assert.equal(beta.models[0].skeleton, alpha.models[0].skeleton, "byte-identical set in another event shares the files");
  assert.equal(beta.models[0].sharedWith, "e20240101alpha-x/hero");
  assert.equal(beta.models[1].spineVersion, "4.1.24");
  assert.deepEqual(beta.title, { en: "Beta", ja: "ベータ" }, "official Japanese name from event-names-ja.json");

  const skipped = JSON.parse(fs.readFileSync(path.join(root, "data", "genshin-skipped.json"), "utf8"));
  const reason = (set) => skipped.skipped.find((s) => s.set === set).reason;
  assert.match(reason("hero_02"), /duplicate: byte-identical to hero/);
  assert.match(reason("old"), /unsupported Spine data/);
  assert.match(reason("gone"), /texture page\(s\) missing: gone.png/);
  assert.match(reason("warped"), /warped.png is 20x30, atlas says 40x40/);
  assert.match(reason("_mismatch"), /_mismatch/);
  assert.deepEqual(skipped.characterSets.map((c) => [c.set, /unsupported/.test(c.reason)]), [["old", true]]);

  const hero = ip.characters.find((c) => c.id === "hero");
  assert.deepEqual(hero.names, { ja: "ヒーロー", en: "Hero", cn: "英雄" });
  assert.equal(hero.release_date, "2024-01-01");
  assert.deepEqual(hero.variants.map((v) => [v.id, v.event, v.set]), [
    ["20240301-hero", "e20240301beta-y", "hero"],
    ["20240101-hero", "e20240101alpha-x", "hero"],
  ]);
  assert.equal(hero.variants[0].label, "2024-03-01 ベータ / KV");
  assert.equal(beta.models[0].character, "hero");
  assert.ok(result.models === 4);

  // Files: json byte-identical, one texture stored once.
  const stored = path.join(root, alpha.models[0].skeleton);
  assert.ok(fs.readFileSync(stored).equals(fs.readFileSync(path.join(src, "out", "e20240101alpha-x", "organized", "hero", "hero.json"))));
  const check = checkCatalog({ root });
  assert.deepEqual(check.errors, []);

  // Re-running is idempotent and keeps hand-set framing.
  alpha.models[0].framing = { x: 1, y: 2, width: 3, height: 4, source: "bounds" };
  fs.writeFileSync(path.join(root, "data", "catalog.json"), JSON.stringify(catalog, null, 2));
  const again = importGenshinEvents({ src, root });
  assert.equal(again.filesWritten, 0);
  const after = JSON.parse(fs.readFileSync(path.join(root, "data", "catalog.json"), "utf8")).ips[1];
  assert.deepEqual(after.events[1].models[0].framing, { x: 1, y: 2, width: 3, height: 4, source: "bounds" });
});

test("check: shared files are fine, the same texture bytes stored twice are not", () => {
  const { src, root } = fixture();
  importGenshinEvents({ src, root });
  const catalog = JSON.parse(fs.readFileSync(path.join(root, "data", "catalog.json"), "utf8"));
  const ip = catalog.ips[1];
  const model = ip.events[1].models[0];
  const copyDir = path.join(root, "assets", "copy");
  fs.mkdirSync(copyDir, { recursive: true });
  for (const f of fs.readdirSync(path.join(root, path.dirname(model.skeleton)))) {
    fs.copyFileSync(path.join(root, path.dirname(model.skeleton), f), path.join(copyDir, f));
  }
  ip.events[0].models[0].skeleton = "assets/copy/hero.json";
  ip.events[0].models[0].atlas = "assets/copy/hero.atlas";
  ip.events[0].models[0].framing = { x: 0, y: 0, width: 1, height: 1, source: "nope" };
  ip.events[0].models.push({ ...ip.events[0].models[1] });
  delete ip.events[1].models[1].textureScale; // a downscaled page without textureScale is an error
  const { errors } = validateCatalog(catalog, root);
  assert.ok(errors.some((e) => /alpha-x\/small texture small.png is 26x26, atlas size is 40x40/.test(e)), errors.join("\n"));
  assert.ok(errors.some((e) => /byte-identical/.test(e)), errors.join("\n"));
  assert.ok(errors.some((e) => /events\/e20240301beta-y\/hero framing source must be one of/.test(e)));
  assert.ok(errors.some((e) => /duplicate model tree/.test(e)));
});

test("helpers: dates, variant ids, durations, atlas page rewrite", () => {
  assert.equal(dateFromSlug("e20240126xianyun-yzdnly"), "2024-01-26");
  assert.equal(dateFromSlug("20240927gift-delivery-xmyq9b"), "2024-09-27");
  assert.equal(dateFromSlug("ys73preview7dlgjw"), null);
  assert.equal(variantIdFor("e20240126xianyun-yzdnly", "xianyun"), "20240126-xianyun");
  assert.deepEqual(animationDurations({ animations: { a: {}, b: { slots: { s: { rgba: [{ time: 0.5 }, { time: 1.25 }] } } } } }), { a: 0, b: 1.25 });
  assert.equal(chooseGenshinAnimation(["idle", "click"], { idle: 0, click: 1 }, null), "click");
  assert.equal(chooseGenshinAnimation(["idle", "loop"], { idle: 2, loop: 1 }, null), "idle");
  assert.equal(chooseGenshinAnimation(["a"], { a: 0 }, null), "a");
  const atlas = "x.png\r\nsize: 2, 2\r\nfilter: Linear, Linear\r\nx.png\r\n  bounds: 0, 0, 1, 1\r\n";
  assert.equal(rewriteAtlasPages(atlas, { "x.png": "../y/x.webp" }), "../y/x.webp\r\nsize: 2, 2\r\nfilter: Linear, Linear\r\nx.png\r\n  bounds: 0, 0, 1, 1\r\n");
});

test("viewer plays reader 4.0 variants with spine-webgl 4.0 and pins its 4.2 runtime", () => {
  const html = fs.readFileSync(path.join(repoRoot, "index.html"), "utf8");
  const m = /spine-webgl@([^/"]+)\/dist\/iife\/spine-webgl\.js/.exec(html);
  assert.ok(m, "index.html loads spine-webgl");
  assert.match(m[1], /^4\.2\.\d+$/, "an exact 4.2 release (4.2.120 drifted from the official 4.2 pages)");
  assert.ok(Number(m[1].split(".")[2]) <= 119, "4.2.120+ differ from the Genshin / ZZZ page runtimes");
  const src = fs.readFileSync(path.join(repoRoot, "js/app.js"), "utf8");
  assert.match(src, /'4\.0': \{ version: '4\.0\.\d+', url: 'https:\/\/unpkg\.com\/@esotericsoftware\/spine-webgl@4\.0\.\d+\/dist\/iife\/spine-webgl\.js' \}/);
  // normalizeSkeletonJson only maps the 4.1 bone key; the 4.0 runtime reads raw JSON.
  const start = src.indexOf("function normalizeSkeletonJson");
  const normalize = new Function(`${src.slice(start, src.indexOf("\n}\n", start) + 2)}\nreturn normalizeSkeletonJson;`)();
  const out = normalize(JSON.stringify({ bones: [{ name: "a", transform: "noScale" }, { name: "b", inherit: "onlyTranslation" }], physics: [{}] }));
  assert.deepEqual(out.bones.map((b) => [b.inherit, b.transform]), [["noScale", undefined], ["onlyTranslation", undefined]]);
  assert.equal(out.physics.length, 1);
});

test("Genshin catalog: every 4.0-page model is read with reader 4.0 and every event has a pinned runtime", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "data/catalog.json"), "utf8"));
  const ip = catalog.ips.find((x) => x.id === "genshin");
  assert.ok(ip && ip.events.length, "genshin IP with events");
  const pins = loadPins().pages;
  for (const ev of ip.events) {
    assert.ok(pins[ev.id], `${ev.id} has a pinned page runtime`);
    for (const m of ev.models) assert.equal(m.reader || "4.2", pins[ev.id].runtime === "4.0" ? "4.0" : "4.2", `${ev.id}/${m.id}`);
  }
  for (const ch of ip.characters) for (const v of ch.variants) {
    assert.ok(v.event && v.set, `${ch.id}/${v.id} records event and set`);
    assert.equal(v.reader || "4.2", pins[v.event].runtime === "4.0" ? "4.0" : "4.2");
  }
});

test("reference runtime extraction from a nested webpack chunk", () => {
  const core = 'function(e,t,n){"use strict";n.r(t),n.d(t,{SkeletonJson:function(){return o},AnimationStateData:function(){return a}});' +
    'var dep=n(0),TransformConstraintTimeline=1;class o{readSkeletonData(x){return x}}class a{}}';
  const inner = `function(e){var t={};function n(r){if(t[r])return t[r].exports;var i=t[r]={i:r,l:!1,exports:{}};return e[r].call(i.exports,i,i.exports,n),i.l=!0,i.exports}` +
    `return n.m=e,n.c=t,n.d=function(e,t,r){n.o(e,t)||Object.defineProperty(e,t,{enumerable:!0,get:r})},n.r=function(e){Object.defineProperty(e,"__esModule",{value:!0})},` +
    `n.o=function(e,t){return Object.prototype.hasOwnProperty.call(e,t)},n.p="",n(n.s=1)}([function(e,t){e.exports=r},${core}])`;
  const chunkSrc = `(self.webpackChunkdemo=self.webpackChunkdemo||[]).push([[1],{77:function(e,t,n){var r;e.exports=(r=n(5),${inner})}}]);`;
  const bundle = Buffer.from(`\n\n// === vendors_demo.js ===\n\n${chunkSrc}\n`);
  const parsed = chunkFromExtractorBundle(bundle);
  assert.equal(parsed.name, "vendors_demo.js");
  assert.ok(parsed.candidates.some((c) => c.toString() === chunkSrc));
  const built = buildGenshinCore(chunkSrc);
  assert.equal(built.runtime, "4.0");
  assert.deepEqual(built.stubs, ["r"]);
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(built.source, sandbox);
  assert.equal(typeof sandbox.officialSpine.default.SkeletonJson, "function");
  assert.equal(sandbox.officialSpine.runtime, "4.0");
  assert.equal(runtimeFamily("PhysicsConstraint SequenceTimeline"), "4.2");
  assert.equal(runtimeFamily("SequenceTimeline"), "4.1");
});

test("pinned Genshin runtimes are well-formed", () => {
  const pins = loadPins();
  for (const [slug, pin] of Object.entries(pins.pages)) {
    if (pin.aliasOf) {
      const target = pins.pages[pin.aliasOf];
      assert.ok(target && !target.aliasOf && target.runtime === pin.runtime && pin.reason, slug);
      continue;
    }
    assert.match(pin.url, /^https:\/\/[^/]+\/ys\/event\//, slug);
    assert.match(pin.sha256, /^[0-9a-f]{64}$/, slug);
    assert.match(pin.core, /^[0-9a-f]{64}$/, slug);
    assert.ok(["4.0", "4.1", "4.2"].includes(pin.runtime), slug);
  }
  assert.ok(crypto && Object.keys(pins.pages).length > 0);
});

test("sets whose skeleton needs regions the atlas lacks are skipped, and their old files pruned", () => {
  const { src, root } = fixture();
  importGenshinEvents({ src, root });
  const dir = path.join(src, "out", "e20240301beta-y", "organized", "tree");
  const json = JSON.parse(fs.readFileSync(path.join(dir, "tree.json"), "utf8"));
  json.slots = [{ name: "s", bone: "root", attachment: "leaf" }];
  json.skins = [{ name: "default", attachments: { s: { leaf: { width: 1, height: 1 }, clip: { type: "clipping", end: "s" } } } }];
  fs.writeFileSync(path.join(dir, "tree.json"), JSON.stringify(json));
  importGenshinEvents({ src, root });
  const skipped = JSON.parse(fs.readFileSync(path.join(root, "data", "genshin-skipped.json"), "utf8")).skipped;
  assert.match(skipped.find((s) => s.set === "tree").reason, /atlas lacks region\(s\) the skeleton uses: leaf$/);
  assert.ok(!fs.existsSync(path.join(root, "assets", "genshin", "events", "e20240301beta-y", "tree")), "stale model files are removed");
  json.skins[0].attachments.s = { box: { width: 1, height: 1 } }; // the atlas defines "box"
  fs.writeFileSync(path.join(dir, "tree.json"), JSON.stringify(json));
  importGenshinEvents({ src, root });
  const ip = JSON.parse(fs.readFileSync(path.join(root, "data", "catalog.json"), "utf8")).ips[1];
  assert.ok(ip.events[0].models.some((m) => m.id === "tree"));
  assert.deepEqual(checkCatalog({ root }).errors, []);
});

test("4.0-format JSON is accepted only against an official page runtime that played it", async () => {
  const { analyzeSkeletonJson } = await import("./spine-version.mjs");
  const data = { skeleton: { spine: "4.0-from-4.1.24" }, bones: [{ name: "root" }], animations: { a: { deform: { default: {} } } } };
  const plain = analyzeSkeletonJson(data);
  assert.equal(plain.ok, false, "the viewer's own rules (ZZZ, import-spine) still reject 4.0");
  assert.ok(plain.issues.some((i) => i.code === "unsupported-version"));
  const on40 = analyzeSkeletonJson(data, { pageRuntime: "4.0" });
  assert.equal(on40.ok, true, "the 4.0 runtime reads 4.0 JSON, including pre-4.1 deform");
  assert.ok(!on40.issues.some((i) => i.code === "legacy-deform-timelines"));
  const on42 = analyzeSkeletonJson(data, { pageRuntime: "4.2" });
  assert.equal(on42.ok, true);
  assert.ok(on42.issues.some((i) => i.code === "legacy-deform-timelines" && i.level === "warn"));
  assert.equal(analyzeSkeletonJson({ ...data, skeleton: { spine: "3.8.99" } }, { pageRuntime: "4.0" }).ok, false);
});

test("Genshin catalog: every 4.0-format model plays on the runtime of a page that read it", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "data/catalog.json"), "utf8"));
  const ip = catalog.ips.find((x) => x.id === "genshin");
  const entries = [...ip.events.flatMap((e) => e.models), ...ip.characters.flatMap((c) => c.variants)];
  for (const m of entries.filter((x) => /^4\.0/.test(x.spineVersion))) {
    assert.ok(m.reader === "4.0" || m.pageRuntime === "4.2", `${m.skeleton}`);
  }
});

test("reference runtime extraction reads webpack 4 (window.webpackJsonp) chunks", () => {
  // Same shape as the 2022 pages' spine-threejs 4.0 bundle: an exports object literal.
  const core = 'function(e,t,n){"use strict";var TransformConstraintTimeline=1;function o(){}o.prototype.readSkeletonData=function(x){return x};' +
    'function a(){}e.exports={SkeletonJson:o,AnimationStateData:a}}';
  const inner = `function(e){var t={};function n(r){if(t[r])return t[r].exports;var i=t[r]={i:r,l:!1,exports:{}};return e[r].call(i.exports,i,i.exports,n),i.l=!0,i.exports}` +
    `return n.m=e,n.c=t,n.d=function(e,t,r){n.o(e,t)||Object.defineProperty(e,t,{enumerable:!0,get:r})},n.r=function(e){Object.defineProperty(e,"__esModule",{value:!0})},` +
    `n.o=function(e,t){return Object.prototype.hasOwnProperty.call(e,t)},n.p="",n(n.s=0)}([${core}])`;
  const chunkSrc = `(window.webpackJsonp=window.webpackJsonp||[]).push([["vendors"],{"Ab3x":function(e,t,n){e.exports=${inner}}}]);`;
  const built = buildGenshinCore(chunkSrc);
  assert.equal(built.runtime, "4.0");
});

function writeScaledSet(dir, name, skeleton, { seed = 7 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.json`), typeof skeleton === "string" ? skeleton : JSON.stringify(skeleton));
  fs.writeFileSync(path.join(dir, `${name}.atlas`), `${name}.png\nsize: 4, 4\nfilter: Linear, Linear\nscale: 0.2\nface\nbounds: 0, 0, 2, 2\n`);
  fs.writeFileSync(path.join(dir, `${name}.png`), png(4, 4, seed));
}

const dollSkeleton = (factor) => ({
  skeleton: { hash: "doll", spine: "4.2.43" },
  bones: [{ name: "root", scaleX: 0.2, scaleY: 0.2 }],
  slots: [{ name: "face", bone: "root", attachment: "face" }],
  skins: [{ name: "default", attachments: { face: { face: { width: 60, height: 40, ...(factor ? { scaleX: factor, scaleY: factor } : {}) } } } }],
  animations: { animation: { bones: { root: { rotate: [{ time: 0 }, { time: 1, value: 5 }] } } } },
});

test("extractor 1/atlas-scale rewrite: the unmodified copy is imported, --check and provenance catch the rewrite", async () => {
  const { src, root } = fixture();
  const ev = path.join(src, "out", "e20240501gamma-z");
  writeScaledSet(path.join(ev, "organized", "doll"), "doll", dollSkeleton(5)); // extractor "pair" copy
  writeScaledSet(path.join(ev, "organized", "doll_02"), "doll_02", `${JSON.stringify(dollSkeleton(0), null, 1)}\n`); // fallback copy
  writeScaledSet(path.join(ev, "organized", "lonely"), "lonely", { ...dollSkeleton(5), skeleton: { hash: "lonely", spine: "4.2.43" } });
  fs.writeFileSync(path.join(ev, "result.json"), JSON.stringify({ sets: ["doll", "doll_02", "lonely"].map((name) => ({ name })) }));
  fs.writeFileSync(path.join(src, "events.json"), JSON.stringify([{ slug: "e20240501gamma-z", en: "Gamma", date: "2024-05-01" }]));
  fs.writeFileSync(path.join(src, "characters.json"), "[]");
  const result = importGenshinEvents({ src, root, events: ["e20240501gamma-z"] });
  assert.deepEqual(result.restored.map((r) => [r.set, r.from]), [["doll", "doll_02/doll_02.json"]]);
  const catalog = JSON.parse(fs.readFileSync(path.join(root, "data", "catalog.json"), "utf8"));
  const gamma = catalog.ips.find((x) => x.id === "genshin").events.find((e) => e.id === "e20240501gamma-z");
  assert.deepEqual(gamma.models.map((m) => m.id), ["doll"]);
  const stored = fs.readFileSync(path.join(root, gamma.models[0].skeleton));
  assert.ok(stored.equals(fs.readFileSync(path.join(ev, "organized", "doll_02", "doll_02.json"))), "the unmodified bytes are stored");
  const skipped = JSON.parse(fs.readFileSync(path.join(root, "data", "genshin-skipped.json"), "utf8"));
  const reason = (set) => skipped.skipped.find((s) => s.set === set).reason;
  assert.match(reason("doll_02"), /duplicate: byte-identical to doll/);
  assert.match(reason("lonely"), /1\/atlas scale \(0.2\); no unmodified copy/);
  assert.deepEqual(skipped.restoredExtractorScale.map((r) => r.set), ["doll"]);
  assert.deepEqual(checkCatalog({ root }).errors, []);

  // --check rejects a rewritten skeleton that slipped in.
  fs.writeFileSync(path.join(root, gamma.models[0].skeleton), JSON.stringify(dollSkeleton(5)));
  assert.ok(checkCatalog({ root }).errors.some((e) => /extractor rewrite/.test(e)));

  // Provenance against the page bundle (webpack 5 literal and webpack 4 JSON.parse module).
  const { bundleSkeletons, loadBundle, provenanceStatus } = await import("./genshin-provenance.mjs");
  const clean = dollSkeleton(0);
  const literal = `a={"x/doll.json":{skeleton:{hash:"doll",spine:"4.2.43"},bones:[{name:"root",scaleX:.2,scaleY:.2}],slots:[{name:"face",bone:"root",attachment:"face"}],skins:[{name:"default",attachments:{face:{face:{width:60,height:40}}}}],animations:{animation:{bones:{root:{rotate:[{time:0},{time:1,value:5}]}}}}}}`;
  const wp4 = `function(e){e.exports=JSON.parse('${JSON.stringify({ skeleton: { hash: "w4" }, bones: [{ name: "root" }] })}')}`;
  const found = bundleSkeletons(`${literal};${wp4}`);
  assert.deepEqual(found.map((d) => d.skeleton.hash).sort(), ["doll", "w4"]);
  const file = path.join(src, "bundle.js");
  fs.writeFileSync(file, `${literal};${wp4}`);
  const bundle = loadBundle(file);
  const atlas = "doll.png\nsize: 4, 4\nscale: 0.2\nface\nbounds: 0, 0, 2, 2\n";
  assert.equal(provenanceStatus(clean, atlas, bundle).status, "match");
  assert.equal(provenanceStatus(dollSkeleton(5), atlas, bundle).status, "rescaled");
  assert.equal(provenanceStatus({ ...clean, bones: [{ name: "root" }] }, atlas, bundle).status, "differs");
  assert.equal(provenanceStatus({ ...clean, skeleton: { hash: "other" } }, atlas, bundle).status, "unverified");
  assert.equal(provenanceStatus(clean, atlas, null).status, "unverified");
});

test("Genshin catalog: no skeleton carries the extractor's 1/atlas-scale rewrite", async () => {
  const { atlasScaleOf, looksAtlasScaleRewritten } = await import("./import-spine.mjs");
  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "data", "catalog.json"), "utf8"));
  const ip = catalog.ips.find((x) => x.id === "genshin");
  const bad = [];
  for (const ev of ip.events) {
    for (const m of ev.models) {
      if (m.format !== "json" || m.sharedWith) continue;
      const data = JSON.parse(fs.readFileSync(path.join(repoRoot, m.skeleton), "utf8"));
      if (looksAtlasScaleRewritten(data, atlasScaleOf(fs.readFileSync(path.join(repoRoot, m.atlas), "utf8")))) bad.push(`${ev.id}/${m.id}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("scene: --check validates layouts, the importer keeps a scene while its models exist", async () => {
  const { sceneErrors } = await import("./import-spine.mjs");
  const { src, root } = fixture();
  importGenshinEvents({ src, root });
  const catPath = path.join(root, "data", "catalog.json");
  const catalog = JSON.parse(fs.readFileSync(catPath, "utf8"));
  const ip = catalog.ips.find((x) => x.id === "genshin");
  const alpha = ip.events.find((e) => e.id === "e20240101alpha-x");
  const item = (z, model = "hero") => ({ model, spine: model, affine: [1, 0, 0, -1, 10, 20], clip: null, z, skeleton: { x: 0, y: 0, scaleX: 1, scaleY: 1 }, tracks: [{ track: 0, animation: model === "hero" ? "loop" : "idle", loop: true, time: 0.5, timeScale: 1 }] });
  alpha.scene = { source: { url: "x" }, notes: [], layouts: { desktop: { width: 1920, height: 1080, items: [item(0), item(1, "small")] } } };
  assert.deepEqual(sceneErrors(alpha, root), []);
  const bad = JSON.parse(JSON.stringify(alpha));
  bad.scene.layouts.desktop.items[1].z = 5;
  bad.scene.layouts.desktop.items[0].affine = [1, 0, 0];
  bad.scene.layouts.desktop.items[0].tracks[0].animation = "nope";
  bad.scene.layouts.desktop.items.push(item(2, "ghost"));
  const errs = sceneErrors(bad, root).join("\n");
  assert.match(errs, /z must be/);
  assert.match(errs, /affine must be/);
  assert.match(errs, /animation nope not in/);
  assert.match(errs, /model ghost is not in the event/);
  fs.writeFileSync(catPath, JSON.stringify(catalog, null, 2));
  assert.deepEqual(checkCatalog({ root }).errors, []);
  importGenshinEvents({ src, root });
  const again = JSON.parse(fs.readFileSync(catPath, "utf8")).ips.find((x) => x.id === "genshin").events.find((e) => e.id === "e20240101alpha-x");
  assert.deepEqual(again.scene, alpha.scene, "re-import keeps the scene");
  // a model the scene places disappears -> the scene is dropped
  fs.rmSync(path.join(src, "out", "e20240101alpha-x", "organized", "small", "small.png"));
  importGenshinEvents({ src, root });
  const dropped = JSON.parse(fs.readFileSync(catPath, "utf8")).ips.find((x) => x.id === "genshin").events.find((e) => e.id === "e20240101alpha-x");
  assert.equal(dropped.scene, undefined);
});

test("scene page helper: the GLSL evaluator proves a finished ripple has no uv offset", () => {
  const src = fs.readFileSync(path.join(repoRoot, "scripts", "genshin-scene-page.js"), "utf8");
  const i = src.indexOf("const GLSL = ") + "const GLSL = ".length;
  const GLSL = vm.runInNewContext(src.slice(i, src.indexOf("\n})();", i) + 5));
  const code = `void main(){
    float k = 1. - animate;
    vec2 d = normalize(vuv - center) * fract(k * k * length(vuv - center) * 9.) * 0.09;
    vec2 c = d + vuv;
    vec4 col = texture2D(diffuse, c);
    gl_FragColor = col;
  }`;
  const V2 = (x, y) => ({ isVector2: true, x, y });
  const mat = (a) => ({ uniforms: { animate: { value: a }, center: { value: V2(0.5, 0.5) } } });
  assert.equal(GLSL.coordOffset(code, mat(1), "diffuse", "vuv"), 0);
  assert.ok(GLSL.coordOffset(code, mat(0.3), "diffuse", "vuv") > 0.001);
  assert.throws(() => GLSL.coordOffset("void main(){ if (a) discard; vec4 c = texture2D(diffuse, vuv); }", mat(1), "diffuse", "vuv"));
});

test("viewer scene mode: portrait viewports use the mobile layout when the page has one", () => {
  const src = fs.readFileSync(path.join(repoRoot, "js", "app.js"), "utf8");
  const start = src.indexOf("function sceneLayoutFor(");
  const fn = vm.runInNewContext(`(${src.slice(start, src.indexOf("\n}\n", start) + 2)})`);
  const scene = { layouts: { desktop: { width: 1920 }, mobile: { width: 390 } } };
  assert.equal(fn(scene, 390, 844).width, 390);
  assert.equal(fn(scene, 1920, 1080).width, 1920);
  assert.equal(fn({ layouts: { desktop: { width: 1920 } } }, 390, 844).width, 1920);
});
