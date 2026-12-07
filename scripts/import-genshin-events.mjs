#!/usr/bin/env node
/**
 * Import Genshin Impact web-event Spine sets into the catalog (IP `genshin`).
 *
 * Input (--src, default /workspace/genshin-spine):
 *   out/<event-slug>/result.json            extractor summary (sets[], spine[] per set)
 *   out/<event-slug>/organized/<set>/...    json + atlas + texture pages
 *   events.json                              [{ slug, url, en, ja?, date }]
 *   characters.json (optional)               [{ id, ja, en, cn, release_date, sets: [{ event, set, label }] }]
 *
 * Every event becomes `ips[genshin].events[]` with one model per importable set
 * (characters, NPCs, props, backgrounds, effects). characters.json picks the
 * playable characters; their sets become `ips[genshin].characters[].variants[]`
 * that point at the same files as the event models.
 *
 * A set is imported when it is complete (skeleton + atlas + every atlas page
 * present with the size the atlas declares) and its Spine version is supported
 * (scripts/spine-version.mjs: 4.1 / 4.2 JSON, 4.2 .skel). Everything else is
 * listed in data/genshin-skipped.json with the reason, as are `_mismatch` and
 * sets byte-identical to another set of the same event (`*_02`, `*_03` copies).
 * A set byte-identical to one in another event is kept in that event's model
 * list but points at the files already stored. Texture pages are stored once
 * per content hash (data/genshin-textures.json maps source sha256 -> stored
 * file); scripts/genshin-textures.py may later swap a stored PNG for a
 * pixel-identical lossless WebP, and re-imports keep using it.
 *
 * The extractor's "pair" step rewrites JSON when the atlas has `scale:` (every attachment's
 * scaleX/scaleY multiplied by 1/scale). Such a set is replaced by the unmodified copy of the
 * same skeleton that the extractor also wrote (fallback `*_02` folder or `_mismatch`); the
 * rewritten copy is never imported (data/genshin-skipped.json `restoredExtractorScale`).
 *
 * Skeleton JSON is copied byte-identical. Atlases are copied except for page
 * lines, which name the stored texture file (relative to the atlas).
 *
 *   node scripts/import-genshin-events.mjs [--src DIR] [--event slug,slug] [--dry-run] [--json]
 *
 * Re-runnable: new event folders are added, existing models keep their framing.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { analyzeSkeletonFile } from "./spine-version.mjs";
import { loadPins } from "./genshin-runtime.mjs";
import {
  animationNames,
  atlasPages,
  atlasScaleOf,
  canonicalJson,
  undoAtlasScaleInjection,
  chooseAnimation,
  imageSize,
  loadCatalog,
  pickAtlas,
  pickSkeleton,
  readJson,
  relPosix,
  safeId,
  writeCatalog,
} from "./import-spine.mjs";

export { atlasScaleOf, canonicalJson, undoAtlasScaleInjection };

export const GENSHIN_IP = {
  id: "genshin",
  name: "Genshin Impact",
  shortName: "原神",
  names: { ja: "原神", en: "Genshin Impact", cn: "原神" },
  accent: "#5fd3e6",
  modes: ["character", "event"],
  animationPicker: true,
  framingProfile: "fit",
};

const DEFAULT_SRC = "/workspace/genshin-spine";
const ASSET_ROOT = "assets/genshin/events";
const SKIPPED_PATH = "data/genshin-skipped.json";
const TEXTURES_PATH = "data/genshin-textures.json";

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function parseArgs(argv) {
  const out = { dryRun: false, json: false, events: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (["--src", "--root", "--catalog", "--event", "--characters"].includes(a)) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${a}`);
      if (a === "--event") out.events = v.split(",").map((s) => s.trim()).filter(Boolean);
      else out[a.slice(2)] = v;
    } else throw new Error(`Unexpected argument: ${a}`);
  }
  return out;
}

/** "e20240126xianyun-yzdnly" -> "2024-01-26" (events.json `date` wins). */
export function dateFromSlug(slug) {
  const m = /(?:^|[^0-9])(20\d{2})(\d{2})(\d{2})/.exec(slug);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function readOptionalJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return readJson(file);
}

