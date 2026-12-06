#!/usr/bin/env node
/**
 * Reference Spine runtimes for Genshin Impact (scripts/anim-check.py).
 *
 * Every official Genshin web event (act.hoyoverse.com/ys/event/<slug>/) ships
 * its own Spine runtime inside the page's webpack `vendors_*.js` chunk:
 * spine-threejs 4.0 on pages up to mid 2024, the hoyoverse THREE player with
 * spine-core 4.2 after that. The page that originally played a skeleton is the
 * reference for that skeleton, so each event is pinned separately in
 * scripts/genshin-runtimes.json:
 *
 *   { "pages": { "<slug>": { "url": ".../vendors_x.js", "sha256": "...",
 *                            "core": "<sha256 of the built runtime>", "runtime": "4.0" | "4.2" } } }
 *
 * Nothing third-party is committed. This script downloads the chunk from the
 * pinned URL (or reads a local copy with --bundle / the extractor's bundle.js),
 * checks its sha256, finds the webpack module that bundles spine-core, captures
 * its inner module table, and writes a standalone script that defines
 * `globalThis.officialSpine = { default: <spine-core namespace>, runtime }`,
 * the same global scripts/anim-check-page.js uses for the ZZZ reference. The
 * built file is checked against the pinned `core` hash, so the reference is the
 * same on every machine. Pages whose chunks contain the same runtime share one
 * cache file.
 *
 *   node scripts/genshin-runtime.mjs --event <slug>        # prints the cached runtime path
 *   node scripts/genshin-runtime.mjs --pin <slug> [--bundle FILE]   # add/refresh a pin (review first)
 *   node scripts/genshin-runtime.mjs --pin-from <extractor-out-root>  # pin every event folder with a bundle.js
 *   node scripts/genshin-runtime.mjs --alias SLUG=PINNED --reason TEXT   # page whose chunk cannot be extracted
 *   node scripts/genshin-runtime.mjs --list
 *
 * Exit code 1 on any hash mismatch or extraction failure.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, "..");
export const PINS_PATH = path.join(HERE, "genshin-runtimes.json");
const EVENT_BASE = "https://act.hoyoverse.com/ys/event/";

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function loadPins(file = PINS_PATH) {
  if (!fs.existsSync(file)) return { version: 1, pages: {} };
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function savePins(pins, file = PINS_PATH) {
  const sorted = { version: 1, pages: {} };
  for (const key of Object.keys(pins.pages).sort()) sorted.pages[key] = pins.pages[key];
  fs.writeFileSync(file, `${JSON.stringify(sorted, null, 2)}\n`);
}

const quiet = { log() {}, warn() {}, error() {}, info() {}, debug() {} };

/** Evaluate a webpack chunk and return its module table { id: fn }. */
export function chunkModules(chunkSource) {
  const mods = {};
  const queue = [];
  queue.push = (chunk) => {
    Object.assign(mods, chunk[1]);
    return 0;
  };
  const self = new Proxy({}, {
    // webpack 5 chunks push to self.webpackChunk<name>, webpack 4 to window.webpackJsonp.
    get: (target, key) => (typeof key === "string" && (key.startsWith("webpackChunk") || key === "webpackJsonp") ? queue : target[key]),
    set: (target, key, value) => {
      target[key] = value;
      return true;
    },
  });
  const sandbox = { self, window: self, console: quiet };
  vm.createContext(sandbox);
  vm.runInContext(chunkSource, sandbox, { filename: "genshin-chunk.js", timeout: 60000 });
  return mods;
}

// The module that defines spine-core (not a player that only uses it).
function definesSpineCore(src) {
  return src.includes("SkeletonJson:") && src.includes("readSkeletonData") && src.includes("TransformConstraintTimeline") &&
    src.includes("AnimationStateData");
}

const BOOT = /([\w$])\.p="",\1\(\1\.s=(\d+)\)/g;

function stubFactory() {
  const stub = new Proxy(function () {}, {
    get: (target, key) => (key === Symbol.toPrimitive ? () => "" : key === "prototype" ? {} : stub),
    apply: () => stub,
    construct: () => ({}),
  });
  return stub;
}

/**
 * Find the module that bundles spine-core, run it with stubbed externals while
 * capturing every inner webpack module table, and return the inner table and
 * the index of the spine-core module.
 */
