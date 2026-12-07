#!/usr/bin/env node
/**
 * Import an extractor folder into the multi-IP spine catalog.
 *
 * Extractor layout (input directory):
 *   result.json                         optional summary
 *   organized/<set-id>/<name>.json|.skel
 *   organized/<set-id>/<name>.atlas
 *   organized/<set-id>/<name>.png|.webp (or images/ next to the atlas)
 *
 * Usage (from the repo root):
 *   node scripts/import-spine.mjs --ip <ip-id> --input <extractor-dir> [options]
 *
 * Options:
 *   --ip <id>            IP id to create or update (required unless --check)
 *   --input <dir>        Extractor output directory (required unless --check)
 *   --character <id>     Attach every imported set to this character id
 *   --name <text>        Display name (single-character imports only)
 *   --icon <image>       Icon file to copy (single-character imports only)
 *   --animation <name>   Preferred animation when the skeleton contains it
 *   --ip-name <text>     Display name used only when the IP does not exist yet
 *   --catalog <path>     Catalog JSON (default: data/catalog.json)
 *   --root <dir>         Repo root (default: cwd)
 *   --dry-run            Report actions without writing
 *   --check              Validate the catalog and referenced files, then exit
 *   --record-spine-versions  Fill in / correct each variant's spineVersion, then exit
 *   --json               Print machine-readable JSON on stdout
 *   --help
 *
 * Re-running with the same arguments replaces those set files in place and
 * rewrites the same catalog entries. It does not duplicate characters or sets.
 *
 * A skeleton file name that already belongs to a variant in this IP updates
 * that variant in place (same character, variant id, label, and icon). New
 * characters get an integer `added` order; a higher value is newer.
 *
 * manifest.json or manifest_all.json (an array of extractor sets) is used when
 * result.json is absent. Each entry becomes one character. release_date is
 * stored on the character and the viewer lists newer dates first.
 *
 * Every skeleton's Spine version is detected before anything is copied
 * (scripts/spine-version.mjs). Unsupported versions (3.x, 4.0, 4.3 that was
 * not downgraded, 4.1 .skel, missing version) abort the import. Spine 4.1 JSON
 * is accepted; its bone "transform" keys are reported and mapped to "inherit"
 * by the viewer at load. Each variant records `spineVersion` in the catalog.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

import { analyzeSkeletonFile, describeSpine } from "./spine-version.mjs";

const IMAGE_EXTS = new Set([".png", ".webp", ".jpg", ".jpeg", ".gif"]);
const COPY_EXTS = new Set([".json", ".skel", ".atlas", ...IMAGE_EXTS]);
const ICON_EXTS = IMAGE_EXTS;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,64}$/;

export function safeId(raw, fallback = "set") {
  const name = String(raw ?? "").trim();
  if (SAFE_ID.test(name)) return name;
  const hash = crypto.createHash("sha1").update(name).digest("hex").slice(0, 8);
  const ascii = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = (ascii || fallback).slice(0, 40).replace(/^-+|-+$/g, "") || fallback;
  return `${base}-${hash}`.replace(/-+/g, "-");
}

export function parseArgs(argv) {
  const out = { help: false, dryRun: false, check: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--check") out.check = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--record-spine-versions") out.recordSpineVersions = true;
    else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for --${key}`);
      }
      i += 1;
      out[key] = value;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return out;
}

/** `scale:` of the first atlas page (1 when absent). */
export function atlasScaleOf(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*scale\s*:\s*([0-9.eE+-]+)\s*$/.exec(line);
    if (m) return Number(m[1]) || 1;
  }
  return 1;
}

/**
 * True when every attachment carries scaleX / scaleY and most of them are exactly
 * 1 / atlas scale: the extractor's rewrite (see undoAtlasScaleInjection).
 */
export function looksAtlasScaleRewritten(data, atlasScale) {
  if (!undoAtlasScaleInjection(data, atlasScale)) return false;
  const factor = 1 / atlasScale;
  let n = 0;
  let exact = 0;
  for (const skin of data.skins) {
    for (const slot of Object.values(skin.attachments || {})) {
      for (const att of Object.values(slot || {})) {
        if (!att || typeof att !== "object") continue;
        n++;
        if (Math.abs(att.scaleX - factor) < 1e-9 * factor && Math.abs(att.scaleY - factor) < 1e-9 * factor) exact++;
      }
    }
  }
  return n > 0 && exact * 2 >= n;
}

/** JSON with object keys sorted, for comparing data regardless of key order / formatting. */
export function canonicalJson(value) {
  const canon = (v) =>
    Array.isArray(v) ? v.map(canon)
      : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))
        : v;
  return JSON.stringify(canon(value));
}

/**
 * The extractor's "pair" step (spine_extractor_core.py apply_atlas_scale_to_attachments)
 * multiplies scaleX / scaleY of EVERY attachment by 1 / atlas `scale:` (e.g. 5 for 0.2).
 * The official pages read the unmodified JSON; region attachments of the rewritten copy
 * draw 1/scale times too large (Sandrone yrz_muer: a face 5x the size of the body).
 * Returns the data with that factor removed, or null when `data` does not look rewritten
 * (atlas scale 1, or some attachment without both keys).
 */
export function undoAtlasScaleInjection(data, atlasScale) {
  if (!(atlasScale > 0) || atlasScale === 1 || !data || !Array.isArray(data.skins)) return null;
  const factor = 1 / atlasScale;
  const out = JSON.parse(JSON.stringify(data));
  let n = 0;
  for (const skin of out.skins) {
    for (const slot of Object.values(skin.attachments || {})) {
      for (const att of Object.values(slot || {})) {
        if (!att || typeof att !== "object") continue;
        if (typeof att.scaleX !== "number" || typeof att.scaleY !== "number") return null;
        for (const key of ["scaleX", "scaleY"]) {
          const v = att[key] / factor;
          if (Math.abs(v - 1) < 1e-9) delete att[key];
          else att[key] = v;
        }
        n++;
      }
    }
  }
  return n ? out : null;
}

export function atlasPages(text) {
  const lines = String(text).split(/\r?\n/);
  const pages = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.startsWith(" ") || line.startsWith("\t")) continue;
    let next = "";
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim()) {
        next = lines[j].trim();
        break;
      }
    }
    const match = next.match(/^size:\s*(\d+)\s*,\s*(\d+)/);
    if (!match) continue;
    pages.push({ name: line.trim(), width: Number(match[1]), height: Number(match[2]) });
  }
  return pages;
}

export function atlasPageNames(text) {
  return atlasPages(text).map((page) => page.name);
}

export function imageSize(buf) {
  if (!buf || buf.length < 10) return null;
  if (buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71 && buf.length >= 24) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.slice(0, 3).toString("ascii") === "GIF" && buf.length >= 10) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) return jpegSize(buf);
  if (buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WEBP") {
    return webpSize(buf);
  }
  return null;
}