/**
 * Atlas text with page names replaced by placeholders, so two atlases that differ
 * only in their page file names (foo_02.png vs foo.png) compare equal.
 */
function atlasShape(text) {
  const names = new Set(atlasPages(text).map((p) => p.name));
  return String(text)
    .split(/\r?\n/)
    .map((line) => (names.has(line.trim()) && !/^\s/.test(line) ? "#page" : line))
    .join("\n");
}

/** Indices of atlas page header lines (a non-indented line followed by `size:`). */
function pageLineIndices(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || /^\s/.test(line)) continue;
    let next = "";
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim()) {
        next = lines[j].trim();
        break;
      }
    }
    if (/^size:/.test(next)) out.push(i);
  }
  return out;
}

/** Rewrite the page lines of an atlas (keeps newline style and every other byte). */
export function rewriteAtlasPages(text, mapping) {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  for (const i of pageLineIndices(lines)) {
    const name = lines[i].trim();
    if (mapping[name]) lines[i] = mapping[name];
  }
  return lines.join(newline);
}

/** Duration of each animation in skeleton JSON (latest key time anywhere in it). */
export function animationDurations(data) {
  const out = {};
  const walk = (node) => {
    let max = 0;
    if (Array.isArray(node)) for (const item of node) max = Math.max(max, walk(item));
    else if (node && typeof node === "object") {
      if (typeof node.time === "number" && Number.isFinite(node.time)) max = Math.max(max, node.time);
      for (const value of Object.values(node)) if (value && typeof value === "object") max = Math.max(max, walk(value));
    }
    return max;
  };
  for (const [name, anim] of Object.entries((data && data.animations) || {})) out[name] = walk(anim);
  return out;
}

/** chooseAnimation(), but never a zero-length pose when the skeleton has a moving animation. */
export function chooseGenshinAnimation(names, durations, preferred) {
  const moving = names.filter((name) => (durations[name] || 0) > 0);
  if (preferred && names.includes(preferred) && (durations[preferred] > 0 || !moving.length)) return preferred;
  return chooseAnimation(moving.length ? moving : names, null);
}

/**
 * Scale factor when an image is the atlas page uniformly shrunk (both sides by the same
 * factor < 1, up to rounding), else null.
 */
export function uniformScale(size, page) {
  const rx = size.width / page.width;
  const ry = size.height / page.height;
  if (!(rx > 0.2 && rx < 1 && ry > 0.2 && ry < 1)) return null;
  // Each side was rounded on its own; allow 1.5 px on the shorter side.
  return Math.abs(rx - ry) <= 1.5 / Math.min(size.width, size.height) ? Math.min(rx, ry) : null;
}

/** Region names an atlas defines (non-indented lines that are not pages or page fields). */
export function atlasRegionNames(text) {
  const lines = String(text).split(/\r?\n/);
  const pages = new Set(pageLineIndices(lines));
  const names = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s/.test(line) || pages.has(i) || line.includes(":")) continue;
    names.add(line.trim());
  }
  return names;
}

/** Atlas regions the skeleton's region / mesh attachments need (sequences are not checked). */
export function requiredRegions(data) {
  const out = new Set();
  for (const skin of Array.isArray(data && data.skins) ? data.skins : []) {
    for (const slot of Object.values(skin.attachments || {})) {
      for (const [name, att] of Object.entries(slot || {})) {
        const type = (att && att.type) || "region";
        if (!["region", "mesh", "linkedmesh"].includes(type) || (att && att.sequence)) continue;
        out.add((att && att.path) || (att && att.name) || name);
      }
    }
  }
  return out;
}

/**
 * Every skeleton JSON under organized/ of one event, by canonical data
 * (the extractor's fallback step and `_mismatch` keep unmodified copies).
 */
