/**
 * Spine data version detection for the importer and `--check`.
 *
 * The viewer plays every skeleton with spine-webgl 4.2. The official ZZZ site
 * also uses a 4.2 spine-core, with a JSON reader patched to accept Spine 4.1
 * bone inheritance. This module decides whether a skeleton file can be played
 * here and lists the 4.1 -> 4.2 differences that affect it.
 *
 * Supported:
 *   JSON 4.2.x (including "4.2-from-4.3.x" downgrades)
 *   JSON 4.1.x (including "4.1-from-4.2-from-4.3.x"); js/app.js
 *     normalizeSkeletonJson() maps bones[].transform to bones[].inherit at load
 *   .skel 4.2.x (binary is read by the stock 4.2 reader, no normalisation)
 * Everything else (3.x, 4.0, 4.3 not downgraded, a 4.1 .skel, no version
 * string) is rejected so the import fails instead of publishing a skeleton
 * that animates wrong.
 *
 * 4.1 -> 4.2 JSON differences (spine-core 4.1.56 vs 4.2.x SkeletonJson):
 *   - bones[].transform was renamed bones[].inherit. The 4.2 reader only reads
 *     "inherit", so a 4.1 bone silently falls back to "normal" and children
 *     twist once their parents rotate. This is the only key 4.2 stopped reading.
 *   - 4.2 added physics constraints (root.physics, skins[].physics,
 *     animations.*.physics), bone "inherit" timelines, skeleton.referenceScale,
 *     slot/bone "visible" and skeleton.audio. 4.1 files cannot contain them, so
 *     they need no conversion; their presence in a "4.1" file is reported.
 *   - Pre-4.1 data keeps attachment deform timelines in animations.*.deform.
 *     4.1 moved them to animations.*.attachments.*.deform/sequence and the 4.2
 *     reader ignores "deform", so meshes would stop deforming. Rejected.
 */

import fs from "node:fs";
import path from "node:path";

export const SUPPORTED_JSON_FORMATS = ["4.1", "4.2"];
// Genshin variants carry the runtime of the official page that played them. A page that
// shipped spine-threejs 4.0 also read 4.0-format JSON; the viewer plays those variants on
// spine-webgl 4.0 (js/app.js SPINE_RUNTIMES), which reads it the same way. A few 4.2 pages
// played 4.0-format JSON with their 4.2 reader; the viewer reads it with the same 4.2
// reader, so it shows what that page showed (pre-4.1 deform timelines are ignored by both).
export const FORMATS_BY_PAGE_RUNTIME = { "4.0": ["4.0", "4.1", "4.2"], "4.2": ["4.0", "4.1", "4.2"] };
export const SUPPORTED_SKEL_FORMATS = ["4.2"];

// Keys the 4.2 JSON reader reads, plus editor-only keys it can safely ignore.
const BONE_KEYS = new Set([
  "name", "parent", "length", "x", "y", "rotation", "scaleX", "scaleY", "shearX", "shearY",
  "inherit", "skin", "color", "visible", "icon",
]);
const SLOT_KEYS = new Set(["name", "bone", "color", "dark", "attachment", "blend", "visible"]);
const ANIMATION_KEYS = new Set([
  "slots", "bones", "ik", "transform", "path", "physics", "attachments", "drawOrder", "draworder", "events",
]);
const BONE_TIMELINES = new Set([
  "rotate", "translate", "translatex", "translatey", "scale", "scalex", "scaley",
  "shear", "shearx", "sheary", "inherit",
]);
const SLOT_TIMELINES = new Set(["attachment", "rgba", "rgb", "rgba2", "rgb2", "alpha"]);

/**
 * Parse a `skeleton.spine` string such as "4.2.43", "4.1.24",
 * "4.2-from-4.3.23" or "4.1-from-4.2-from-4.3.26". The first component is the
 * data format; the last one is the editor that exported it.
 */
export function parseSpineVersion(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const text = raw.trim();
  const chain = text.split(/-from-/i);
  const head = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(chain[0]);
  if (!head) return null;
  const editor = /^(\d+\.\d+(?:\.\d+)?)/.exec(chain[chain.length - 1]);
  return {
    raw: text,
    major: Number(head[1]),
    minor: Number(head[2]),
    patch: head[3] == null ? null : Number(head[3]),
    format: `${head[1]}.${head[2]}`,
    editor: editor ? editor[1] : null,
    downgraded: chain.length > 1,
  };
}

function issue(level, code, message) {
  return { level, code, message };
}