function jpegSize(buf) {
  let off = 2;
  while (off + 9 < buf.length) {
    if (buf[off] !== 0xff) return null;
    const marker = buf[off + 1];
    if (marker === 0xd8) {
      off += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      off += 2;
      continue;
    }
    const len = buf.readUInt16BE(off + 2);
    if (len < 2 || off + 2 + len > buf.length) return null;
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { width: buf.readUInt16BE(off + 7), height: buf.readUInt16BE(off + 5) };
    }
    off += 2 + len;
  }
  return null;
}

function webpSize(buf) {
  if (buf.length < 30) return null;
  const chunk = buf.slice(12, 16).toString("ascii");
  if (chunk === "VP8X" && buf.length >= 30) {
    return {
      width: 1 + buf.readUIntLE(24, 3),
      height: 1 + buf.readUIntLE(27, 3),
    };
  }
  if (chunk === "VP8 " && buf.length >= 30) {
    const start = buf.indexOf(Buffer.from([0x9d, 0x01, 0x2a]), 20);
    if (start < 0 || start + 7 > buf.length) return null;
    return {
      width: buf.readUInt16LE(start + 3) & 0x3fff,
      height: buf.readUInt16LE(start + 5) & 0x3fff,
    };
  }
  if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

export function animationNames(data) {
  const anims = data && data.animations;
  if (!anims) return [];
  if (Array.isArray(anims)) return anims.map((item) => item && item.name).filter(Boolean);
  return Object.keys(anims);
}

export function chooseAnimation(names, preferred) {
  if (preferred && names.includes(preferred)) return preferred;
  if (preferred && names.length === 0) return preferred;
  const ranked = ["idle", "Idle", "loop", "Loop", "loop3", "Loop3"];
  for (const name of ranked) {
    if (names.includes(name)) return name;
  }
  const soft = names.find((name) => /idle|loop/i.test(name));
  return soft || names[0] || preferred || "idle";
}

function assertSafeExplicitId(id, label) {
  if (!SAFE_ID.test(id)) {
    throw new Error(
      `${label} must match ${SAFE_ID} (ascii slug, got ${JSON.stringify(id)}). ` +
        "Pass an id like chinatsu or ye-shunguang."
    );
  }
}

function realInside(parent, target) {
  const parentReal = fs.realpathSync(parent);
  const targetReal = fs.realpathSync(target);
  const rel = path.relative(parentReal, targetReal);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to read outside the input directory: ${target}`);
  }
  return targetReal;
}

export function relPosix(root, absPath) {
  return path.relative(root, absPath).split(path.sep).join("/");
}

function emptyCatalog() {
  return { version: 1, defaultIp: null, ips: [] };
}

export function readJson(file) {
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(text);
}

export function loadCatalog(catalogPath) {
  if (!fs.existsSync(catalogPath)) return emptyCatalog();
  const data = readJson(catalogPath);
  if (!data || typeof data !== "object" || !Array.isArray(data.ips)) {
    throw new Error(`${catalogPath} must be an object with an ips array`);
  }
  if (!data.version) data.version = 1;
  return data;
}

export function writeCatalog(catalogPath, catalog) {
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  const text = `${JSON.stringify(catalog, null, 2)}\n`;
  const current = fs.existsSync(catalogPath) ? fs.readFileSync(catalogPath, "utf8") : null;
  if (current === text) return false;
  const tmp = `${catalogPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, catalogPath);
  return true;
}

function listSetDirs(organized, inputReal) {
  return fs
    .readdirSync(organized, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(organized, entry.name))
    .map((dir) => realInside(inputReal, dir))
    .filter((dir) => skeletonFiles(dir).length > 0);
}

function skeletonFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => /\.(json|skel)$/i.test(name));
}

function resolveDeclaredDir(inputDir, organized, declared) {
  const hint = declared.dir || declared.source || declared.path || declared.id || declared.name;
  if (!hint) throw new Error("A result.json set is missing dir, source, path, or id");
  const candidates = [
    path.resolve(inputDir, hint),
    path.join(organized, hint),
    path.join(organized, path.basename(hint)),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
  }
  throw new Error(`result.json references missing set directory: ${hint}`);
}

export function normalizeReleaseDate(value) {
  if (value == null || value === "") return null;
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new Error(`release_date must be YYYY-MM-DD, got ${JSON.stringify(value)}`);
  }
  const parsed = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new Error(`release_date is not a real date: ${text}`);
  }
  return text;
}

function readReleaseDate(source) {
  if (!source || typeof source !== "object") return null;
  if (!Object.prototype.hasOwnProperty.call(source, "release_date") && !Object.prototype.hasOwnProperty.call(source, "releaseDate")) {
    return null;
  }
  return normalizeReleaseDate(source.release_date || source.releaseDate);
}

function englishCharacterId(en, fallback) {
  const slug = String(en || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (SAFE_ID.test(slug)) return slug;
  return safeId(fallback || en || "character", "character");
}

function summaryFromManifest(inputDir, data) {
  if (!Array.isArray(data)) throw new Error("manifest.json must be an array of spine sets");
  return {
    characters: data.map((entry) => {
      if (!entry || typeof entry !== "object" || !entry.set) {
        throw new Error("manifest entry is missing set");
      }
      const ja = entry.character_ja || entry.ja || "";
      const en = entry.character_en || entry.en || "";
      const setDir = path.join("organized", entry.set);
      const iconPath = path.join(setDir, "icon.png");
      return {
        id: englishCharacterId(en, entry.set),
        name: ja && en ? `${ja} (${en})` : ja || en || entry.set,
        names: { ja, en },
        release_date: entry.release_date || null,
        icon: fs.existsSync(path.join(inputDir, iconPath)) ? iconPath.split(path.sep).join("/") : null,
        sets: [{
          id: "default",
          dir: setDir.split(path.sep).join("/"),
          label: ja || en || null,
        }],
      };
    }),
  };
}

function loadSummary(inputDir) {
  const resultFile = path.join(inputDir, "result.json");
  if (fs.existsSync(resultFile)) {
    const data = readJson(resultFile);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("result.json must be a JSON object");
    }
    return data;
  }
  const manifestFile = ["manifest_all.json", "manifest.json"]
    .map((name) => path.join(inputDir, name))
    .find((file) => fs.existsSync(file));
  if (!manifestFile) return {};
  return summaryFromManifest(inputDir, readJson(manifestFile));
}

