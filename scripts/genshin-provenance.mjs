#!/usr/bin/env node
/**
 * Provenance of the Genshin skeleton JSON: is every catalog skeleton the same data the
 * official event page embeds in its bundle?
 *
 * anim-check compares the viewer with the page's own Spine runtime, but it feeds both the
 * catalog's JSON. If the extractor rewrote that JSON (spine_extractor_core.py multiplied every
 * attachment's scaleX/scaleY by 1/atlas `scale:`), both sides draw the same wrong picture and
 * the check passes. This script closes that gap by comparing the data itself with the page.
 *
 * Source: the extractor's copy of each page bundle, <src>/<event>/bundle.js (default
 * /workspace/genshin-spine/out). Spine JSON is found as object literals that start with a
 * `skeleton` key (`{skeleton:{hash:...`, webpack 5) and as `JSON.parse('...')` modules
 * (webpack 4). Comparison is on canonical data (sorted keys), so formatting does not matter.
 *
 * Status per model:
 *   match       identical to a skeleton in the page bundle
 *   rescaled    the extractor's 1/atlas-scale rewrite of a bundle skeleton (broken: regions
 *               draw 1/scale too large)
 *   differs     the bundle has this skeleton (same skeleton.hash) with different data
 *   unverified  no bundle copy, or the bundle does not embed this skeleton (loaded by URL)
 *
 *   node scripts/genshin-provenance.mjs [--src DIR] [--root DIR] [--json] [--event slug,...]
 *
 * Exit 0 when nothing is `rescaled` / `differs`, 1 otherwise, 2 on a setup error.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { atlasScaleOf, canonicalJson, undoAtlasScaleInjection } from "./import-genshin-events.mjs";

const DEFAULT_SRC = "/workspace/genshin-spine/out";

/** End index (inclusive) of the bracketed literal starting at `start`, or -1. */
function literalEnd(s, start) {
  let depth = 0;
  let quote = null;
  for (let k = start; k < s.length; k++) {
    const c = s[k];
    if (quote) {
      if (c === "\\") k++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

function evalLiteral(text) {
  // Data-only literals cut from a minified bundle the extractor downloaded; evaluated in an
  // isolated Function scope with no arguments.
  return new Function(`"use strict"; return (${text});`)();
}

/** Every Spine skeleton JSON embedded in a page bundle. */
export function bundleSkeletons(text) {
  const out = [];
  // webpack 4: e.exports=JSON.parse('{"skeleton":...}')
  const parseRe = /JSON\.parse\((['"])(\{\\?"skeleton\\?"[\s\S]*?[^\\])\1\)/g;
  let m;
  while ((m = parseRe.exec(text))) {
    try {
      const str = evalLiteral(m[1] + m[2] + m[1]);
      const data = JSON.parse(str);
      if (data && data.skeleton) out.push(data);
    } catch {
      // not a spine module
    }
  }
  // object literals whose first key is skeleton (webpack 5 / esbuild)
  const objRe = /\{\s*(?:skeleton|"skeleton")\s*:\s*\{/g;
  while ((m = objRe.exec(text))) {
    const end = literalEnd(text, m.index);
    if (end < 0) continue;
    try {
      const data = evalLiteral(text.slice(m.index, end + 1));
      if (data && data.skeleton && (data.bones || data.slots)) out.push(data);
    } catch {
      // inside a string or not a plain literal
    }
  }
  // A JSON.parse module's text also matches the literal pass: keep one copy of each.
  const seen = new Set();
  return out.filter((d) => {
    const key = canonicalJson(d);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Provenance status of one skeleton against the bundle's skeletons (see header). */
export function provenanceStatus(data, atlasText, bundle) {
  if (!bundle) return { status: "unverified", reason: "no bundle copy" };
  const key = canonicalJson(data);
  if (bundle.keys.has(key)) return { status: "match" };
  const undone = undoAtlasScaleInjection(data, atlasScaleOf(atlasText));
  if (undone && bundle.keys.has(canonicalJson(undone))) {
    return { status: "rescaled", reason: `every attachment scaled by 1/atlas scale (${atlasScaleOf(atlasText)})` };
  }
  const hash = data && data.skeleton && data.skeleton.hash;
  if (hash && bundle.hashes.has(hash)) return { status: "differs", reason: `bundle has skeleton.hash ${hash} with different data` };
  return { status: "unverified", reason: "skeleton not embedded in the bundle" };
}

export function loadBundle(file) {
  if (!fs.existsSync(file)) return null;
  const skeletons = bundleSkeletons(fs.readFileSync(file, "utf8"));
  return {
    count: skeletons.length,
    keys: new Set(skeletons.map(canonicalJson)),
    hashes: new Set(skeletons.map((d) => d.skeleton && d.skeleton.hash).filter(Boolean)),
  };
}

/** Status of every Genshin event model (character variants share their files). */
export function checkProvenance({ root = process.cwd(), src = DEFAULT_SRC, events = null } = {}) {
  const catalog = JSON.parse(fs.readFileSync(path.join(root, "data/catalog.json"), "utf8"));
  const ip = (catalog.ips || []).find((i) => i.id === "genshin");
  if (!ip) throw new Error("no genshin IP in the catalog");
  const results = [];
  for (const ev of ip.events || []) {
    if (events && !events.includes(ev.id)) continue;
    const bundle = loadBundle(path.join(src, ev.id, "bundle.js"));
    for (const m of ev.models || []) {
      const rec = { event: ev.id, model: m.id, skeleton: m.skeleton, character: m.character || null };
      if (m.format !== "json") Object.assign(rec, { status: "unverified", reason: "binary skeleton" });
      else {
        const data = JSON.parse(fs.readFileSync(path.join(root, m.skeleton), "utf8").replace(/^﻿/, ""));
        Object.assign(rec, provenanceStatus(data, fs.readFileSync(path.join(root, m.atlas), "utf8"), bundle));
      }
      results.push(rec);
    }
  }
  return results;
}

function main() {
  const argv = process.argv.slice(2);
  const opt = { root: process.cwd(), src: DEFAULT_SRC, json: false, events: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--src") opt.src = argv[++i];
    else if (a === "--root") opt.root = argv[++i];
    else if (a === "--json") opt.json = true;
    else if (a === "--event") opt.events = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--help" || a === "-h") {
      process.stdout.write("node scripts/genshin-provenance.mjs [--src DIR] [--root DIR] [--event slug,...] [--json]\n");
      return;
    } else {
      process.stderr.write(`unknown argument ${a}\n`);
      process.exitCode = 2;
      return;
    }
  }
  if (!fs.existsSync(opt.src)) {
    process.stderr.write(`genshin-provenance: source folder missing: ${opt.src}\n`);
    process.exitCode = 2;
    return;
  }
  const results = checkProvenance(opt);
  const tally = {};
  for (const r of results) tally[r.status] = (tally[r.status] || 0) + 1;
  const bad = results.filter((r) => r.status === "rescaled" || r.status === "differs");
  if (opt.json) process.stdout.write(`${JSON.stringify({ tally, results }, null, 1)}\n`);
  else {
    process.stdout.write(`${results.length} model(s): ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(", ")}\n`);
    for (const r of results) if (r.status !== "match") process.stdout.write(`${r.status.padEnd(10)} ${r.event}/${r.model}${r.character ? ` (${r.character})` : ""}: ${r.reason}\n`);
  }
  process.exitCode = bad.length ? 1 : 0;
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invoked) main();
