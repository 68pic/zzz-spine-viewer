#!/usr/bin/env node
/**
 * Build the reference Spine runtime used by scripts/anim-check.py.
 *
 * The official ZZZ site (zenless.hoyoverse.com) plays these skeletons with a
 * spine-core 4.2 bundled into its page chunk, with a JSON reader patched to
 * read Spine 4.1 bone inheritance. We compare the viewer against that exact
 * runtime. The chunk is not committed: this script downloads it from a pinned
 * URL, checks its sha256, pulls out the spine-core webpack module, and writes a
 * standalone script that defines the global `officialSpine`.
 *
 *   node scripts/official-runtime.mjs                 # prints the cached path
 *   node scripts/official-runtime.mjs --bundle FILE   # use a local copy of the chunk
 *   node scripts/official-runtime.mjs --cache DIR     # default .cache/spine-reference
 *
 * Both the download and the built file are verified against pinned hashes, so
 * the reference is the same on every machine. Exit code 1 on any mismatch.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

export const OFFICIAL_BUNDLE = {
  url: "https://act.hoyoverse.com/puzzle/zzz/pz_lflj2pdgML/557.2be27ac7.js",
  sha256: "012e73007fc31dabdb14864f5aaf4bdbf4a7d33624fb4cc36fe049a747648da8",
  moduleId: "94939",
};
export const OFFICIAL_CORE_SHA256 = "1cfce9e22e3810f99b2544813f8a02138d02cc1a8dc3f5788e0885c15d2b3571";
export const OFFICIAL_CORE_NAME = "official-spine-core.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** Return the source of webpack module `moduleId` from a chunk file. */
export function extractModule(chunkSource, moduleId) {
  const mods = {};
  const self = { webpackChunk_puzzle_render_template: { push: (chunk) => Object.assign(mods, chunk[1]) } };
  const sandbox = { self, window: self, console: { log() {}, warn() {}, error() {} } };
  vm.createContext(sandbox);
  vm.runInContext(chunkSource, sandbox, { filename: "official-chunk.js", timeout: 30000 });
  if (!mods[moduleId]) throw new Error(`official chunk has no module ${moduleId}`);
  const src = mods[moduleId].toString();
  if (!src.includes("SkeletonJson:fn")) throw new Error(`module ${moduleId} is not the spine-core module`);
  return src;
}

/** Wrap the spine-player module's inner spine-core as a standalone global. */
export function buildCore(moduleSource) {
  const hook = 'n.p="",n(n.s=28)';
  if (!moduleSource.includes(hook)) throw new Error("spine module bootstrap hook not found");
  const src = moduleSource.replace(hook, 'n.p="",(globalThis.__spineMods=t,globalThis.__spineReq=n,{})');
  const stub = new Proxy(function () {}, {
    get: (target, key) => (key === Symbol.toPrimitive ? () => "" : stub),
    apply: () => stub,
    construct: () => ({}),
  });
  const sandbox = { self: {}, console: { log() {}, warn() {}, error() {} }, globalThis: null };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const fn = vm.runInContext(`(${src})`, sandbox, { timeout: 30000 });
  const m = { exports: {} };
  fn(m, m.exports, () => stub);
  const mods = sandbox.__spineMods;
  const idx = mods.findIndex((f) => f.toString().includes("SkeletonJson:fn"));
  if (idx < 0) throw new Error("inner spine-core module not found");
  return `(function(){function P(){return new Proxy({},{get:function(o,k){if(!(k in o))o[k]=function(){};return o[k]}})}var i=P(),r=P(),o=P(),a=P(),s=P();var mods=[];var cache={};function n(i){if(cache[i])return cache[i].exports;var m=cache[i]={exports:{}};mods[i].call(m.exports,m,m.exports,n);return m.exports}
n.d=function(e,k,g){if(!Object.prototype.hasOwnProperty.call(e,k))Object.defineProperty(e,k,{enumerable:true,get:g})};n.r=function(e){Object.defineProperty(e,"__esModule",{value:true})};n.o=function(o,p){return Object.prototype.hasOwnProperty.call(o,p)};
${mods.map((f, i) => `mods[${i}]=${f.toString()};`).join("\n")}
globalThis.officialSpine=n(${idx});})();`;
}

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function ensureOfficialRuntime({ cacheDir, bundle, force = false } = {}) {
  const dir = path.resolve(cacheDir || path.join(repoRoot, ".cache", "spine-reference"));
  const out = path.join(dir, OFFICIAL_CORE_NAME);
  if (!force && fs.existsSync(out) && sha256(fs.readFileSync(out)) === OFFICIAL_CORE_SHA256) return out;

  fs.mkdirSync(dir, { recursive: true });
  const chunkPath = path.join(dir, path.basename(new URL(OFFICIAL_BUNDLE.url).pathname));
  let chunk;
  if (bundle) chunk = fs.readFileSync(bundle);
  else if (fs.existsSync(chunkPath)) chunk = fs.readFileSync(chunkPath);
  if (!chunk || sha256(chunk) !== OFFICIAL_BUNDLE.sha256) {
    if (bundle) throw new Error(`${bundle} sha256 ${sha256(chunk)} != pinned ${OFFICIAL_BUNDLE.sha256}`);
    chunk = await download(OFFICIAL_BUNDLE.url);
    if (sha256(chunk) !== OFFICIAL_BUNDLE.sha256) {
      throw new Error(`${OFFICIAL_BUNDLE.url} changed: sha256 ${sha256(chunk)} != pinned ${OFFICIAL_BUNDLE.sha256}. ` +
        "Find the official page's current spine chunk, review it, and update OFFICIAL_BUNDLE and OFFICIAL_CORE_SHA256.");
    }
  }
  fs.writeFileSync(chunkPath, chunk);
  const core = buildCore(extractModule(chunk.toString("utf8"), OFFICIAL_BUNDLE.moduleId));
  const got = sha256(Buffer.from(core));
  if (got !== OFFICIAL_CORE_SHA256) throw new Error(`built reference runtime sha256 ${got} != pinned ${OFFICIAL_CORE_SHA256}`);
  fs.writeFileSync(out, core);
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--force") opt.force = true;
    else if (argv[i] === "--bundle") opt.bundle = argv[++i];
    else if (argv[i] === "--cache") opt.cacheDir = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") {
      process.stdout.write("node scripts/official-runtime.mjs [--cache DIR] [--bundle FILE] [--force]\n");
      return;
    } else throw new Error(`Unexpected argument: ${argv[i]}`);
  }
  process.stdout.write(`${await ensureOfficialRuntime(opt)}\n`);
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invoked) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