function buildSets(inputDir, summary, animationOverride) {
  const organized = path.join(inputDir, "organized");
  if (!fs.existsSync(organized) || !fs.statSync(organized).isDirectory()) {
    throw new Error(`Missing organized/ directory in ${inputDir}`);
  }
  const inputReal = fs.realpathSync(inputDir);
  realInside(inputReal, organized);
  const discovered = listSetDirs(organized, inputReal);
  if (discovered.length === 0) {
    throw new Error(`No spine sets found under ${organized}`);
  }

  const declared = Array.isArray(summary.sets)
    ? summary.sets
    : Array.isArray(summary.animations)
      ? summary.animations.map((item) => (typeof item === "string" ? { id: item, dir: item } : item))
      : null;

  const folders = declared
    ? declared.map((item) => {
        if (!item || typeof item !== "object") throw new Error("result.json sets must be objects or animation names");
        const dir = realInside(inputReal, resolveDeclaredDir(inputDir, organized, item));
        return {
          dir,
          folderName: path.basename(dir),
          declaredId: item.id || item.name || path.basename(dir),
          label: item.label || item.name || null,
          animation: item.animation || summary.animation || animationOverride || null,
        };
      })
    : discovered.map((dir) => ({
        dir,
        folderName: path.basename(dir),
        declaredId: path.basename(dir),
        label: null,
        animation: summary.animation || animationOverride || null,
      }));

  const withSkeleton = folders.filter((folder) => {
    if (skeletonFiles(folder.dir).length > 0) return true;
    process.stderr.write(`Skipping ${folder.folderName}: no skeleton file\n`);
    return false;
  });
  if (withSkeleton.length === 0) {
    throw new Error(`No spine sets found under ${organized}`);
  }

  return withSkeleton.map((folder) => ({
    ...folder,
    id: safeId(folder.declaredId, "set"),
    folderName: folder.folderName,
  }));
}

function groupCharacters(sets, { character, name, summary }) {
  if (character) {
    assertSafeExplicitId(character, "--character");
    return [
      {
        id: character,
        name: name || summary.characterName || summary.name || null,
        names: summary.names || null,
        rarity: summary.rarity || null,
        icon: summary.icon || null,
        releaseDate: readReleaseDate(summary),
        sets,
      },
    ];
  }

  if (Array.isArray(summary.characters) && summary.characters.length > 0) {
    if (name) throw new Error("--name can only be used when importing a single character");
    return summary.characters.map((ch) => {
      if (!ch || typeof ch !== "object") throw new Error("result.json characters must be objects");
      const rawId = ch.id || ch.characterId;
      if (!rawId) throw new Error("result.json character is missing id");
      const id = SAFE_ID.test(rawId) ? rawId : safeId(rawId, "character");
      const wanted = ch.sets || ch.animations;
      let chosen = sets;
      if (Array.isArray(wanted) && wanted.length > 0) {
        chosen = wanted.map((item) => {
          const key = typeof item === "string" ? item : item && (item.id || item.dir || item.name);
          const dirBase = typeof item === "object" && item && item.dir
            ? path.basename(String(item.dir).replace(/\\/g, "/"))
            : null;
          const found = sets.find(
            (set) => set.id === key
              || set.id === safeId(key, "set")
              || set.folderName === key
              || set.folderName === dirBase
              || set.declaredId === key
          );
          if (!found) throw new Error(`Character ${rawId} references unknown set ${key}`);
          const next = { ...found };
          if (typeof item === "object" && item) {
            if (item.id) next.id = safeId(item.id, "set");
            if (item.label) next.label = item.label;
            if (item.animation) next.animation = item.animation;
          }
          return next;
        });
      }
      return {
        id,
        name: ch.name || ch.characterName || null,
        names: ch.names || null,
        rarity: ch.rarity || null,
        icon: ch.icon || null,
        releaseDate: readReleaseDate(ch),
        sets: chosen,
      };
    });
  }

  const single = summary.characterId || summary.character;
  if (single) {
    const id = SAFE_ID.test(single) ? single : safeId(single, "character");
    return [
      {
        id,
        name: name || summary.characterName || summary.name || null,
        names: summary.names || null,
        rarity: summary.rarity || null,
        icon: summary.icon || null,
        releaseDate: readReleaseDate(summary),
        sets,
      },
    ];
  }

  if (name && sets.length !== 1) {
    throw new Error("--name can only be used when importing a single character. Pass --character or group sets in result.json.");
  }
  return sets.map((set) => ({
    id: SAFE_ID.test(set.folderName) ? set.folderName : set.id,
    name: sets.length === 1 ? name || null : null,
    names: null,
    rarity: summary.rarity || null,
    icon: null,
    releaseDate: null,
    sets: [set],
  }));
}

export function pickSkeleton(dir) {
  const names = skeletonFiles(dir);
  if (names.length === 0) throw new Error(`No .json or .skel skeleton in ${dir}`);
  const atlases = fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".atlas"));
  const atlasBases = new Set(atlases.map((name) => path.basename(name, path.extname(name))));
  const matchesAtlas = (name) => atlasBases.has(path.basename(name, path.extname(name)));
  const jsons = names.filter((name) => name.toLowerCase().endsWith(".json"));
  const skels = names.filter((name) => name.toLowerCase().endsWith(".skel"));
  let preferred = jsons.filter(matchesAtlas);
  if (!preferred.length) preferred = skels.filter(matchesAtlas);
  if (!preferred.length) preferred = jsons.length ? jsons : skels;
  const folder = path.basename(dir);
  preferred.sort((a, b) => {
    const as = path.basename(a, path.extname(a)) === folder ? 0 : 1;
    const bs = path.basename(b, path.extname(b)) === folder ? 0 : 1;
    return as - bs || a.localeCompare(b);
  });
  return path.join(dir, preferred[0]);
}

export function pickAtlas(dir, skeletonPath) {
  const atlases = fs
    .readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith(".atlas"));
  if (atlases.length === 0) throw new Error(`No .atlas file in ${dir}`);
  const base = path.basename(skeletonPath, path.extname(skeletonPath));
  const match = atlases.find((name) => path.basename(name, ".atlas") === base);
  return path.join(dir, match || atlases.sort()[0]);
}

function copyTree(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(src, dest);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!COPY_EXTS.has(ext)) continue;
    fs.copyFileSync(src, dest);
  }
}

function findNamedFile(dir, base) {
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name === base) return full;
    }
  }
  return null;
}