export function captureSpine(chunkSource) {
  const mods = chunkModules(chunkSource);
  const candidates = Object.entries(mods).filter(([, fn]) => {
    const src = fn.toString();
    return src.includes("readSkeletonData") && src.includes("SkeletonJson:");
  });
  if (!candidates.length) throw new Error("no webpack module bundles spine-core (SkeletonJson export not found)");
  for (const [id, fn] of candidates) {
    const src = fn.toString().replace(BOOT, (all, n, s) => `${n}.p="",(globalThis.__caps.push({m:${n}.m,n:${n}}),${n}(${n}.s=${s}))`);
    const stub = stubFactory();
    const sandbox = { self: {}, console: quiet, __caps: [] };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox.self;
    vm.createContext(sandbox);
    const patched = vm.runInContext(`(${src})`, sandbox, { timeout: 60000 });
    const m = { exports: {} };
    try {
      patched(m, m.exports, () => stub);
    } catch {
      // Player code past the spine module may fail on stubbed externals; the capture is done by then.
    }
    // Bundles nest (player bundle -> spine bundle); take the smallest module that
    // defines spine-core, which is the innermost one and holds no bootstrap hook.
    let best = null;
    for (const cap of sandbox.__caps) {
      const table = cap.m;
      table.forEach((f, idx) => {
        const s = f.toString();
        if (!definesSpineCore(s) || s.includes("__caps")) return;
        if (!best || s.length < best.size) best = { moduleId: id, table, idx, size: s.length };
      });
    }
    if (best) return best;
  }
  throw new Error("spine-core module found but its inner module table was not captured");
}

export function standalone(table, idx, stubs, runtime) {
  // Identifiers here are prefixed so they never shadow a free variable of the modules
  // (one Genshin chunk names its three.js external "n").
  return `(function(){function __P(){return new Proxy(function(){},{get:function(o,k){if(k==="prototype")return {};if(!(k in o))o[k]=__P();return o[k]},apply:function(){return __P()},construct:function(){return {}}})}
var ${stubs.length ? stubs.map((s) => `${s}=__P()`).join(",") : "__none"};
var __mods=[];var __cache={};function __req(i){if(__cache[i])return __cache[i].exports;var m=__cache[i]={i:i,l:false,exports:{}};__mods[i].call(m.exports,m,m.exports,__req);m.l=true;return m.exports}
__req.m=__mods;__req.c=__cache;__req.d=function(e,k,g){if(k&&typeof k==="object"){for(var x in k)if(Object.prototype.hasOwnProperty.call(k,x)&&!Object.prototype.hasOwnProperty.call(e,x))Object.defineProperty(e,x,{enumerable:true,get:k[x]});return}if(!Object.prototype.hasOwnProperty.call(e,k))Object.defineProperty(e,k,{enumerable:true,get:g})};__req.r=function(e){if(typeof Symbol!=="undefined"&&Symbol.toStringTag)Object.defineProperty(e,Symbol.toStringTag,{value:"Module"});Object.defineProperty(e,"__esModule",{value:true})};__req.o=function(o,p){return Object.prototype.hasOwnProperty.call(o,p)};__req.n=function(e){var t=e&&e.__esModule?function(){return e.default}:function(){return e};__req.d(t,"a",t);return t};__req.t=function(e,f){if(f&1)e=__req(e);return e};__req.p="";
${table.map((f, i) => `__mods[${i}]=${f.toString()};`).join("\n")}
var __ns=__req(${idx});if(!__ns.SkeletonJson&&__ns.default&&__ns.default.SkeletonJson)__ns=__ns.default;
globalThis.officialSpine={default:__ns,runtime:${JSON.stringify(runtime)}};})();
`;
}

/** Runtime family from the core source: 4.2 has physics, 4.1 sequences, else 4.0. */
export function runtimeFamily(coreSource) {
  if (coreSource.includes("PhysicsConstraint")) return "4.2";
  if (coreSource.includes("SequenceTimeline")) return "4.1";
  return "4.0";
}

function evaluate(source) {
  const sandbox = { console: quiet, self: {} };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox.self;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { timeout: 60000 });
  return sandbox.officialSpine;
}

/** Build the standalone reference runtime from a vendors chunk. */
export function buildGenshinCore(chunkSource) {
  const { table, idx } = captureSpine(chunkSource);
  const runtime = runtimeFamily(table[idx].toString());
  // Free variables of the inner modules are the enclosing bundle's externals
  // (three.js, babel helpers). The spine-core code never needs them; stub every
  // one the module bodies touch while loading.
  const stubs = [];
  for (let attempt = 0; attempt < 200; attempt++) {
    const source = standalone(table, idx, stubs, runtime);
    try {
      const official = evaluate(source);
      if (!official || !official.default || !official.default.SkeletonJson) throw new Error("namespace has no SkeletonJson");
      return { source, runtime, stubs: [...stubs] };
    } catch (error) {
      const match = /^([\w$]+) is not defined/.exec(error && error.message);
      if (!match || stubs.includes(match[1])) throw error;
      stubs.push(match[1]);
    }
  }
  throw new Error("too many free variables in the spine module");
}

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * The extractor's bundle.js concatenates the page's chunks as
 * "\n// === <file> ===\n\n<chunk>\n". Return the chunk that holds spine-core.
 */