export function eventJsonIndex(organizedDir) {
  const index = new Map();
  if (!fs.existsSync(organizedDir)) return index;
  for (const entry of fs.readdirSync(organizedDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(organizedDir, entry.name);
    for (const file of fs.readdirSync(dir).sort()) {
      if (!file.toLowerCase().endsWith(".json")) continue;
      const full = path.join(dir, file);
      try {
        const key = canonicalJson(JSON.parse(fs.readFileSync(full, "utf8").replace(/^\uFEFF/, "")));
        if (!index.has(key)) index.set(key, full);
      } catch {
        // not JSON; inspectSet reports it for its own set
      }
    }
  }
  return index;
}

/**
 * When `info` (inspectSet result) is the extractor's atlas-scale-rewritten copy, switch it to
 * the unmodified bytes from `index` (eventJsonIndex). Returns
 *   null                       not rewritten (nothing to do)
 *   { restoredFrom }           info.skeletonBuf / contentKey now hold the unmodified JSON
 *   { error }                  rewritten, but no unmodified copy exists in the event
 */
export function restoreExtractorScale(info, index) {
  if (info.format !== "json") return null;
  const scale = atlasScaleOf(info.atlasText);
  let data;
  try {
    data = JSON.parse(info.skeletonBuf.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  const undone = undoAtlasScaleInjection(data, scale);
  if (!undone) return null;
  const clean = index.get(canonicalJson(undone));
  if (!clean) {
    return { error: `extractor rewrote every attachment's scaleX/scaleY by 1/atlas scale (${scale}); no unmodified copy of this skeleton in the event` };
  }
  info.skeletonBuf = fs.readFileSync(clean);
  info.contentKey = contentKeyOf(info.skeletonBuf, info.atlasText, info.pages);
  return { restoredFrom: clean };
}

function contentKeyOf(skeletonBuf, atlasText, pages) {
  return sha256(
    [sha256(skeletonBuf), sha256(Buffer.from(atlasShape(atlasText))), ...pages.map((p) => sha256(p.buf))].join(":")
  );
}

/** Inspect one extractor set: files, Spine version, completeness. Never throws. */
export function inspectSet(dir, { pageRuntime = null } = {}) {
  const res = { ok: false, reason: null, spine: null };
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    res.reason = "set folder missing";
    return res;
  }
  let skeletonPath;
  let atlasPath;
  try {
    skeletonPath = pickSkeleton(dir);
  } catch {
    res.reason = "no skeleton (.json/.skel)";
    return res;
  }
  try {
    atlasPath = pickAtlas(dir, skeletonPath);
  } catch {
    res.reason = "no atlas";
    return res;
  }
  const spine = analyzeSkeletonFile(skeletonPath, { pageRuntime });
  res.spine = spine;
  res.skeletonPath = skeletonPath;
  res.atlasPath = atlasPath;
  if (!spine.ok) {
    res.reason = `unsupported Spine data: ${spine.errors.join("; ")}`;
    return res;
  }
  const atlasText = fs.readFileSync(atlasPath, "utf8");
  const pages = atlasPages(atlasText);
  if (!pages.length) {
    res.reason = "atlas has no pages";
    return res;
  }
  const missing = [];
  const wrongSize = [];
  const scales = [];
  for (const page of pages) {
    const file = path.resolve(path.dirname(atlasPath), page.name);
    if (!fs.existsSync(file)) {
      missing.push(page.name);
      continue;
    }
    page.file = file;
    page.buf = fs.readFileSync(file);
    const size = imageSize(page.buf);
    if (size && size.width === page.width && size.height === page.height) continue;
    const scale = size ? uniformScale(size, page) : null;
    if (scale) scales.push(scale);
    else wrongSize.push(`${page.name} is ${size ? `${size.width}x${size.height}` : "unreadable"}, atlas says ${page.width}x${page.height}`);
  }
  if (missing.length) {
    res.reason = `incomplete: texture page(s) missing: ${missing.join(", ")}`;
    return res;
  }
  if (wrongSize.length) {
    res.reason = `incomplete: ${wrongSize.join("; ")}`;
    return res;
  }
  const skeletonBuf = fs.readFileSync(skeletonPath);
  let names = [];
  let durations = {};
  if (spine.kind === "json") {
    try {
      const data = JSON.parse(skeletonBuf.toString("utf8").replace(/^\uFEFF/, ""));
      names = animationNames(data);
      durations = animationDurations(data);
      const regions = atlasRegionNames(atlasText);
      const lacking = [...requiredRegions(data)].filter((r) => !regions.has(r));
      if (lacking.length) {
        res.reason = `incomplete: atlas lacks region(s) the skeleton uses: ${lacking.slice(0, 8).join(", ")}${lacking.length > 8 ? ` (+${lacking.length - 8})` : ""}`;
        return res;
      }
    } catch (error) {
      res.reason = `skeleton JSON unreadable: ${error.message}`;
      return res;
    }
  }
  res.ok = true;
  // Pages the page served downscaled by one uniform factor (e.g. 0.65). UVs are relative to
  // the atlas `size:`, so they draw exactly as on the official page, at lower resolution.
  if (scales.length) res.textureScale = Math.round(Math.min(...scales) * 1000) / 1000;
  res.atlasText = atlasText;
  res.pages = pages;
  res.skeletonBuf = skeletonBuf;
  res.animations = names;
  res.durations = durations;
  res.format = spine.kind === "skel" ? "skel" : "json";
  res.contentKey = contentKeyOf(skeletonBuf, atlasText, pages);
  return res;
}

function writeIfChanged(file, buf, dryRun, written) {
  if (fs.existsSync(file) && fs.readFileSync(file).equals(buf)) return;
  written.push(file);
  if (dryRun) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
}

function eventTitle(ev) {
  return (ev.title && (ev.title.ja || ev.title.en)) || ev.id;
}

/** Stable, unique id for a character variant that comes from an event model. */
export function variantIdFor(eventId, modelId) {
  const date = dateFromSlug(eventId);
  const base = `${date ? date.replace(/-/g, "") : safeId(eventId, "event")}-${modelId}`;
  return safeId(base, "variant");
}

function upsertGenshinIp(catalog) {
  let ip = catalog.ips.find((item) => item.id === GENSHIN_IP.id);
  if (!ip) {
    ip = { ...GENSHIN_IP, names: { ...GENSHIN_IP.names }, modes: [...GENSHIN_IP.modes], characters: [], events: [] };
    catalog.ips.push(ip);
    if (!catalog.defaultIp) catalog.defaultIp = ip.id;
  }
  if (!Array.isArray(ip.characters)) ip.characters = [];
  if (!Array.isArray(ip.events)) ip.events = [];
  if (!Array.isArray(ip.modes)) ip.modes = [...GENSHIN_IP.modes];
  if (ip.animationPicker === undefined) ip.animationPicker = true;
  if (ip.framingProfile === undefined) ip.framingProfile = GENSHIN_IP.framingProfile;
  return ip;
}

export function importGenshinEvents(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const src = path.resolve(options.src || DEFAULT_SRC);
  const outDir = path.join(src, "out");
  const catalogPath = path.resolve(root, options.catalog || path.join("data", "catalog.json"));
  const dryRun = Boolean(options.dryRun);
  if (!fs.existsSync(outDir)) throw new Error(`No extractor output at ${outDir}`);

  const eventsMeta = new Map();
  for (const ev of readOptionalJson(path.join(src, "events.json"), [])) if (ev && ev.slug) eventsMeta.set(ev.slug, ev);
  // Official Japanese event names researched separately: { "<slug>": { "ja", "source" } | null }.
  const jaNames = readOptionalJson(path.join(src, "event-names-ja.json"), {});
  for (const [slug, entry] of Object.entries(jaNames || {})) {
    if (!entry || !entry.ja) continue;
    const meta = eventsMeta.get(slug) || { slug };
    if (!meta.ja) eventsMeta.set(slug, { ...meta, ja: entry.ja });
  }
  const charactersPath = path.resolve(options.characters || path.join(src, "characters.json"));
  const characterSpecs = readOptionalJson(charactersPath, null);

  const catalog = loadCatalog(catalogPath);
  const ip = upsertGenshinIp(catalog);
  const texturesPath = path.join(root, TEXTURES_PATH);
  const textures = readOptionalJson(texturesPath, { version: 1, textures: {} });
  const previousEvents = new Map(ip.events.map((ev) => [ev.id, ev]));
  const previousSkipped = readOptionalJson(path.join(root, SKIPPED_PATH), { skipped: [] });

  const slugs = fs
    .readdirSync(outDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(outDir, e.name, "result.json")))
    .map((e) => e.name)
    .filter((slug) => !options.events || options.events.includes(slug))
    .sort();

  const written = [];
  const skipped = [];
  const restored = []; // sets whose extractor-rewritten JSON was replaced by the unmodified copy
  const reframe = new Set(); // skeleton paths whose stored JSON changed by that restore (old framing invalid)
  const byContent = new Map(); // contentKey -> stored model (first occurrence, any event)
  // Seed with models of events not being re-imported, so cross-event sharing stays stable.
  const keepEvents = ip.events.filter((ev) => !slugs.includes(ev.id));
  for (const ev of keepEvents) for (const model of ev.models || []) if (model.contentKey) byContent.set(model.contentKey, model);

  const pins = loadPins().pages;
  const importedEvents = [];
  for (const slug of slugs) {
    // Models of pages that shipped a spine 4.0 runtime are read like that page read them
    // (js/app.js normalizeSkeletonJson reader "4.0").
    const pageRuntime = pins[slug] ? pins[slug].runtime : null;

    const result = readJson(path.join(outDir, slug, "result.json"));
    const meta = eventsMeta.get(slug) || {};
    const previous = previousEvents.get(slug);
    const prevModels = new Map(((previous && previous.models) || []).map((m) => [m.set, m]));
    const ev = {
      id: slug,
      date: meta.date || dateFromSlug(slug),
      title: { en: meta.en || meta.title || slug, ...(meta.ja ? { ja: meta.ja } : {}), ...(meta.cn ? { cn: meta.cn } : {}) },
      url: meta.url || result.url || null,
      models: [],
    };
    const seenInEvent = new Map(); // contentKey -> model id
    let jsonIndex = null; // canonical skeleton JSON -> file, built on first need
    const usedIds = new Set();
    const sets = Array.isArray(result.sets) ? result.sets : [];
    for (const set of sets) {
      const name = String(set.name || "");
      const declared = (set.spine && set.spine[0]) || {};
      const skip = (reason, extra = {}) =>
        skipped.push({ event: slug, set: name, spineVersion: declared.spine_version || null, reason, ...extra });
      if (!name) continue;
      if (name === "_mismatch") {
        skip("extractor `_mismatch` bucket (files that matched no atlas)");
        continue;
      }
      const info = inspectSet(path.join(outDir, slug, "organized", name), { pageRuntime });
      if (!info.ok) {
        skip(info.reason, info.spine ? { spineVersion: info.spine.spineVersion || declared.spine_version || null } : {});
        continue;
      }
      if (info.format === "json" && atlasScaleOf(info.atlasText) !== 1) {
        if (!jsonIndex) jsonIndex = eventJsonIndex(path.join(outDir, slug, "organized"));
        const fix = restoreExtractorScale(info, jsonIndex);
        if (fix && fix.error) {
          skip(fix.error, { spineVersion: info.spine.spineVersion });
          continue;
        }
        if (fix) {
          info.restoredFrom = path.relative(path.join(outDir, slug, "organized"), fix.restoredFrom).split(path.sep).join("/");
          restored.push({ event: slug, set: name, from: info.restoredFrom });
        }
      }
      if (seenInEvent.has(info.contentKey)) {
        skip(`duplicate: byte-identical to ${seenInEvent.get(info.contentKey)} in the same event`, { spineVersion: info.spine.spineVersion });
        continue;
      }
      let id = safeId(name, "model");
      for (let n = 2; usedIds.has(id); n++) id = safeId(`${name}-${n}`, "model");
      usedIds.add(id);
      seenInEvent.set(info.contentKey, name);

      const prev = prevModels.get(name);
      const animation = chooseGenshinAnimation(info.animations, info.durations, prev ? prev.animation : null);
      const model = {
        id,
        set: name,
        label: name,
        skeleton: null,
        atlas: null,
        animation,
        format: info.format,
        spineVersion: info.spine.spineVersion,
        contentKey: info.contentKey,
      };
      if (pageRuntime === "4.0") model.reader = "4.0";
      else if (info.spine.format === "4.0") model.pageRuntime = pageRuntime; // 4.0 data a 4.2 page played
      if (info.textureScale) model.textureScale = info.textureScale;
      const shared = byContent.get(info.contentKey);
      if (shared) {
        model.skeleton = shared.skeleton;
        model.atlas = shared.atlas;
        model.sharedWith = shared.sharedWith || `${shared.event}/${shared.id}`;
      } else {
        const dir = path.join(root, ASSET_ROOT, slug, id);
        const skeletonDest = path.join(dir, path.basename(info.skeletonPath));
        const atlasDest = path.join(dir, path.basename(info.atlasPath));
        writeIfChanged(skeletonDest, info.skeletonBuf, dryRun, written);
        const mapping = {};
        for (const page of info.pages) {
          const hash = sha256(page.buf);
          let entry = textures.textures[hash];
          if (entry && !fs.existsSync(path.join(root, entry.path)) && !dryRun) entry = null;
          if (!entry) {
            const dest = path.join(dir, path.basename(page.name));
            writeIfChanged(dest, page.buf, dryRun, written);
            entry = { path: relPosix(root, dest), width: page.width, height: page.height, bytes: page.buf.length };
            textures.textures[hash] = entry;
          }
          mapping[page.name] = path.relative(path.dirname(atlasDest), path.join(root, entry.path)).split(path.sep).join("/");
        }
        writeIfChanged(atlasDest, Buffer.from(rewriteAtlasPages(info.atlasText, mapping)), dryRun, written);
        model.skeleton = relPosix(root, skeletonDest);
        model.atlas = relPosix(root, atlasDest);
      }
      // A restored skeleton draws differently: its old framing was measured on the wrong data.
      if (info.restoredFrom && prev && prev.contentKey && prev.contentKey !== model.contentKey) reframe.add(model.skeleton);
      if (prev && prev.skeleton === model.skeleton && !reframe.has(model.skeleton)) {
        if (prev.framing) model.framing = prev.framing;
        if (prev.label && prev.label !== prev.set) model.label = prev.label;
      }
      model.event = slug;
      byContent.set(info.contentKey, model);
      ev.models.push(model);
    }
    if (!pageRuntime && ev.models.length) {
      process.stderr.write(`warning: ${slug}: no pinned page runtime (node scripts/genshin-runtime.mjs --pin ${slug}); anim-check needs one\n`);
    }
    importedEvents.push(ev);
  }

  // Events: re-imported ones replace their previous entry; newest first.
  const events = [...keepEvents, ...importedEvents.filter((ev) => ev.models.length)];
  for (const ev of importedEvents) {
    if (!ev.models.length) skipped.push({ event: ev.id, set: null, spineVersion: null, reason: "event has no importable set" });
  }
  events.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || a.id.localeCompare(b.id));

  // Characters from characters.json (pure data input). Without it, existing characters stay.
  const modelIndex = new Map();
  for (const ev of events) for (const m of ev.models) modelIndex.set(`${ev.id}/${m.set}`, { ev, m }), modelIndex.set(`${ev.id}/${m.id}`, { ev, m });
  const characterIssues = [];
  if (Array.isArray(characterSpecs)) {
    const previousChars = new Map(ip.characters.map((c) => [c.id, c]));
    const chars = [];
    for (const spec of characterSpecs) {
      if (!spec || !spec.id) continue;
      const id = safeId(spec.id, "character");
      const prev = previousChars.get(id);
      const prevVariants = new Map(((prev && prev.variants) || []).map((v) => [v.id, v]));
      const variants = [];
      for (const ref of spec.sets || []) {
        const hit = modelIndex.get(`${ref.event}/${ref.set}`);
        if (!hit) {
          const why = skipped.find((s) => s.event === ref.event && s.set === ref.set);
          characterIssues.push({ character: id, event: ref.event, set: ref.set, reason: why ? why.reason : "set not found in the extractor output" });
          continue;
        }
        const { ev, m } = hit;
        const vid = variantIdFor(ev.id, m.id);
        if (variants.some((v) => v.id === vid)) continue;
        const pv = prevVariants.get(vid);
        const v = {
          id: vid,
          // characters.json labels may already be complete ("YYYY-MM-DD Title / set").
          label: ref.label && /^\d{4}-\d{2}-\d{2} /.test(ref.label)
            ? ref.label
            : `${ev.date || ""} ${eventTitle(ev)}${ref.label ? ` / ${ref.label}` : ""}`.trim(),
          skeleton: m.skeleton,
          atlas: m.atlas,
          animation: m.animation,
          format: m.format,
          spineVersion: m.spineVersion,
          event: ev.id,
          set: m.set,
        };
        if (m.reader) v.reader = m.reader;
        if (m.pageRuntime) v.pageRuntime = m.pageRuntime;
        if (m.textureScale) v.textureScale = m.textureScale;
        if (pv && pv.skeleton === v.skeleton && pv.framing && !reframe.has(v.skeleton)) v.framing = pv.framing;
        variants.push(v);
        m.character = id;
        m.label = ref.label && !/^\d{4}-\d{2}-\d{2} /.test(ref.label) ? `${m.set} (${ref.label})` : m.set;
      }
      if (!variants.length) {
        characterIssues.push({ character: id, event: null, set: null, reason: "no importable set; character not listed" });
        continue;
      }
      const iconRel = `assets/genshin/characters/${id}/icon.webp`;
      const character = {
        id,
        name: spec.ja || spec.en || id,
        names: { ja: spec.ja || "", en: spec.en || "", cn: spec.cn || "" },
        variants,
      };
      if (fs.existsSync(path.join(root, iconRel))) character.icon = iconRel;
      else if (prev && prev.icon && fs.existsSync(path.join(root, prev.icon))) character.icon = prev.icon;
      const date = spec.release_date && /^\d{4}-\d{2}-\d{2}$/.test(spec.release_date) ? spec.release_date : null;
      if (date) character.release_date = date;
      chars.push(character);
    }
    ip.characters = chars;
  }
  // Event models that show a character reuse that character variant's face framing.
  const charFraming = new Map();
  for (const c of ip.characters) for (const v of c.variants || []) if (v.framing) charFraming.set(v.skeleton, v.framing);
  for (const ev of events) {
    for (const m of ev.models) {
      if (m.character && charFraming.has(m.skeleton)) m.framing = charFraming.get(m.skeleton);
      else if (m.framing && m.framing.source !== "bounds" && !m.character) delete m.framing;
    }
  }
  // Scene layouts (scripts/genshin-scene-extract.py) survive a re-import while every model
  // they place is still in the event; otherwise the scene is dropped (extract it again).
  for (const ev of importedEvents) {
    const previous = previousEvents.get(ev.id);
    if (!previous || !previous.scene) continue;
    const ids = new Set(ev.models.map((m) => m.id));
    const layouts = Object.values(previous.scene.layouts || {});
    if (layouts.length && layouts.every((layout) => (layout.items || []).every((item) => ids.has(item.model)))) ev.scene = previous.scene;
    else process.stderr.write(`warning: ${ev.id}: scene dropped (a model it places is gone); run scripts/genshin-scene-extract.py --event ${ev.id}\n`);
  }
  ip.events = events;

  const skippedReport = {
    note: "Generated by scripts/import-genshin-events.mjs. Sets that were not imported, with the reason.",
    skipped: [
      ...(options.events ? (previousSkipped.skipped || []).filter((s) => !slugs.includes(s.event)) : []),
      ...skipped,
    ].sort((a, b) => a.event.localeCompare(b.event) || String(a.set).localeCompare(String(b.set))),
    characterSets: characterIssues,
    // Sets whose extractor copy had every attachment scaled by 1/atlas scale; the unmodified
    // copy of the same skeleton from the same event was imported instead.
    restoredExtractorScale: [
      ...(options.events ? (previousSkipped.restoredExtractorScale || []).filter((s) => !slugs.includes(s.event)) : []),
      ...restored,
    ].sort((a, b) => a.event.localeCompare(b.event) || a.set.localeCompare(b.set)),
  };
  // Prune files under assets/genshin/events that no model uses any more (sets that became
  // skipped, renamed models) and texture-manifest entries pointing at them.
  const pruned = [];
  if (!options.events) {
    const keep = new Set();
    for (const ev of events) {
      for (const m of ev.models) {
        keep.add(path.join(root, m.skeleton));
        const atlasAbs = path.join(root, m.atlas);
        keep.add(atlasAbs);
        const text = fs.existsSync(atlasAbs) ? fs.readFileSync(atlasAbs, "utf8") : "";
        for (const page of atlasPages(text)) keep.add(path.resolve(path.dirname(atlasAbs), page.name));
      }
    }
    const base = path.join(root, ASSET_ROOT);
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (!keep.has(full)) pruned.push(full);
      }
    };
    if (!dryRun) walk(base);
    for (const file of pruned) fs.rmSync(file);
    for (const [hash, entry] of Object.entries(textures.textures)) {
      if (!keep.has(path.join(root, entry.path))) delete textures.textures[hash];
    }
    if (!dryRun) {
      const removeEmpty = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) removeEmpty(path.join(dir, entry.name));
        if (dir !== base && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
      };
      if (fs.existsSync(base)) removeEmpty(base);
    }
  }
  let wroteCatalog = false;
  if (!dryRun) {
    wroteCatalog = writeCatalog(catalogPath, catalog);
    writeCatalog(path.join(root, SKIPPED_PATH), skippedReport);
    textures.note = "Generated. Source texture sha256 -> stored file (scripts/import-genshin-events.mjs, scripts/genshin-textures.py).";
    const sorted = { version: 1, note: textures.note, textures: {} };
    for (const key of Object.keys(textures.textures).sort()) sorted.textures[key] = textures.textures[key];
    writeCatalog(texturesPath, sorted);
  }
  const modelCount = events.reduce((n, ev) => n + ev.models.length, 0);
  return {
    ok: true,
    dryRun,
    events: events.map((ev) => ({ id: ev.id, date: ev.date, models: ev.models.length, shared: ev.models.filter((m) => m.sharedWith).length })),
    models: modelCount,
    characters: ip.characters.map((c) => ({ id: c.id, variants: c.variants.map((v) => v.id) })),
    charactersFile: Array.isArray(characterSpecs) ? charactersPath : null,
    skipped: skippedReport.skipped.length,
    skippedSets: skippedReport.skipped,
    characterIssues,
    restored,
    filesWritten: written.length,
    filesPruned: pruned.length,
    wroteCatalog,
  };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    process.stdout.write("node scripts/import-genshin-events.mjs [--src DIR] [--event slug,...] [--characters FILE] [--root DIR] [--catalog PATH] [--dry-run] [--json]\n");
    return;
  }
  try {
    const result = importGenshinEvents(args);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    const lines = [`${result.dryRun ? "Dry run" : "Imported"}: ${result.events.length} event(s), ${result.models} model(s), ${result.characters.length} character(s), ${result.skipped} skipped set(s), ${result.filesWritten} file(s) ${result.dryRun ? "to write" : "written"}, ${result.filesPruned} pruned`];
    for (const ev of result.events) lines.push(`- ${ev.date} ${ev.id}: ${ev.models} model(s)${ev.shared ? ` (${ev.shared} shared with other events)` : ""}`);
    for (const c of result.characters) lines.push(`* ${c.id}: ${c.variants.join(", ")}`);
    for (const issue of result.characterIssues) lines.push(`! ${issue.character} ${issue.event || ""}/${issue.set || ""}: ${issue.reason}`);
    if (result.restored.length) lines.push(`restored ${result.restored.length} set(s) the extractor had rescaled by 1/atlas scale (unmodified copy imported): ${result.restored.map((r) => `${r.event}/${r.set}`).join(", ")}`);
    if (!result.charactersFile) lines.push("(no characters.json: character list unchanged)");
    lines.push(`skipped sets: ${SKIPPED_PATH}`);
    process.stdout.write(`${lines.join("\n")}\n`);
  } catch (error) {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  }
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invoked) main();