function repairAtlas(atlasPath) {
  const dir = path.dirname(atlasPath);
  const raw = fs.readFileSync(atlasPath, "utf8");
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  let changed = false;
  const pages = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.startsWith(" ") || line.startsWith("\t")) continue;
    let next = "";
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim()) {
        next = lines[j].trim();
        break;
      }
    }
    if (!next.startsWith("size:")) continue;
    const page = line.trim();
    pages.push({ index: i, page });
    if (fs.existsSync(path.resolve(dir, page))) continue;
    const base = path.basename(page);
    const found = fs.existsSync(path.join(dir, base)) ? path.join(dir, base) : findNamedFile(dir, base);
    if (!found) continue;
    lines[i] = path.relative(dir, found).split(path.sep).join("/");
    changed = true;
  }
  const pageStarts = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.startsWith(" ") || line.startsWith("\t")) continue;
    let next = "";
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim()) {
        next = lines[j].trim();
        break;
      }
    }
    if (next.startsWith("size:")) pageStarts.push(i);
  }
  const filled = [];
  for (const start of pageStarts) {
    const page = lines[start].trim();
    const target = path.resolve(dir, page);
    if (fs.existsSync(target)) continue;
    let width = 8;
    let height = 8;
    for (let j = start + 1; j < lines.length; j++) {
      const trimmed = lines[j].trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^size:\s*(\d+)\s*,\s*(\d+)/);
      if (match) {
        width = Number(match[1]);
        height = Number(match[2]);
      }
      break;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, transparentPng(width, height));
    filled.push(page);
  }
  if (changed) {
    let text = lines.join(newline);
    if (text.length && !text.endsWith(newline)) text += newline;
    fs.writeFileSync(atlasPath, text);
  }
  return filled;
}

function crc32(buf) {
  let crc = ~0;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const name = Buffer.from(type);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([length, name, data, crc]);
}

function transparentPng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const row = Buffer.alloc(1 + width * 4);
  const raw = Buffer.alloc(row.length * height);
  for (let y = 0; y < height; y++) row.copy(raw, y * row.length);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function resolveIconSource(icon, inputDir, preferInput) {
  if (!icon) return null;
  const candidates = [];
  if (path.isAbsolute(icon)) {
    candidates.push(icon);
  } else if (preferInput) {
    candidates.push(path.resolve(inputDir, icon), path.resolve(icon));
  } else {
    candidates.push(path.resolve(icon), path.resolve(inputDir, icon));
  }
  const file = candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
  if (!file) throw new Error(`Icon file not found: ${icon}`);
  const ext = path.extname(file).toLowerCase();
  if (!ICON_EXTS.has(ext)) throw new Error(`Unsupported icon type ${ext} (${icon})`);
  return file;
}

function upsertIp(catalog, id, ipName) {
  assertSafeExplicitId(id, "--ip");
  let ip = catalog.ips.find((item) => item.id === id);
  let created = false;
  if (!ip) {
    ip = {
      id,
      name: ipName || id,
      shortName: ipName || id,
      names: { en: ipName || id },
      accent: "#7eb6ff",
      characters: [],
    };
    catalog.ips.push(ip);
    if (!catalog.defaultIp) catalog.defaultIp = id;
    created = true;
  }
  if (!Array.isArray(ip.characters)) ip.characters = [];
  return { ip, created };
}

function ensureVariants(character) {
  if (!Array.isArray(character.variants)) {
    character.variants = Array.isArray(character.sets) ? character.sets : [];
  }
  if (Object.prototype.hasOwnProperty.call(character, "sets")) delete character.sets;
  return character.variants;
}

function variantList(character) {
  if (!character) return [];
  if (Array.isArray(character.variants) && character.variants.length) return character.variants;
  if (Array.isArray(character.sets)) return character.sets;
  return [];
}

function nextAdded(ip) {
  let max = 0;
  for (const character of ip.characters) {
    if (typeof character.added === "number" && Number.isFinite(character.added) && character.added > max) {
      max = character.added;
    }
  }
  return max + 1;
}

function ensureAdded(ip, character) {
  if (typeof character.added === "number" && Number.isFinite(character.added)) return;
  character.added = nextAdded(ip);
}

function retargetExistingVariants(ip, groups) {
  const byBase = new Map();
  for (const character of ip.characters || []) {
    for (const variant of variantList(character)) {
      if (!variant || !variant.skeleton) continue;
      const base = path.basename(variant.skeleton);
      if (byBase.has(base)) {
        throw new Error(`More than one variant uses skeleton file ${base}`);
      }
      byBase.set(base, { characterId: character.id, variantId: variant.id });
    }
  }
  if (byBase.size === 0) return groups;

  const merged = new Map();
  const order = [];
  const take = (id, seed) => {
    if (!merged.has(id)) {
      merged.set(id, { ...seed, id, sets: [] });
      order.push(id);
    }
    return merged.get(id);
  };

  for (const group of groups) {
    const unmatched = [];
    for (const set of group.sets) {
      const skeleton = pickSkeleton(set.dir);
      const hit = byBase.get(path.basename(skeleton));
      if (!hit) {
        unmatched.push(set);
        continue;
      }
      const target = take(hit.characterId, {
        name: null,
        names: null,
        rarity: null,
        icon: null,
        releaseDate: null,
      });
      target.sets.push({ ...set, id: hit.variantId, label: null });
    }
    if (!unmatched.length) continue;
    const target = take(group.id, {
      name: group.name,
      names: group.names,
      rarity: group.rarity,
      icon: group.icon,
      releaseDate: group.releaseDate || null,
    });
    if (target.name == null && group.name) target.name = group.name;
    if (target.names == null && group.names) target.names = group.names;
    if (target.rarity == null && group.rarity) target.rarity = group.rarity;
    if (target.icon == null && group.icon) target.icon = group.icon;
    if (target.releaseDate == null && group.releaseDate) target.releaseDate = group.releaseDate;
    target.sets.push(...unmatched);
  }
  return order.map((id) => merged.get(id));
}

function mergeCharacter(ip, planned, iconRel) {
  let character = ip.characters.find((item) => item.id === planned.id);
  if (!character) {
    character = { id: planned.id, name: planned.name || planned.id, variants: [] };
    ensureAdded(ip, character);
    ip.characters.push(character);
  } else if (planned.name) {
    character.name = planned.name;
  }
  ensureAdded(ip, character);
  if (planned.names && typeof planned.names === "object") {
    character.names = { ...(character.names || {}) };
    for (const key of ["ja", "en", "cn"]) {
      if (planned.names[key]) character.names[key] = String(planned.names[key]);
    }
  }
  if (planned.rarity) character.rarity = String(planned.rarity);
  if (planned.releaseDate) character.release_date = planned.releaseDate;
  if (iconRel) {
    const previous = character.icon;
    character.icon = iconRel;
    character.previousIcon = previous;
  }
  const variants = ensureVariants(character);
  for (const set of planned.installedSets) {
    const idx = variants.findIndex((item) => item.id === set.id);
    if (idx >= 0) {
      const prev = variants[idx];
      variants[idx] = {
        ...prev,
        id: set.id,
        label: set.label || prev.label || set.id,
        skeleton: set.skeleton,
        atlas: set.atlas,
        animation: set.animation,
        format: set.format,
        spineVersion: set.spineVersion,
      };
    } else {
      variants.push({
        id: set.id,
        label: set.label || set.id,
        skeleton: set.skeleton,
        atlas: set.atlas,
        animation: set.animation,
        format: set.format,
        spineVersion: set.spineVersion,
      });
    }
  }
  return character;
}