export function chunkFromExtractorBundle(buf) {
  const text = buf.toString("utf8");
  const re = /(?:^|\n)\/\/ === ([^\n]+?) ===\n\n/g;
  const marks = [];
  let m;
  while ((m = re.exec(text))) marks.push({ name: m[1], start: m.index + m[0].length, at: m.index });
  if (!marks.length) return null;
  const sections = marks.map((mark, i) => ({
    name: mark.name,
    body: text.slice(mark.start, i + 1 < marks.length ? marks[i + 1].at : text.length),
  }));
  const pick = sections.find((sec) => sec.body.includes("readSkeletonData")) || sections[0];
  const variants = new Set([pick.body, pick.body.replace(/\n+$/, ""), pick.body.replace(/\n$/, "")]);
  return { name: pick.name, candidates: [...variants].map((s) => Buffer.from(s, "utf8")) };
}

function cacheDirFor(cacheDir) {
  return path.resolve(cacheDir || path.join(repoRoot, ".cache", "spine-reference", "genshin"));
}

/** Path of the verified reference runtime for one event (downloads/builds on first use). */
export async function ensureGenshinRuntime(slug, { cacheDir, bundle, pins = loadPins(), seen = [] } = {}) {
  const pin = pins.pages[slug];
  if (!pin) throw new Error(`no pinned Genshin runtime for event ${slug} (run --pin ${slug} and review it)`);
  // An alias uses another pinned Genshin page's runtime of the same family, for pages whose
  // own chunk cannot be extracted (recorded with the reason in genshin-runtimes.json).
  if (pin.aliasOf) {
    if (seen.includes(slug)) throw new Error(`alias loop at ${slug}`);
    const target = pins.pages[pin.aliasOf];
    if (!target || target.runtime !== pin.runtime) throw new Error(`${slug}: alias ${pin.aliasOf} is missing or not spine ${pin.runtime}`);
    return ensureGenshinRuntime(pin.aliasOf, { cacheDir, pins, seen: [...seen, slug] });
  }
  const dir = cacheDirFor(cacheDir);
  const out = path.join(dir, `core-${pin.core.slice(0, 16)}.js`);
  if (fs.existsSync(out) && sha256(fs.readFileSync(out)) === pin.core) return out;
  fs.mkdirSync(dir, { recursive: true });
  const chunkPath = path.join(dir, "chunks", `${slug}--${path.basename(new URL(pin.url).pathname)}`);
  let chunk = null;
  const tryBuf = (buf) => (buf && sha256(buf) === pin.sha256 ? buf : null);
  if (bundle) {
    const buf = fs.readFileSync(bundle);
    chunk = tryBuf(buf);
    if (!chunk) {
      const parsed = chunkFromExtractorBundle(buf);
      if (parsed) for (const c of parsed.candidates) chunk = chunk || tryBuf(c);
    }
    if (!chunk) throw new Error(`${bundle} does not contain the pinned chunk ${pin.sha256}`);
  }
  if (!chunk && fs.existsSync(chunkPath)) chunk = tryBuf(fs.readFileSync(chunkPath));
  if (!chunk) {
    const buf = await download(pin.url);
    if (sha256(buf) !== pin.sha256) {
      throw new Error(`${pin.url} changed: sha256 ${sha256(buf)} != pinned ${pin.sha256}. Review the page's current chunk before re-pinning.`);
    }
    chunk = buf;
  }
  fs.mkdirSync(path.dirname(chunkPath), { recursive: true });
  fs.writeFileSync(chunkPath, chunk);
  const { source } = buildGenshinCore(chunk.toString("utf8"));
  const got = sha256(Buffer.from(source));
  if (got !== pin.core) throw new Error(`built Genshin runtime for ${slug}: sha256 ${got} != pinned ${pin.core}`);
  fs.writeFileSync(out, source);
  return out;
}