/** Analyse parsed skeleton JSON. Never throws; check `.ok` / `.errors`. */
/**
 * `options.pageRuntime` ("4.0" | "4.2"): the official page runtime the data is matched
 * against (Genshin event models). Without it the viewer's own rules apply (ZZZ, imports).
 */
export function analyzeSkeletonJson(data, options = {}) {
  const pageFormats = options.pageRuntime ? FORMATS_BY_PAGE_RUNTIME[options.pageRuntime] : null;
  const formats = pageFormats || SUPPORTED_JSON_FORMATS;
  const issues = [];
  const raw = data && data.skeleton && data.skeleton.spine;
  const version = parseSpineVersion(raw);
  const bones = Array.isArray(data && data.bones) ? data.bones : [];
  const legacyInheritBones = bones.filter((bone) => bone && bone.transform != null).length;
  const result = {
    kind: "json",
    spineVersion: version ? version.raw : raw == null ? null : String(raw),
    format: version ? version.format : null,
    editor: version ? version.editor : null,
    bones: bones.length,
    legacyInheritBones,
    physicsConstraints: Array.isArray(data && data.physics) ? data.physics.length : 0,
    normalized: legacyInheritBones > 0,
    issues,
  };

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    issues.push(issue("error", "not-skeleton", "not a Spine skeleton JSON object"));
  } else if (!version) {
    issues.push(issue("error", "unknown-version",
      raw == null
        ? "skeleton.spine is missing, so the Spine version is unknown"
        : `skeleton.spine ${JSON.stringify(raw)} is not a Spine version`));
  } else if (!formats.includes(version.format)) {
    const hint = version.major === 4 && version.minor >= 3
      ? " Re-export (or downgrade) it to 4.2 JSON; the viewer runs spine-webgl 4.2."
      : version.major < 4 || (version.major === 4 && version.minor === 0)
        ? " Spine 4.2 cannot read this layout (bone/constraint/deform keys differ)."
        : "";
    issues.push(issue("error", "unsupported-version",
      `Spine ${version.raw} JSON (format ${version.format}) is not supported; supported formats: ${formats.join(", ")}.${hint}`));
  }

  if (legacyInheritBones) {
    issues.push(issue("warn", "legacy-inherit",
      `${legacyInheritBones} bone(s) use 4.1 "transform" inheritance; the stock 4.2 reader ignores it ` +
      `(bones fall back to "normal" and twist when animated). js/app.js normalizeSkeletonJson() maps it to "inherit".`));
    if (version && version.format === "4.2") {
      issues.push(issue("warn", "transform-in-4.2", `a ${version.raw} file still uses the 4.1 bone key "transform"`));
    }
  }

  const unknownBoneKeys = new Set();
  for (const bone of bones) {
    for (const key of Object.keys(bone || {})) {
      if (key !== "transform" && !BONE_KEYS.has(key)) unknownBoneKeys.add(key);
    }
  }
  if (unknownBoneKeys.size) {
    issues.push(issue("warn", "unknown-bone-keys", `bone keys the 4.2 reader ignores: ${[...unknownBoneKeys].sort().join(", ")}`));
  }
  const unknownSlotKeys = new Set();
  for (const slot of Array.isArray(data && data.slots) ? data.slots : []) {
    for (const key of Object.keys(slot || {})) if (!SLOT_KEYS.has(key)) unknownSlotKeys.add(key);
  }
  if (unknownSlotKeys.size) {
    issues.push(issue("warn", "unknown-slot-keys", `slot keys the 4.2 reader ignores: ${[...unknownSlotKeys].sort().join(", ")}`));
  }

  const legacyDeform = [];
  const unknownTimelines = new Set();
  const animations = data && data.animations && typeof data.animations === "object" ? data.animations : {};
  for (const [name, anim] of Object.entries(animations)) {
    if (!anim || typeof anim !== "object") continue;
    for (const key of Object.keys(anim)) {
      if (key === "deform") legacyDeform.push(name);
      else if (!ANIMATION_KEYS.has(key)) unknownTimelines.add(`${key} (animation section)`);
    }
    for (const timelines of Object.values(anim.bones || {})) {
      for (const key of Object.keys(timelines || {})) if (!BONE_TIMELINES.has(key)) unknownTimelines.add(`bones.${key}`);
    }
    for (const timelines of Object.values(anim.slots || {})) {
      for (const key of Object.keys(timelines || {})) if (!SLOT_TIMELINES.has(key)) unknownTimelines.add(`slots.${key}`);
    }
  }
  if (legacyDeform.length && options.pageRuntime === "4.0") {
    // The 4.0 runtime reads this section; nothing is lost.
  } else if (legacyDeform.length && options.pageRuntime === "4.2") {
    issues.push(issue("warn", "legacy-deform-timelines",
      `animation(s) ${legacyDeform.join(", ")} keep pre-4.1 "deform" timelines; the official page's 4.2 reader ignored them, and so does the viewer`));
  } else if (legacyDeform.length) {
    issues.push(issue("error", "legacy-deform-timelines",
      `animation(s) ${legacyDeform.join(", ")} keep deform timelines in the pre-4.1 "deform" section, which the 4.2 reader ignores`));
  }
  if (unknownTimelines.size) {
    issues.push(issue("warn", "unknown-timelines", `timelines the 4.2 reader ignores: ${[...unknownTimelines].sort().join(", ")}`));
  }
  if (version && version.format === "4.1" && result.physicsConstraints) {
    issues.push(issue("warn", "physics-in-4.1", `a ${version.raw} file has ${result.physicsConstraints} physics constraint(s), a 4.2 feature`));
  }
  return finish(result);
}