/**
 * Detect every set's Spine version before anything is written. Throws one
 * error listing every unsupported skeleton.
 */
function inspectSpineVersions(groups) {
  const failures = [];
  for (const group of groups) {
    for (const set of group.sets) {
      const skeletonSrc = pickSkeleton(set.dir);
      const info = analyzeSkeletonFile(skeletonSrc);
      set.spine = info;
      const label = `${group.id}/${set.id} (${path.basename(skeletonSrc)})`;
      if (!info.ok) failures.push(`- ${label}: ${info.errors.join("; ")}`);
      else {
        process.stderr.write(`${label}: ${describeSpine(info)}\n`);
        for (const warning of info.warnings) process.stderr.write(`  warning: ${warning}\n`);
      }
    }
  }
  if (failures.length) {
    throw new Error(
      `Unsupported Spine skeleton version; nothing was imported.\n${failures.join("\n")}\n` +
        "The viewer plays Spine 4.2 data (4.1 JSON is normalised). Re-export the skeleton as 4.2 (or 4.1 JSON)."
    );
  }
}

function spineSummary(info) {
  return {
    version: info.spineVersion,
    format: info.format,
    editor: info.editor,
    legacyInheritBones: info.legacyInheritBones,
    normalized: info.normalized,
    warnings: info.warnings,
  };
}

function installSets(root, ipId, groups, { dryRun }) {
  inspectSpineVersions(groups);
  const copied = [];
  for (const group of groups) {
    group.installedSets = [];
    for (const set of group.sets) {
      const destDir = path.join(root, "assets", ipId, "characters", group.id, set.id);
      const skeletonSrc = pickSkeleton(set.dir);
      const atlasSrc = pickAtlas(set.dir, skeletonSrc);
      const format = skeletonSrc.toLowerCase().endsWith(".skel") ? "skel" : "json";
      let names = [];
      if (format === "json") names = animationNames(readJson(skeletonSrc));
      const animation = chooseAnimation(names, set.animation);
      const skeletonName = path.basename(skeletonSrc);
      const atlasName = path.basename(atlasSrc);
      if (!dryRun) {
        fs.rmSync(destDir, { recursive: true, force: true });
        copyTree(set.dir, destDir);
        const atlasDest = path.join(destDir, atlasName);
        if (!fs.existsSync(atlasDest)) {
          throw new Error(`Atlas was not copied into ${destDir}. Is the .atlas extension unexpected?`);
        }
        const dropped = repairAtlas(atlasDest);
        if (dropped.length) {
          process.stderr.write(`Filled missing atlas pages in ${atlasName} with transparent placeholders: ${dropped.join(", ")}\n`);
        }
        const bundledIcon = path.join(destDir, "icon.png");
        if (fs.existsSync(bundledIcon)) {
          const referenced = atlasPageNames(fs.readFileSync(atlasDest, "utf8")).some((page) => path.basename(page) === "icon.png");
          if (!referenced) fs.unlinkSync(bundledIcon);
        }
        if (!fs.existsSync(path.join(destDir, skeletonName))) {
          throw new Error(`Skeleton was not copied into ${destDir}`);
        }
      }
      const skeletonRel = relPosix(root, path.join(destDir, skeletonName));
      const atlasRel = relPosix(root, path.join(destDir, atlasName));
      copied.push(skeletonRel, atlasRel);
      group.installedSets.push({
        id: set.id,
        label: set.label,
        skeleton: skeletonRel,
        atlas: atlasRel,
        animation,
        format,
        spineVersion: set.spine.spineVersion,
        spine: spineSummary(set.spine),
      });
    }
  }
  return copied;
}

function installIcon(root, ipId, characterId, iconSrc, { dryRun }) {
  if (!iconSrc) return null;
  const ext = path.extname(iconSrc).toLowerCase();
  const dest = path.join(root, "assets", ipId, "characters", characterId, `icon${ext}`);
  if (!dryRun) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(iconSrc, dest);
  }
  return relPosix(root, dest);
}

function removeReplacedIcon(root, ipId, characterId, previous, next) {
  if (!previous || previous === next) return;
  const prefix = `assets/${ipId}/characters/${characterId}/`;
  if (!previous.startsWith(prefix)) return;
  const abs = path.join(root, previous);
  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) fs.unlinkSync(abs);
}

/**
 * @param {object} options
 * @param {string} options.ip
 * @param {string} options.input
 * @param {string} [options.root]
 * @param {string} [options.catalogPath]
 * @param {string} [options.character]
 * @param {string} [options.name]
 * @param {string} [options.icon]
 * @param {string} [options.animation]
 * @param {string} [options.ipName]
 * @param {boolean} [options.dryRun]
 */
export function importSpine(options) {
  const root = path.resolve(options.root || process.cwd());
  const catalogPath = path.resolve(root, options.catalogPath || path.join("data", "catalog.json"));
  if (!options.ip) throw new Error("--ip is required");
  if (!options.input) throw new Error("--input is required");
  const inputDir = path.resolve(options.input);
  if (!fs.existsSync(inputDir) || !fs.statSync(inputDir).isDirectory()) {
    throw new Error(`Input directory not found: ${inputDir}`);
  }

  const summary = loadSummary(inputDir);
  const sets = buildSets(inputDir, summary, options.animation || null);
  let groups = groupCharacters(sets, {
    character: options.character || null,
    name: options.name || null,
    summary,
  });
  if (options.icon && groups.length !== 1) {
    throw new Error("--icon can only be used when importing a single character");
  }

  const catalog = loadCatalog(catalogPath);
  const { ip, created } = upsertIp(catalog, options.ip, options.ipName || options["ip-name"] || null);
  if (!options.character) groups = retargetExistingVariants(ip, groups);
  const copied = installSets(root, ip.id, groups, { dryRun: Boolean(options.dryRun) });

  const characters = [];
  if (!options.dryRun) {
    const touched = new Set(groups.map((item) => item.id));
    for (const existing of ip.characters) {
      if (touched.has(existing.id)) ensureAdded(ip, existing);
    }
  }
  for (const group of groups) {
    const iconSrc = resolveIconSource(options.icon || group.icon, inputDir, !options.icon);
    const iconRel = iconSrc
      ? installIcon(root, ip.id, group.id, iconSrc, { dryRun: Boolean(options.dryRun) })
      : null;
    if (options.dryRun) {
      characters.push({
        id: group.id,
        name: group.name || group.id,
        icon: iconRel,
        variants: group.installedSets,
      });
      continue;
    }
    const character = mergeCharacter(ip, group, iconRel);
    if (iconRel) removeReplacedIcon(root, ip.id, group.id, character.previousIcon, iconRel);
    delete character.previousIcon;
    characters.push({
      id: character.id,
      name: character.name,
      icon: character.icon || null,
      variants: group.installedSets,
    });
  }

  let wrote = false;
  if (!options.dryRun) wrote = writeCatalog(catalogPath, catalog);

  return {
    ip: ip.id,
    createdIp: created,
    catalogPath: relPosix(root, catalogPath),
    wroteCatalog: wrote,
    dryRun: Boolean(options.dryRun),
    characters,
    copied,
  };
}