/** Pin one event: chunk name from bundle.js (or --chunk), download, hash, build. */
export async function pinEvent(slug, { bundle, chunkName, pins = loadPins(), cacheDir, pageUrl } = {}) {
  let name = chunkName;
  let local = null;
  if (bundle && fs.existsSync(bundle)) {
    const parsed = chunkFromExtractorBundle(fs.readFileSync(bundle));
    if (parsed) {
      name = name || parsed.name;
      local = parsed.candidates;
    }
  }
  if (!name) throw new Error(`${slug}: chunk name unknown (pass --chunk vendors_x.js or a bundle.js)`);
  const base = pageUrl ? new URL(".", pageUrl).href : `${EVENT_BASE}${slug}/`;
  const url = new URL(name, base).href;
  let chunk;
  try {
    chunk = await download(url);
  } catch (error) {
    throw new Error(`${slug}: ${error.message}`);
  }
  if (local && !local.some((c) => sha256(c) === sha256(chunk))) {
    process.stderr.write(`warning: ${slug}: downloaded ${name} differs from the extractor's bundle.js copy\n`);
  }
  const { source, runtime, stubs } = buildGenshinCore(chunk.toString("utf8"));
  const pin = { url, sha256: sha256(chunk), core: sha256(Buffer.from(source)), runtime };
  pins.pages[slug] = pin;
  const dir = cacheDirFor(cacheDir);
  fs.mkdirSync(path.join(dir, "chunks"), { recursive: true });
  fs.writeFileSync(path.join(dir, "chunks", `${slug}--${name}`), chunk);
  fs.writeFileSync(path.join(dir, `core-${pin.core.slice(0, 16)}.js`), source);
  return { slug, ...pin, stubs };
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = { pin: [], events: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--event") opt.events.push(argv[++i]);
    else if (a === "--pin") opt.pin.push(argv[++i]);
    else if (a === "--pin-from") opt.pinFrom = argv[++i];
    else if (a === "--bundle") opt.bundle = argv[++i];
    else if (a === "--chunk") opt.chunk = argv[++i];
    else if (a === "--cache") opt.cacheDir = argv[++i];
    else if (a === "--list") opt.list = true;
    else if (a === "--events") opt.eventsFile = argv[++i];
    else if (a === "--alias") opt.alias = argv[++i];
    else if (a === "--reason") opt.reason = argv[++i];
    else if (a === "--help" || a === "-h") {
      process.stdout.write("node scripts/genshin-runtime.mjs --event SLUG | --pin SLUG [--bundle FILE|--chunk NAME] | --pin-from DIR | --list\n");
      return;
    } else throw new Error(`Unexpected argument: ${a}`);
  }
  const pins = loadPins();
  if (opt.list) {
    for (const [slug, pin] of Object.entries(pins.pages)) {
      process.stdout.write(pin.aliasOf
        ? `${slug}\t${pin.runtime}\talias of ${pin.aliasOf}\t${pin.reason}\n`
        : `${slug}\t${pin.runtime}\t${pin.core.slice(0, 16)}\t${pin.url}\n`);
    }
    return;
  }
  if (opt.alias) {
    const [slug, target] = opt.alias.split("=");
    if (!slug || !target || !pins.pages[target] || pins.pages[target].aliasOf) throw new Error("--alias SLUG=PINNED_SLUG (target must be a real pin)");
    if (!opt.reason) throw new Error("--alias needs --reason");
    pins.pages[slug] = { aliasOf: target, runtime: pins.pages[target].runtime, reason: opt.reason };
    savePins(pins);
    process.stdout.write(`${slug} -> ${target} (spine ${pins.pages[target].runtime})\n`);
  }
  const toPin = [...opt.pin.map((slug) => ({ slug, bundle: opt.bundle }))];
  if (opt.pinFrom) {
    for (const slug of fs.readdirSync(opt.pinFrom).sort()) {
      const bundle = path.join(opt.pinFrom, slug, "bundle.js");
      if (fs.existsSync(bundle) && !pins.pages[slug]) toPin.push({ slug, bundle });
    }
  }
  // Page URLs (old events live on webstatic(-sea).mihoyo.com) come from the extractor's events.json.
  const eventsFile = opt.eventsFile || (opt.pinFrom ? path.join(opt.pinFrom, "..", "events.json") : null);
  const pageUrls = {};
  if (eventsFile && fs.existsSync(eventsFile)) {
    for (const ev of JSON.parse(fs.readFileSync(eventsFile, "utf8"))) if (ev && ev.slug && ev.url) pageUrls[ev.slug] = ev.url;
  }
  let failed = false;
  for (const { slug, bundle } of toPin) {
    try {
      const pin = await pinEvent(slug, { bundle, chunkName: opt.chunk, pins, cacheDir: opt.cacheDir, pageUrl: pageUrls[slug] });
      process.stdout.write(`pinned ${slug}: spine ${pin.runtime} core ${pin.core.slice(0, 16)} (stubbed: ${pin.stubs.join(",") || "-"})\n`);
    } catch (error) {
      failed = true;
      process.stderr.write(`pin ${slug} failed: ${error.message}\n`);
    }
  }
  if (toPin.length) savePins(pins);
  for (const slug of opt.events) process.stdout.write(`${await ensureGenshinRuntime(slug, { cacheDir: opt.cacheDir, bundle: opt.bundle, pins })}\n`);
  if (failed) process.exitCode = 1;
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invoked) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