function readVarint(buf, offset) {
  let value = 0;
  let shift = 0;
  for (let i = 0; i < 5; i++) {
    if (offset >= buf.length) return null;
    const b = buf[offset++];
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: value >>> 0, offset };
    shift += 7;
  }
  return null;
}

function readBinaryString(buf, offset) {
  const len = readVarint(buf, offset);
  if (!len) return null;
  if (len.value === 0) return { value: null, offset: len.offset };
  const end = len.offset + len.value - 1;
  if (end > buf.length || len.value > 4096) return null;
  return { value: buf.toString("utf8", len.offset, end), offset: end };
}

/** Read the version string from a binary .skel header (4.x or 3.x layout). */
export function skelVersion(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 9) return null;
  // 4.x: int32 low hash, int32 high hash, string version.
  const v4 = readBinaryString(buf, 8);
  if (v4 && v4.value && /^\d+\.\d+/.test(v4.value)) return v4.value;
  // 3.x: string hash, string version.
  const hash = readBinaryString(buf, 0);
  if (hash) {
    const v3 = readBinaryString(buf, hash.offset);
    if (v3 && v3.value && /^\d+\.\d+/.test(v3.value)) return v3.value;
  }
  return null;
}

export function analyzeSkeletonBinary(buf) {
  const raw = skelVersion(buf);
  const version = parseSpineVersion(raw);
  const issues = [];
  if (!version) {
    issues.push(issue("error", "unknown-version", "cannot read the Spine version from the .skel header"));
  } else if (!SUPPORTED_SKEL_FORMATS.includes(version.format)) {
    issues.push(issue("error", "unsupported-version",
      `Spine ${version.raw} .skel (format ${version.format}) is not supported; binary skeletons must be ${SUPPORTED_SKEL_FORMATS.join(", ")} ` +
      "(the binary layout changed between versions and cannot be normalised). Export JSON instead."));
  }
  return finish({
    kind: "skel",
    spineVersion: version ? version.raw : null,
    format: version ? version.format : null,
    editor: version ? version.editor : null,
    bones: null,
    legacyInheritBones: 0,
    physicsConstraints: null,
    normalized: false,
    issues,
  });
}

function finish(result) {
  result.errors = result.issues.filter((item) => item.level === "error").map((item) => item.message);
  result.warnings = result.issues.filter((item) => item.level === "warn").map((item) => item.message);
  result.ok = result.errors.length === 0;
  return result;
}

export function analyzeSkeletonFile(file, options = {}) {
  const buf = fs.readFileSync(file);
  if (path.extname(file).toLowerCase() === ".skel") return analyzeSkeletonBinary(buf);
  let data;
  try {
    data = JSON.parse(buf.toString("utf8").replace(/^﻿/, ""));
  } catch (error) {
    return finish({
      kind: "json", spineVersion: null, format: null, editor: null, bones: null, legacyInheritBones: 0,
      physicsConstraints: null, normalized: false,
      issues: [issue("error", "unreadable-json", `skeleton JSON unreadable: ${error.message}`)],
    });
  }
  return analyzeSkeletonJson(data, options);
}

/** One-line description for logs. */
export function describeSpine(info) {
  const parts = [`spine ${info.spineVersion || "?"} (${info.kind}${info.format ? ` ${info.format}` : ""})`];
  if (info.legacyInheritBones) parts.push(`${info.legacyInheritBones} legacy transform bone(s) -> inherit at load`);
  if (!info.ok) parts.push("UNSUPPORTED");
  return parts.join(", ");
}