const FRAMING_SOURCES = ["face", "manual", "auto", "bounds"];
const FRAMING_KEYS = ["x", "y", "height", "width", "source"];

/**
 * Problems with a variant's optional `framing` (written by scripts/compute-framing.py):
 * { x, y, height, width, source } with finite numbers in skeleton units, height/width > 0,
 * source "face" | "manual" | "auto" | "bounds" (whole-skeleton fit for event models). An absent framing is fine (the viewer falls back to bounds).
 */
export function framingErrors(framing) {
  if (framing === undefined) return [];
  if (!framing || typeof framing !== "object" || Array.isArray(framing)) return ["must be an object"];
  const errors = [];
  for (const key of ["x", "y", "height", "width"]) {
    if (typeof framing[key] !== "number" || !Number.isFinite(framing[key])) errors.push(`${key} must be a finite number`);
  }
  for (const key of ["height", "width"]) {
    if (typeof framing[key] === "number" && !(framing[key] > 0)) errors.push(`${key} must be > 0`);
  }
  if (!FRAMING_SOURCES.includes(framing.source)) {
    errors.push(`source must be one of ${FRAMING_SOURCES.join(", ")}`);
  }
  for (const key of Object.keys(framing)) {
    if (!FRAMING_KEYS.includes(key)) errors.push(`unknown key ${JSON.stringify(key)}`);
  }
  return errors;
}

/**
 * A page image smaller than its atlas `size:` is accepted only for an entry that declares
 * `textureScale` (Genshin pages served downscaled): both sides must be the atlas size times
 * one factor (up to 1.5 px of rounding), and that factor must be >= textureScale.
 */
function scaledPageOk(size, page, textureScale) {
  if (typeof textureScale !== "number" || !(textureScale > 0 && textureScale < 1)) return false;
  const rx = size.width / page.width;
  const ry = size.height / page.height;
  if (Math.min(rx, ry) < textureScale - 0.002 || rx >= 1 || ry >= 1) return false;
  return Math.abs(rx - ry) <= 1.5 / Math.min(size.width, size.height);
}

/**
 * Problems with an event's `scene` (scripts/genshin-scene-extract.py): every layout has a
 * positive design size and items that place a model of this event with a finite affine map,
 * a unique z (0..n-1), an optional clip box, and tracks whose animations the skeleton has.
 */
export function sceneErrors(ev, root) {
  const errors = [];
  const scene = ev.scene;
  if (!scene || typeof scene !== "object" || !scene.layouts || typeof scene.layouts !== "object") return ["must have layouts"];
  const names = Object.keys(scene.layouts);
  if (!names.length) errors.push("has no layouts");
  for (const name of names) if (!["desktop", "mobile"].includes(name)) errors.push(`unknown layout ${name}`);
  const models = new Map((ev.models || []).map((m) => [m.id, m]));
  const anims = new Map();
  for (const name of names) {
    const layout = scene.layouts[name];
    if (!(layout.width > 0) || !(layout.height > 0)) errors.push(`${name} width/height must be > 0`);
    if (!Array.isArray(layout.items) || !layout.items.length) {
      errors.push(`${name} has no items`);
      continue;
    }
    const zs = layout.items.map((it) => it.z).sort((a, b) => a - b);
    if (zs.some((z, i) => z !== i)) errors.push(`${name} z must be 0..${layout.items.length - 1}`);
    for (const it of layout.items) {
      const key = `${name}/${it.spine || it.model}`;
      const model = models.get(it.model);
      if (!model) {
        errors.push(`${key} model ${it.model} is not in the event`);
        continue;
      }
      if (!Array.isArray(it.affine) || it.affine.length !== 6 || !it.affine.every(Number.isFinite)) errors.push(`${key} affine must be 6 finite numbers`);
      if (it.clip != null && (!Array.isArray(it.clip) || it.clip.length !== 4 || !it.clip.every(Number.isFinite))) errors.push(`${key} clip must be null or 4 numbers`);
      if (!anims.has(model.skeleton)) {
        try {
          anims.set(model.skeleton, animationNames(readJson(path.join(root, model.skeleton))));
        } catch {
          anims.set(model.skeleton, null);
        }
      }
      const names2 = anims.get(model.skeleton);
      for (const t of it.tracks || []) if (names2 && !names2.includes(t.animation)) errors.push(`${key} animation ${t.animation} not in ${model.skeleton}`);
    }
  }
  return errors;
}

export function validateCatalog(catalog, root) {
  const errors = [];
  if (!catalog || !Array.isArray(catalog.ips)) {
    return { ok: false, errors: ["catalog.ips must be an array"] };
  }
  if (catalog.defaultIp && !catalog.ips.some((ip) => ip.id === catalog.defaultIp)) {
    errors.push(`defaultIp ${catalog.defaultIp} does not match any IP`);
  }
  const ipIds = new Set();
  const textureHashes = new Map();
  // Skeleton, atlas, pages, Spine version, animation and framing of one variant / event model.
  // Files may be shared between entries (Genshin event models and character variants);
  // byte-identical textures under *different paths* are reported below.
  const cached = new Map();
  const once = (kind, file, fn) => {
    const k = `${kind}:${file}`;
    if (!cached.has(k)) cached.set(k, fn());
    return cached.get(k);
  };
  const checkSet = (set, setKey) => {
        for (const error of framingErrors(set.framing)) errors.push(`${setKey} framing ${error}`);
        const skeletonPath = set.skeleton ? path.join(root, set.skeleton) : "";
        const atlasPath = set.atlas ? path.join(root, set.atlas) : "";
        if (!set.skeleton || !fs.existsSync(skeletonPath)) {
          errors.push(`${setKey} skeleton missing: ${set.skeleton}`);
        } else {
          // Genshin entries are matched against their official page's runtime (reader "4.0",
          // or pageRuntime "4.2" for 4.0-format data a 4.2 page played).
          const pageRuntime = set.reader === "4.0" ? "4.0" : set.pageRuntime || null;
          const info = once(`spine:${pageRuntime}`, skeletonPath, () => analyzeSkeletonFile(skeletonPath, { pageRuntime }));
          const key = setKey;
          for (const error of info.errors) errors.push(`${key} ${set.skeleton}: ${error}`);
          if (info.ok && set.spineVersion !== info.spineVersion) {
            errors.push(
              set.spineVersion == null
                ? `${key} spineVersion missing (skeleton is ${info.spineVersion}); run --record-spine-versions`
                : `${key} spineVersion ${JSON.stringify(set.spineVersion)} does not match skeleton ${JSON.stringify(info.spineVersion)}; run --record-spine-versions`
            );
          }
        }
        if (set.skeleton && fs.existsSync(skeletonPath) && (set.format || "json") !== "skel" && set.atlas && fs.existsSync(atlasPath)) {
          // The extractor's 1/atlas-scale rewrite (every attachment scaled; regions draw that
          // much too large). Genshin re-imports use the unmodified copy instead.
          const rescaled = once("rescaled", skeletonPath, () => {
            try {
              return looksAtlasScaleRewritten(readJson(skeletonPath), atlasScaleOf(fs.readFileSync(atlasPath, "utf8")));
            } catch {
              return false;
            }
          });
          if (rescaled) errors.push(`${setKey} ${set.skeleton}: every attachment carries scaleX/scaleY 1/atlas scale (extractor rewrite); import the unmodified skeleton`);
        }
        if (set.skeleton && fs.existsSync(skeletonPath) && (set.format || "json") !== "skel") {
          try {
            const names = once("anims", skeletonPath, () => animationNames(readJson(skeletonPath)));
            if (set.animation && names.length && !names.includes(set.animation)) {
              errors.push(
                `${setKey} animation ${JSON.stringify(set.animation)} not in ${set.skeleton} (${names.join(", ")})`
              );
            }
          } catch (error) {
            errors.push(`${setKey} skeleton JSON unreadable: ${error.message}`);
          }
        }
        if (!set.atlas || !fs.existsSync(atlasPath)) {
          errors.push(`${setKey} atlas missing: ${set.atlas}`);
          return;
        }
                let pages = [];
        try {
          pages = atlasPages(fs.readFileSync(atlasPath, "utf8"));
        } catch (error) {
          errors.push(`${setKey} atlas unreadable: ${error.message}`);
        }
        if (pages.length === 0) errors.push(`${setKey} atlas has no texture pages: ${set.atlas}`);
        for (const page of pages) {
          const pagePath = path.resolve(path.dirname(atlasPath), page.name);
          if (!fs.existsSync(pagePath)) {
            errors.push(`${setKey} texture missing: ${page.name} (from ${set.atlas})`);
            continue;
          }
          let buf;
          try {
            buf = once("page", pagePath, () => fs.readFileSync(pagePath));
          } catch (error) {
            errors.push(`${setKey} texture unreadable: ${page.name} (${error.message})`);
            continue;
          }
          const size = imageSize(buf);
          if (!size) {
            errors.push(`${setKey} texture size unreadable: ${page.name}`);
          } else if ((size.width !== page.width || size.height !== page.height) && !scaledPageOk(size, page, set.textureScale)) {
            errors.push(
              `${setKey} texture ${page.name} is ${size.width}x${size.height}, atlas size is ${page.width}x${page.height}`
            );
          }
          const hash = crypto.createHash("sha256").update(buf).digest("hex");
          const hit = { key: setKey, page: page.name, file: pagePath };
          if (!textureHashes.has(hash)) textureHashes.set(hash, []);
          textureHashes.get(hash).push(hit);
        }
  };
  for (const ip of catalog.ips) {
    if (!ip || !ip.id) {
      errors.push("IP is missing id");
      continue;
    }
    if (ipIds.has(ip.id)) errors.push(`Duplicate IP id ${ip.id}`);
    ipIds.add(ip.id);
    if (!Array.isArray(ip.characters)) {
      errors.push(`${ip.id} characters must be an array`);
      continue;
    }
    if (ip.namesFile) {
      const namesPath = path.join(root, ip.namesFile);
      if (!fs.existsSync(namesPath)) errors.push(`${ip.id} namesFile missing: ${ip.namesFile}`);
    }
    const characterIds = new Set();
    for (const character of ip.characters) {
      if (!character || !character.id) {
        errors.push(`${ip.id} has a character without id`);
        continue;
      }
      if (characterIds.has(character.id)) errors.push(`${ip.id} duplicate character ${character.id}`);
      characterIds.add(character.id);
      if (character.icon) {
        const iconPath = path.join(root, character.icon);
        if (!fs.existsSync(iconPath)) errors.push(`${ip.id}/${character.id} icon missing: ${character.icon}`);
      }
      const variants = Array.isArray(character.variants) && character.variants.length
        ? character.variants
        : character.sets;
      if (!Array.isArray(variants) || variants.length === 0) {
        errors.push(`${ip.id}/${character.id} has no spine variants`);
        continue;
      }
      const setIds = new Set();
      for (const set of variants) {
        if (!set || !set.id) {
          errors.push(`${ip.id}/${character.id} has a set without id`);
          continue;
        }
        if (setIds.has(set.id)) errors.push(`${ip.id}/${character.id} duplicate set ${set.id}`);
        setIds.add(set.id);
        checkSet(set, `${ip.id}/${character.id}/${set.id}`);
      }
    }
    if (ip.events !== undefined && !Array.isArray(ip.events)) errors.push(`${ip.id} events must be an array`);
    const eventIds = new Set();
    for (const ev of Array.isArray(ip.events) ? ip.events : []) {
      if (!ev || !ev.id) {
        errors.push(`${ip.id} has an event without id`);
        continue;
      }
      if (eventIds.has(ev.id)) errors.push(`${ip.id} duplicate event ${ev.id}`);
      eventIds.add(ev.id);
      if (ev.date && !/^\d{4}-\d{2}-\d{2}$/.test(ev.date)) errors.push(`${ip.id}/events/${ev.id} date must be YYYY-MM-DD`);
      if (!Array.isArray(ev.models) || !ev.models.length) {
        errors.push(`${ip.id}/events/${ev.id} has no models`);
        continue;
      }
      const modelIds = new Set();
      for (const model of ev.models) {
        if (!model || !model.id) {
          errors.push(`${ip.id}/events/${ev.id} has a model without id`);
          continue;
        }
        if (modelIds.has(model.id)) errors.push(`${ip.id}/events/${ev.id} duplicate model ${model.id}`);
        modelIds.add(model.id);
        if (model.character && !characterIds.has(model.character)) {
          errors.push(`${ip.id}/events/${ev.id}/${model.id} character ${model.character} is not in the character list`);
        }
        checkSet(model, `${ip.id}/events/${ev.id}/${model.id}`);
      }
      if (ev.scene !== undefined) for (const error of sceneErrors(ev, root)) errors.push(`${ip.id}/events/${ev.id} scene ${error}`);
    }
  }
  for (const hits of textureHashes.values()) {
    // One file shared by several entries is fine; the same bytes stored twice is not.
    const byFile = new Map();
    for (const hit of hits) {
      if (!byFile.has(hit.file)) byFile.set(hit.file, hit);
    }
    if (byFile.size < 2) continue;
    const [first, ...rest] = [...byFile.values()];
    for (const other of rest) {
      errors.push(
        `${other.key} texture ${other.page} is byte-identical to ${first.key} texture ${first.page}`
      );
    }
  }
  return { ok: errors.length === 0, errors };
}

export function checkCatalog(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const catalogPath = path.resolve(root, options.catalogPath || path.join("data", "catalog.json"));
  if (!fs.existsSync(catalogPath)) {
    return { ok: false, errors: [`Catalog not found: ${catalogPath}`], catalogPath };
  }
  let catalog;
  try {
    catalog = loadCatalog(catalogPath);
  } catch (error) {
    return { ok: false, errors: [error.message], catalogPath };
  }
  const result = validateCatalog(catalog, root);
  return { ...result, catalogPath: relPosix(root, catalogPath) };
}

/**
 * Write each variant's detected spineVersion into the catalog. Unsupported
 * skeletons are reported, not recorded.
 */
export function recordSpineVersions(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const catalogPath = path.resolve(root, options.catalogPath || path.join("data", "catalog.json"));
  const catalog = loadCatalog(catalogPath);
  const changed = [];
  const errors = [];
  for (const ip of catalog.ips) {
    for (const character of ip.characters || []) {
      for (const set of variantList(character)) {
        const skeletonPath = set.skeleton ? path.join(root, set.skeleton) : "";
        const key = `${ip.id}/${character.id}/${set.id}`;
        if (!skeletonPath || !fs.existsSync(skeletonPath)) {
          errors.push(`${key} skeleton missing: ${set.skeleton}`);
          continue;
        }
        const info = analyzeSkeletonFile(skeletonPath);
        if (!info.ok) {
          errors.push(`${key} ${set.skeleton}: ${info.errors.join("; ")}`);
          continue;
        }
        if (set.spineVersion !== info.spineVersion) {
          set.spineVersion = info.spineVersion;
          changed.push(`${key}: ${info.spineVersion}`);
        }
      }
    }
  }
  const wrote = !options.dryRun && changed.length ? writeCatalog(catalogPath, catalog) : false;
  return { ok: errors.length === 0, errors, changed, wroteCatalog: wrote, catalogPath: relPosix(root, catalogPath) };
}

function helpText() {
  return `Import extractor spine sets into the catalog.

  node scripts/import-spine.mjs --ip <ip-id> --input <extractor-dir> [options]

Options:
  --ip <id>            IP id (created if missing)
  --input <dir>        Folder with organized/<set>/{json,atlas,png} and optional result.json
  --character <id>     Character id. Default: result.json, otherwise one character per set
  --name <text>        Display name for a single character
  --icon <image>       Icon image copied to assets/<ip>/characters/<id>/icon.<ext>
  --animation <name>   Preferred animation if the skeleton defines it
  --ip-name <text>     Name for a newly created IP
  --catalog <path>     Default data/catalog.json
  --root <dir>         Default cwd (run from the repo root)
  --dry-run            Print the plan and write nothing
  --check              Validate paths, atlas page sizes, animation names, Spine versions, framing, and cross-set texture copies
  --record-spine-versions  Write each variant's detected spineVersion into the catalog
  --json               Machine-readable stdout
  --help               Show this help

The import is idempotent: the same input updates the same character and set ids.
A skeleton filename that already belongs to a variant updates that variant in place.
New and updated characters without \`added\` record a monotonic order (higher is newer).
manifest.json / manifest_all.json (no result.json) imports one character per set and stores release_date.
The viewer lists characters by release_date, newest first.
Existing ZZZ files under assets/spine and assets/ui are left in place.
Each skeleton's Spine version is detected first; unsupported versions (3.x, 4.0,
4.3 not downgraded, 4.1 .skel, unknown) abort the import before any file is written.
After importing, run python3 scripts/anim-check.py and python3 scripts/compute-framing.py --only <id>
(see AGENTS.md) and publish only if both look right.
`;
}

function formatSummary(result) {
  if (result.errors) {
    const lines = result.ok ? ["Catalog OK"] : ["Catalog check failed:"];
    for (const error of result.errors) lines.push(`- ${error}`);
    return `${lines.join("\n")}\n`;
  }
  const lines = [
    `${result.dryRun ? "Dry run" : "Imported"} ${result.copied.length} file path(s) into ${result.ip}`,
  ];
  for (const character of result.characters) {
    const variants = (character.variants || [])
      .map((variant) => {
        const spine = variant.spine;
        const extra = spine
          ? `, spine ${spine.version}${spine.legacyInheritBones ? `, ${spine.legacyInheritBones} transform->inherit bone(s)` : ""}`
          : "";
        return `${variant.id} [${variant.animation}${extra}]`;
      })
      .join(", ");
    lines.push(`- ${character.id}: ${variants}`);
  }
  lines.push(`catalog: ${result.catalogPath}${result.wroteCatalog ? "" : " (unchanged)"}`);
  return `${lines.join("\n")}\n`;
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
    process.stdout.write(helpText());
    return;
  }
  try {
    if (args.recordSpineVersions) {
      const result = recordSpineVersions({ root: args.root, catalogPath: args.catalog, dryRun: args.dryRun });
      if (args.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else {
        const lines = [`Recorded spineVersion for ${result.changed.length} variant(s)${result.wroteCatalog ? "" : " (catalog unchanged)"}`];
        for (const item of result.changed) lines.push(`- ${item}`);
        for (const error of result.errors) lines.push(`! ${error}`);
        process.stdout.write(`${lines.join("\n")}\n`);
      }
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (args.check) {
      const result = checkCatalog({ root: args.root, catalogPath: args.catalog });
      const payload = { ok: result.ok, errors: result.errors, catalogPath: result.catalogPath };
      process.stdout.write(args.json ? `${JSON.stringify(payload, null, 2)}\n` : formatSummary(payload));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    const result = importSpine({
      root: args.root,
      catalogPath: args.catalog,
      ip: args.ip,
      input: args.input,
      character: args.character,
      name: args.name,
      icon: args.icon,
      animation: args.animation,
      ipName: args["ip-name"],
      dryRun: args["dry-run"] || args.dryRun,
    });
    process.stdout.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : formatSummary(result));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invoked) main();
