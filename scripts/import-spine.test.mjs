import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { checkCatalog, framingErrors, imageSize, importSpine, recordSpineVersions, safeId } from "./import-spine.mjs";
import { analyzeSkeletonBinary, analyzeSkeletonJson, parseSpineVersion, skelVersion } from "./spine-version.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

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

function png1x1(r, g, b) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(Buffer.from([0, r, g, b]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const LEGACY = [
  ["chinatsu", "千夏 (Sunna)", "千夏", "assets/ui/icon_Chinatsu.png", "assets/spine/Chinatsu.json", "assets/spine/Chinatsu.atlas", "idle"],
  ["aria", "アリア (Aria)", "アリア", "assets/ui/icon_Aria.png", "assets/spine/Aria.json", "assets/spine/Aria.atlas", "loop3"],
  ["yoshunkou", "葉瞬光 (Ye Shunguang)", "葉瞬光", "assets/ui/icon_YoShunkou.png", "assets/spine/YoShunkou.json", "assets/spine/YoShunkou.atlas", "Loop"],
  ["zhao", "照 (Zhao)", "照", "assets/ui/icon_zhao.png", "assets/spine/Zhao.json", "assets/spine/Zhao.atlas", "Loop"],
  ["dialyn", "ダイアリン (Dialyn)", "ダイアリン", "assets/ui/icon_Dialyn.png", "assets/spine/Dialyn.json", "assets/spine/Dialyn.atlas", "loop"],
  ["banyue", "盤岳 (Banyue)", "盤岳", "assets/ui/icon_Banyue.png", "assets/spine/Banyue.json", "assets/spine/Banyue.atlas", "Loop"],
  ["lucia", "リュシア・エロウェン (Lucia)", "リュシア・エロウェン", "assets/ui/icon_Lucia.png", "assets/spine/リシュア.json", "assets/spine/リシュア.atlas", "loop"],
  ["yidhari", "イドリー・マーフィー (Yidhari)", "イドリー・マーフィー", "assets/ui/icon_Yidhari.png", "assets/spine/yidhari.json", "assets/spine/yidhari.atlas", "idle"],
  ["seed", "「シード」 (Seed)", "「シード」", "assets/ui/icon_Seed.png", "assets/spine/seed.json", "assets/spine/seed.atlas", "loop"],
  ["aofeisi", "オルペウス・マグヌッソン＆「鬼火」 (Orphie Magnusson & \"Magus\")", "オルペウス・マグヌッソン＆「鬼火」", "assets/ui/icon_Aofeisi.png", "assets/spine/Aofeisi.json", "assets/spine/Aofeisi.atlas", "Loop"],
  ["youye", "浮波柚葉 (Ukinami Yuzuha)", "浮波柚葉", "assets/ui/icon_Youye.png", "assets/spine/柚叶.json", "assets/spine/柚叶.atlas", "loop"],
  ["alice", "アリス・タイムフィールド (Alice Thymefield)", "アリス・タイムフィールド", "assets/ui/icon_Alice.png", "assets/spine/爱丽丝.json", "assets/spine/爱丽丝.atlas", "Loop"],
  ["jufufu", "橘福福 (Ju Fufu)", "橘福福", "assets/ui/icon_Jufufu.png", "assets/spine/橘福福.json", "assets/spine/橘福福.atlas", "loop"],
  ["yixuan", "儀玄 (Yixuan)", "儀玄", "assets/ui/icon_Yixuan.png", "assets/spine/儀玄.json", "assets/spine/儀玄.atlas", "idle"],
  ["spanbi", "0号・アンビー (Soldier 0 - Anby)", "0号・アンビー", "assets/ui/icon_SPAnbi.png", "assets/spine/SPアンビー.json", "assets/spine/SPアンビー.atlas", "loop"],
  ["trigger", "「トリガー」 (Trigger)", "「トリガー」", "assets/ui/icon_Trigger.png", "assets/spine/トリガー.json", "assets/spine/トリガー.atlas", "Loop"],
  ["evelyn", "イヴリン・シェヴァリエ (Evelyn Chevalier)", "イヴリン・シェヴァリエ", "assets/ui/icon_Evelyn.png", "assets/spine/Evelyn.json", "assets/spine/Evelyn.atlas", "Loop"],
  ["yao", "アストラ・ヤオ (Astra Yao)", "アストラ・ヤオ", "assets/ui/icon_YaoJiayin.png", "assets/spine/Yao.json", "assets/spine/Yao.atlas", "Loop"],
  ["vivian", "ビビアン・バンシー (Vivian Banshee)", "ビビアン・バンシー", "assets/ui/icon_Vivian.png", "assets/spine/Vivian.json", "assets/spine/Vivian.atlas", "Loop"],
  ["hugo", "ヒューゴ・ヴラド (Hugo Vlad)", "ヒューゴ・ヴラド", "assets/ui/icon_Hugo.png", "assets/spine/hugo.json", "assets/spine/Hugo.atlas", "loop"],
  ["youzhen", "浅羽悠真 (Asaba Harumasa)", "浅羽悠真", "assets/ui/icon_Qianyuyouzhen.png", "assets/spine/悠真.json", "assets/spine/悠真.atlas", "Loop"],
  ["xingjianya", "星見雅 (Hoshimi Miyabi)", "星見雅", "assets/ui/icon_Xingjianya.png", "assets/spine/雅.json", "assets/spine/雅.atlas", "loop"],
];

const RELEASE_DATES = {
  xingjianya: "2024-12-18",
  youzhen: "2024-12-18",
  yao: "2025-01-22",
  evelyn: "2025-02-12",
  spanbi: "2025-03-12",
  trigger: "2025-04-02",
  vivian: "2025-04-23",
  hugo: "2025-05-14",
  yixuan: "2025-06-06",
  jufufu: "2025-06-25",
  youye: "2025-07-16",
  alice: "2025-08-06",
  seed: "2025-09-04",
  aofeisi: "2025-09-24",
  lucia: "2025-10-15",
  yidhari: "2025-11-05",
  dialyn: "2025-11-26",
  banyue: "2025-12-17",
  yoshunkou: "2025-12-30",
  zhao: "2025-12-30",
  chinatsu: "2026-02-06",
  aria: "2026-03-04",
  "nangong-yu": "2026-03-24",
  cissia: "2026-04-15",
  promeia: "2026-05-06",
  "starlight-billy": "2026-05-27",
  velina: "2026-06-17",
  norma: "2026-07-08",
  remielle: "2026-07-29",
  sigrid: "2026-08-19",
  claretta: "2026-09-09",
  roxy: "2026-09-30",
  fionie: "2026-10-21",
  severian: "2026-11-11",
  sunbringer: "2026-12-02",
  robin: "2026-12-02",
  kafka: "2027-01-01",
};

// Spine 4.x binary header: int32 low hash, int32 high hash, varint(len + 1) + utf8 version.
function skelHeader(version, { legacy3 = false } = {}) {
  const str = (text) => Buffer.concat([Buffer.from([Buffer.byteLength(text) + 1]), Buffer.from(text)]);
  if (legacy3) return Buffer.concat([str("hash1234"), str(version), Buffer.alloc(16)]);
  return Buffer.concat([Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), str(version), Buffer.alloc(16)]);
}

function writeSet(dir, { name = "hero", animation = "idle", extraAnimation = null, atlasPage = null, skeletonExt = ".json", spine = "4.2.40", bones = null, skelVersion = "4.2.40" }) {
  fs.mkdirSync(dir, { recursive: true });
  if (skeletonExt === ".json") {
    const animations = { [animation]: {} };
    if (extraAnimation) animations[extraAnimation] = {};
    fs.writeFileSync(
      path.join(dir, `${name}.json`),
      JSON.stringify({
        skeleton: spine == null ? { width: 1, height: 1 } : { spine, width: 1, height: 1 },
        bones: bones || [{ name: "root" }],
        animations,
      })
    );
  } else {
    fs.writeFileSync(path.join(dir, `${name}.skel`), skelHeader(skelVersion));
  }
  const page = atlasPage || `${name}.png`;
  const pageName = path.basename(page);
  if (page.includes("/")) fs.mkdirSync(path.dirname(path.join(dir, page)), { recursive: true });
  const color = crypto.createHash("sha1").update(name).digest();
  const image = png1x1(color[0], color[1], color[2] || 1);
  fs.writeFileSync(path.join(dir, pageName), image);
  fs.writeFileSync(
    path.join(dir, `${name}.atlas`),
    `${page}\nsize: 1, 1\nfilter: Linear, Linear\nbox\nbounds: 0, 0, 1, 1\n`
  );
}

function hashTree(dir) {
  const hashes = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else hashes.push(`${path.relative(dir, full)}:${crypto.createHash("sha1").update(fs.readFileSync(full)).digest("hex")}`);
    }
  };
  walk(dir);
  return hashes;
}

test("legacy ZZZ catalog matches the original viewer and every file resolves", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "data", "catalog.json"), "utf8"));
  assert.equal(catalog.defaultIp, "zzz");
  // ZZZ stays the first IP and the default; Genshin Impact follows it.
  assert.equal(catalog.ips[0].id, "zzz");
  assert.deepEqual(catalog.ips.map((ip) => ip.id), ["zzz", "genshin"]);
  const zzz = catalog.ips[0];
  assert.equal(zzz.namesFile, "zenless_zone_zero_characters.csv");
  assert.equal(zzz.characters.length, LEGACY.length + 15);
  zzz.characters.slice(0, LEGACY.length).forEach((character, index) => {
    const [id, name, alt, icon, skeleton, atlas, animation] = LEGACY[index];
    assert.equal(character.id, id);
    assert.equal(character.name, name);
    assert.equal(character.alt, alt);
    assert.equal(character.icon, icon);
    assert.equal(character.variants[0].skeleton, skeleton);
    assert.equal(character.variants[0].atlas, atlas);
    assert.equal(character.variants[0].animation, animation);
  });
  const added = Object.fromEntries(zzz.characters.slice(LEGACY.length).map((character) => [character.id, character]));
  assert.deepEqual(added.sunbringer.variants.map((variant) => variant.id), ["dracaene", "form-01", "lindverne"]);
  assert.deepEqual(added.sunbringer.variants.map((variant) => variant.label), ["ドラキナ", "エルダ", "リンドヴェルヌ"]);
  assert.equal(added.sunbringer.names.ja, "サンブリンガー");
  assert.equal(added.robin.names.en, "Robin");
  assert.equal(added.kafka.names.ja, "カフカ");
  assert.equal(added.robin.variants.length, 1);
  assert.equal(added.kafka.variants.length, 1);
  assert.equal(added.sunbringer.added, 1);
  assert.equal(added.robin.added, 2);
  assert.equal(added.kafka.added, 3);
  for (const character of zzz.characters.slice(0, LEGACY.length)) {
    assert.equal(character.added, undefined);
  }
  const byId = Object.fromEntries(zzz.characters.map((character) => [character.id, character]));
  assert.deepEqual(Object.keys(RELEASE_DATES).sort(), Object.keys(byId).sort());
  for (const [id, date] of Object.entries(RELEASE_DATES)) {
    assert.equal(byId[id].release_date, date, id);
  }
  assert.equal(byId["nangong-yu"].names.ja, "南宮羽");
  assert.equal(byId["starlight-billy"].names.en, "Starlight - Billy");
  assert.equal(byId.roxy.names.ja, "ロクシー・イフリータ・プライス");
  assert.equal(byId.sunbringer.names.cn, "挽昼");
  assert.equal(byId.severian.variants[0].id, "default");
  assert.equal(byId.roxy.icon, "assets/zzz/characters/roxy/icon.png");
  const result = checkCatalog({ root: repoRoot });
  assert.deepEqual(result.errors, []);
  assert.equal(fs.existsSync(path.join(repoRoot, "assets/spine/Chinatsu.json")), true);
  assert.equal(fs.existsSync(path.join(repoRoot, "assets/ui/icon_Chinatsu.png")), true);
});

test("import is idempotent and registers a new IP, character, icon, and set", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-import-"));
  const input = path.join(root, "extractor");
  writeSet(path.join(input, "organized", "combat"), { name: "hero", animation: "idle", extraAnimation: "attack" });
  fs.writeFileSync(
    path.join(input, "result.json"),
    JSON.stringify({
      characterId: "hero",
      characterName: "Hero",
      names: { en: "Hero", ja: "ヒーロー", cn: "英雄" },
      rarity: "S",
      sets: [{ id: "combat", dir: "organized/combat", animation: "attack" }],
    })
  );
  const icon = path.join(root, "icon.png");
  fs.writeFileSync(icon, PNG);

  const options = {
    root,
    ip: "demo-ip",
    ipName: "Demo IP",
    input,
    icon,
    character: "hero",
    name: "Hero",
  };
  const first = importSpine(options);
  assert.equal(first.createdIp, true);
  assert.equal(first.characters[0].variants[0].animation, "attack");
  assert.equal(first.characters[0].variants[0].skeleton, "assets/demo-ip/characters/hero/combat/hero.json");
  const catalogText = fs.readFileSync(path.join(root, "data", "catalog.json"), "utf8");
  const files = hashTree(path.join(root, "assets"));

  const second = importSpine(options);
  assert.equal(second.createdIp, false);
  assert.equal(second.wroteCatalog, false);
  assert.equal(fs.readFileSync(path.join(root, "data", "catalog.json"), "utf8"), catalogText);
  assert.deepEqual(hashTree(path.join(root, "assets")), files);

  const catalog = JSON.parse(catalogText);
  assert.equal(catalog.defaultIp, "demo-ip");
  assert.equal(catalog.ips[0].name, "Demo IP");
  const character = catalog.ips[0].characters[0];
  assert.equal(character.names.ja, "ヒーロー");
  assert.equal(character.rarity, "S");
  assert.equal(character.icon, "assets/demo-ip/characters/hero/icon.png");
  assert.equal(character.variants.length, 1);
  const checked = checkCatalog({ root });
  assert.deepEqual(checked.errors, []);
});

test("a second set appends, a repeated set id updates in place, and hand-written fields stay", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-merge-"));
  const catalogPath = path.join(root, "data", "catalog.json");
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  fs.writeFileSync(
    catalogPath,
    JSON.stringify({
      version: 1,
      defaultIp: "zzz",
      ips: [{
        id: "zzz",
        name: "Zenless Zone Zero",
        accent: "#ffd700",
        characters: [{
          id: "chinatsu",
          name: "千夏 (Chinatsu)",
          alt: "千夏",
          icon: "assets/ui/icon_Chinatsu.png",
          sets: [{ id: "default", label: "default", skeleton: "assets/spine/Chinatsu.json", atlas: "assets/spine/Chinatsu.atlas", animation: "idle", format: "json" }],
        }],
      }],
    }, null, 2) + "\n"
  );
  const input = path.join(root, "in");
  writeSet(path.join(input, "organized", "summer"), { name: "summer", animation: "loop" });
  importSpine({ root, ip: "zzz", input, character: "chinatsu" });
  let catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const chinatsu = catalog.ips[0].characters[0];
  assert.equal(chinatsu.alt, "千夏");
  assert.equal(chinatsu.icon, "assets/ui/icon_Chinatsu.png");
  assert.equal(chinatsu.sets, undefined);
  assert.equal(chinatsu.variants[0].skeleton, "assets/spine/Chinatsu.json");
  assert.equal(chinatsu.variants[1].id, "summer");
  assert.equal(chinatsu.variants[1].animation, "loop");
  assert.equal(catalog.ips[0].accent, "#ffd700");

  writeSet(path.join(input, "organized", "summer"), { name: "summer", animation: "loop", extraAnimation: "idle" });
  importSpine({ root, ip: "zzz", input, character: "chinatsu", animation: "idle" });
  catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  assert.equal(catalog.ips[0].characters.length, 1);
  assert.equal(catalog.ips[0].characters[0].variants.length, 2);
  assert.equal(catalog.ips[0].characters[0].variants[1].animation, "idle");
  assert.equal(catalog.defaultIp, "zzz");
});

test("result.json can group sets, repair atlas page paths, and keep non-ascii folder ids stable", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-group-"));
  const input = path.join(root, "in");
  writeSet(path.join(input, "organized", "idle"), { name: "idle", animation: "idle" });
  writeSet(path.join(input, "organized", "千夏"), {
    name: "natsu",
    animation: "idle",
    atlasPage: "images/natsu.png",
  });
  fs.writeFileSync(path.join(input, "organized", "千夏", "natsu.png"), PNG);
  fs.writeFileSync(
    path.join(input, "result.json"),
    JSON.stringify({
      characters: [{
        id: "natsu",
        name: "Natsu",
        names: { en: "Natsu" },
        sets: ["idle", "千夏"],
      }],
    })
  );
  const first = importSpine({ root, ip: "sample", ipName: "Sample", input });
  assert.equal(first.characters.length, 1);
  assert.equal(first.characters[0].variants.length, 2);
  const oddId = safeId("千夏", "set");
  const atlas = fs.readFileSync(path.join(root, "assets", "sample", "characters", "natsu", oddId, "natsu.atlas"), "utf8");
  assert.match(atlas, /^natsu\.png/m);
  assert.equal(fs.existsSync(path.join(root, "assets", "sample", "characters", "natsu", oddId, "natsu.png")), true);
  const second = importSpine({ root, ip: "sample", input });
  assert.equal(second.wroteCatalog, false);
  assert.deepEqual(second.characters[0].variants.map((set) => set.id), first.characters[0].variants.map((set) => set.id));
});

test("skel sets, per-set characters, dry-run, and rejected ids", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-skel-"));
  const input = path.join(root, "in");
  writeSet(path.join(input, "organized", "alpha"), { name: "alpha", skeletonExt: ".skel" });
  writeSet(path.join(input, "organized", "beta"), { name: "beta", animation: "Loop" });
  const dry = importSpine({ root, ip: "wave", input, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(fs.existsSync(path.join(root, "assets")), false);
  assert.equal(fs.existsSync(path.join(root, "data")), false);

  const imported = importSpine({ root, ip: "wave", input, animation: "Loop" });
  assert.equal(imported.characters.length, 2);
  const alpha = imported.characters.find((character) => character.id === "alpha");
  assert.equal(alpha.variants[0].format, "skel");
  assert.equal(alpha.variants[0].animation, "Loop");
  const checked = checkCatalog({ root });
  assert.deepEqual(checked.errors, []);

  assert.throws(() => importSpine({ root, ip: "../zzz", input }), /--ip/);
  assert.throws(() => importSpine({ root, ip: "wave", input: path.join(root, "missing") }), /Input directory/);
  const bare = path.join(root, "bare");
  fs.mkdirSync(bare);
  assert.throws(() => importSpine({ root, ip: "wave", input: bare }), /organized/);
});

test("missing atlas pages are filled so every region page resolves", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-fill-"));
  const input = path.join(root, "in");
  const dir = path.join(input, "organized", "hero");
  writeSet(dir, { name: "hero", animation: "idle" });
  fs.appendFileSync(path.join(dir, "hero.atlas"), "missing.png\nsize: 4, 2\nfilter: Linear, Linear\ngone\nbounds: 0, 0, 1, 1\n");
  importSpine({ root, ip: "demo", input, character: "hero" });
  const atlas = fs.readFileSync(path.join(root, "assets", "demo", "characters", "hero", "hero", "hero.atlas"), "utf8");
  assert.match(atlas, /missing\.png/);
  const placeholder = path.join(root, "assets", "demo", "characters", "hero", "hero", "missing.png");
  assert.equal(fs.existsSync(placeholder), true);
  const checked = checkCatalog({ root });
  assert.deepEqual(checked.errors, []);
});

test("replacing an imported icon removes the previous icon file in the character folder", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-icon-"));
  const input = path.join(root, "in");
  writeSet(path.join(input, "organized", "only"), { name: "only", animation: "idle" });
  const png = path.join(root, "a.png");
  const webp = path.join(root, "b.webp");
  fs.writeFileSync(png, PNG);
  fs.writeFileSync(webp, PNG);
  importSpine({ root, ip: "demo", input, character: "only", icon: png });
  const iconPng = path.join(root, "assets", "demo", "characters", "only", "icon.png");
  assert.equal(fs.existsSync(iconPng), true);
  importSpine({ root, ip: "demo", input, character: "only", icon: webp });
  assert.equal(fs.existsSync(iconPng), false);
  assert.equal(fs.existsSync(path.join(root, "assets", "demo", "characters", "only", "icon.webp")), true);
  const catalog = JSON.parse(fs.readFileSync(path.join(root, "data", "catalog.json"), "utf8"));
  assert.equal(catalog.ips[0].characters[0].icon, "assets/demo/characters/only/icon.webp");
});

test("manifest.json imports release date, english id, and the bundled icon", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-manifest-"));
  const input = path.join(root, "in");
  const dir = path.join(input, "organized", "UISpineHero");
  writeSet(dir, { name: "hero", animation: "Loop6" });
  fs.writeFileSync(path.join(dir, "icon.png"), PNG);
  fs.writeFileSync(
    path.join(input, "manifest.json"),
    JSON.stringify([{
      set: "UISpineHero",
      character_ja: "ヒーロー",
      character_en: "Starlight Hero",
      release_date: "2026-05-27",
    }])
  );
  const imported = importSpine({ root, ip: "zzz", input });
  assert.equal(imported.characters[0].id, "starlight-hero");
  assert.equal(imported.characters[0].variants[0].id, "default");
  assert.equal(imported.characters[0].variants[0].animation, "Loop6");
  const catalogPath = path.join(root, "data", "catalog.json");
  let catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const character = catalog.ips[0].characters[0];
  assert.equal(character.release_date, "2026-05-27");
  assert.equal(character.names.ja, "ヒーロー");
  assert.equal(character.names.en, "Starlight Hero");
  assert.equal(character.icon, "assets/zzz/characters/starlight-hero/icon.png");
  assert.equal(character.variants[0].label, "ヒーロー");
  const again = importSpine({ root, ip: "zzz", input });
  assert.equal(again.wroteCatalog, false);
  catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  assert.equal(catalog.ips[0].characters[0].release_date, "2026-05-27");

  fs.writeFileSync(
    path.join(input, "manifest.json"),
    JSON.stringify([{ set: "UISpineHero", character_en: "Starlight Hero", release_date: "2026-13-40" }])
  );
  assert.throws(() => importSpine({ root, ip: "zzz", input }), /release_date/);
});

test("imageSize reads png and the YoShunkou webp pages", () => {
  assert.deepEqual(imageSize(PNG), { width: 1, height: 1 });
  const webp = fs.readFileSync(path.join(repoRoot, "assets/spine/images/UISpine_YohShunkou.webp"));
  assert.deepEqual(imageSize(webp), { width: 2048, height: 2046 });
  const webp2 = fs.readFileSync(path.join(repoRoot, "assets/spine/images/UISpine_YohShunkou_2.webp"));
  assert.deepEqual(imageSize(webp2), { width: 1448, height: 1934 });
});

test("added order increases for newer characters and is kept on reimport", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-added-"));
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  writeSet(path.join(first, "organized", "one"), { name: "one", animation: "idle" });
  writeSet(path.join(second, "organized", "two"), { name: "two", animation: "idle" });
  importSpine({ root, ip: "demo", input: first, character: "one", name: "One" });
  importSpine({ root, ip: "demo", input: second, character: "two", name: "Two" });
  const catalogPath = path.join(root, "data", "catalog.json");
  let catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const one = catalog.ips[0].characters.find((character) => character.id === "one");
  const two = catalog.ips[0].characters.find((character) => character.id === "two");
  assert.ok(one.added < two.added);
  const kept = one.added;
  importSpine({ root, ip: "demo", input: first, character: "one", name: "One" });
  catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  assert.equal(catalog.ips[0].characters.find((character) => character.id === "one").added, kept);
  assert.equal(catalog.ips[0].characters.find((character) => character.id === "two").added, two.added);
});

test("a matching skeleton filename updates that variant and skips sets with no skeleton", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-retarget-"));
  const catalogPath = path.join(root, "data", "catalog.json");
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  fs.writeFileSync(
    catalogPath,
    JSON.stringify({
      version: 1,
      defaultIp: "zzz",
      ips: [{
        id: "zzz",
        name: "Zenless Zone Zero",
        characters: [{
          id: "sunbringer",
          name: "サンブリンガー (Sunbringer)",
          icon: "assets/zzz/characters/sunbringer/icon.png",
          names: { ja: "サンブリンガー", en: "Sunbringer" },
          variants: [{
            id: "dracaene",
            label: "ドラキナ",
            skeleton: "assets/zzz/characters/sunbringer/dracaene/4754774537117495324.json",
            atlas: "assets/zzz/characters/sunbringer/dracaene/4754774537117495324.atlas",
            animation: "loop",
            format: "json",
          }],
        }],
      }],
    }, null, 2) + "\n"
  );
  const input = path.join(root, "in");
  writeSet(path.join(input, "organized", "UISpineCampusLead"), { name: "4754774537117495324", animation: "loop" });
  fs.mkdirSync(path.join(input, "organized", "_mismatch"), { recursive: true });
  fs.writeFileSync(path.join(input, "organized", "_mismatch", "note.png"), PNG);
  fs.writeFileSync(
    path.join(input, "result.json"),
    JSON.stringify({
      sets: [
        { name: "UISpineCampusLead" },
        { name: "_mismatch", complete: false, special: true },
      ],
    })
  );
  const result = importSpine({ root, ip: "zzz", input });
  assert.deepEqual(result.characters.map((character) => character.id), ["sunbringer"]);
  assert.equal(result.characters[0].variants[0].id, "dracaene");
  assert.equal(
    result.characters[0].variants[0].skeleton,
    "assets/zzz/characters/sunbringer/dracaene/4754774537117495324.json"
  );
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const character = catalog.ips[0].characters[0];
  assert.equal(character.name, "サンブリンガー (Sunbringer)");
  assert.equal(character.names.ja, "サンブリンガー");
  assert.equal(character.icon, "assets/zzz/characters/sunbringer/icon.png");
  assert.equal(character.variants[0].label, "ドラキナ");
  assert.equal(character.variants.length, 1);
  assert.equal(character.added, 1);
  assert.equal(fs.existsSync(path.join(root, "assets/zzz/characters/UISpineCampusLead")), false);
});

test("check rejects a texture size mismatch and a byte-identical page from another set", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-dup-"));
  const input = path.join(root, "in");
  writeSet(path.join(input, "organized", "alpha"), { name: "alpha", animation: "idle" });
  writeSet(path.join(input, "organized", "beta"), { name: "beta", animation: "idle" });
  const shared = png1x1(9, 9, 9);
  fs.writeFileSync(path.join(input, "organized", "alpha", "alpha.png"), shared);
  fs.writeFileSync(path.join(input, "organized", "beta", "beta.png"), shared);
  importSpine({ root, ip: "demo", input });
  const duplicated = checkCatalog({ root });
  assert.equal(duplicated.ok, false);
  assert.match(duplicated.errors.join("\n"), /byte-identical/);

  const sized = path.join(input, "organized", "beta", "beta.atlas");
  fs.writeFileSync(sized, "beta.png\nsize: 9, 8\nfilter: Linear, Linear\nbox\nbounds: 0, 0, 1, 1\n");
  fs.writeFileSync(path.join(input, "organized", "beta", "beta.png"), png1x1(1, 2, 3));
  importSpine({ root, ip: "demo", input });
  const mismatched = checkCatalog({ root });
  assert.equal(mismatched.ok, false);
  assert.match(mismatched.errors.join("\n"), /beta\.png is 1x1, atlas size is 9x8/);
});

test("CLI --check succeeds for this repo and --help exits 0", () => {
  const help = spawnSync(process.execPath, ["scripts/import-spine.mjs", "--help"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--input/);

  const check = spawnSync(process.execPath, ["scripts/import-spine.mjs", "--check", "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(check.status, 0, check.stderr || check.stdout);
  const payload = JSON.parse(check.stdout);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.errors, []);

  const missing = spawnSync(process.execPath, ["scripts/import-spine.mjs", "--ip", "demo"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--input/);
});

test("viewer maps spine 4.1 bone `transform` to 4.2 `inherit` for every legacy skeleton", () => {
  const src = fs.readFileSync(path.join(repoRoot, "js/app.js"), "utf8");
  const start = src.indexOf("function normalizeSkeletonJson");
  assert.ok(start >= 0, "normalizeSkeletonJson is defined in js/app.js");
  const end = src.indexOf("\n}\n", start) + 2;
  const normalizeSkeletonJson = new Function(`${src.slice(start, end)}\nreturn normalizeSkeletonJson;`)();

  const sample = normalizeSkeletonJson(JSON.stringify({
    skeleton: { spine: "4.1.24" },
    bones: [{ name: "root" }, { name: "a", parent: "root", transform: "noRotationOrReflection" }, { name: "b", inherit: "noScale" }],
  }));
  assert.deepEqual(sample.bones.map((b) => [b.inherit, b.transform]), [[undefined, undefined], ["noRotationOrReflection", undefined], ["noScale", undefined]]);

  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "data/catalog.json"), "utf8"));
  let legacy = 0;
  for (const ip of catalog.ips) for (const ch of ip.characters) for (const v of ch.variants || []) {
    if (v.format !== "json") continue;
    const raw = fs.readFileSync(path.join(repoRoot, v.skeleton), "utf8");
    const before = JSON.parse(raw).bones.filter((b) => b.transform).length;
    const after = normalizeSkeletonJson(raw).bones;
    assert.equal(after.filter((b) => b.transform).length, 0, `${ch.id}/${v.id}`);
    if (before) legacy++;
  }
  assert.ok(legacy > 0, "the catalog contains spine 4.1 json skeletons");
});

test("parseSpineVersion reads plain and downgraded version strings", () => {
  assert.deepEqual(
    { ...parseSpineVersion("4.1-from-4.2-from-4.3.26") },
    { raw: "4.1-from-4.2-from-4.3.26", major: 4, minor: 1, patch: null, format: "4.1", editor: "4.3.26", downgraded: true }
  );
  assert.equal(parseSpineVersion("4.2.43").format, "4.2");
  assert.equal(parseSpineVersion("4.2.43").downgraded, false);
  assert.equal(parseSpineVersion("4.2-from-4.3.23").format, "4.2");
  assert.equal(parseSpineVersion("3.8.99").format, "3.8");
  assert.equal(parseSpineVersion(""), null);
  assert.equal(parseSpineVersion("abc"), null);
  assert.equal(parseSpineVersion(undefined), null);
});

test("analyzeSkeletonJson accepts 4.1/4.2, flags 4.1 inheritance, and rejects other versions", () => {
  const v41 = analyzeSkeletonJson({
    skeleton: { spine: "4.1.24" },
    bones: [{ name: "root" }, { name: "a", parent: "root", transform: "noScale" }, { name: "b", parent: "a", transform: "onlyTranslation" }],
    animations: { idle: { bones: { a: { rotate: [] } }, attachments: {} } },
  });
  assert.equal(v41.ok, true);
  assert.equal(v41.format, "4.1");
  assert.equal(v41.legacyInheritBones, 2);
  assert.equal(v41.normalized, true);
  assert.match(v41.warnings.join("\n"), /2 bone\(s\) use 4.1 "transform"/);

  const v42 = analyzeSkeletonJson({ skeleton: { spine: "4.2-from-4.3.23" }, bones: [{ name: "root", inherit: "noScale" }] });
  assert.equal(v42.ok, true);
  assert.deepEqual(v42.warnings, []);

  const mixed = analyzeSkeletonJson({ skeleton: { spine: "4.2.10" }, bones: [{ name: "root", transform: "noScale" }] });
  assert.equal(mixed.ok, true);
  assert.ok(mixed.issues.some((item) => item.code === "transform-in-4.2"));

  for (const spine of ["3.8.99", "4.0.64", "4.3.23", "5.0.1"]) {
    const result = analyzeSkeletonJson({ skeleton: { spine }, bones: [] });
    assert.equal(result.ok, false, spine);
    assert.ok(result.issues.some((item) => item.code === "unsupported-version"), spine);
  }
  assert.ok(analyzeSkeletonJson({ skeleton: {}, bones: [] }).issues.some((item) => item.code === "unknown-version"));
  assert.ok(analyzeSkeletonJson({ bones: [] }).issues.some((item) => item.code === "unknown-version"));

  const deform = analyzeSkeletonJson({ skeleton: { spine: "4.1.10" }, bones: [], animations: { idle: { deform: {} } } });
  assert.equal(deform.ok, false);
  assert.ok(deform.issues.some((item) => item.code === "legacy-deform-timelines"));

  const odd = analyzeSkeletonJson({
    skeleton: { spine: "4.1.24" },
    bones: [{ name: "root", foo: 1 }],
    slots: [{ name: "s", bone: "root", bar: 1 }],
    physics: [{ name: "p", bone: "root" }],
    animations: { idle: { bones: { root: { wobble: [] } }, slots: { s: { tint: [] } } } },
  });
  assert.equal(odd.ok, true);
  const codes = odd.issues.map((item) => item.code);
  for (const code of ["unknown-bone-keys", "unknown-slot-keys", "unknown-timelines", "physics-in-4.1"]) assert.ok(codes.includes(code), code);
});

test("skel headers: 4.2 is supported, 4.1 / 3.x binaries and unreadable headers fail", () => {
  assert.equal(skelVersion(skelHeader("4.2.43")), "4.2.43");
  assert.equal(skelVersion(skelHeader("3.8.99", { legacy3: true })), "3.8.99");
  assert.equal(analyzeSkeletonBinary(skelHeader("4.2.43")).ok, true);
  const v41 = analyzeSkeletonBinary(skelHeader("4.1.24"));
  assert.equal(v41.ok, false);
  assert.match(v41.errors[0], /cannot be normalised/);
  assert.equal(analyzeSkeletonBinary(skelHeader("3.8.99", { legacy3: true })).ok, false);
  assert.equal(analyzeSkeletonBinary(Buffer.from("not-a-real-skel")).ok, false);
});

test("import records spineVersion, keeps 4.1 json byte-identical, and reports transform bones", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-version-"));
  const input = path.join(root, "extractor");
  const legacyBones = [
    { name: "root" },
    { name: "hair", parent: "root", transform: "noRotationOrReflection" },
    { name: "cloth", parent: "root", transform: "noScale" },
  ];
  writeSet(path.join(input, "organized", "old"), { name: "old", spine: "4.1-from-4.2-from-4.3.26", bones: legacyBones });
  writeSet(path.join(input, "organized", "new"), { name: "new", spine: "4.2.43" });
  writeSet(path.join(input, "organized", "bin"), { name: "bin", skeletonExt: ".skel", skelVersion: "4.2.40" });
  const source = fs.readFileSync(path.join(input, "organized", "old", "old.json"));

  const result = importSpine({ root, ip: "demo", input });
  const byId = Object.fromEntries(result.characters.map((character) => [character.id, character.variants[0]]));
  assert.equal(byId.old.spine.legacyInheritBones, 2);
  assert.equal(byId.old.spine.format, "4.1");
  assert.equal(byId.new.spine.legacyInheritBones, 0);
  assert.equal(byId.bin.spineVersion, "4.2.40");

  const catalog = JSON.parse(fs.readFileSync(path.join(root, "data", "catalog.json"), "utf8"));
  const stored = Object.fromEntries(catalog.ips[0].characters.map((character) => [character.id, character.variants[0]]));
  assert.equal(stored.old.spineVersion, "4.1-from-4.2-from-4.3.26");
  assert.equal(stored.new.spineVersion, "4.2.43");
  assert.equal(stored.bin.spineVersion, "4.2.40");
  assert.equal(stored.old.spine, undefined, "only the version string is stored in the catalog");
  assert.deepEqual(fs.readFileSync(path.join(root, stored.old.skeleton)), source);
  assert.deepEqual(checkCatalog({ root }).errors, []);

  const cli = spawnSync(process.execPath, [path.join(repoRoot, "scripts/import-spine.mjs"), "--ip", "demo", "--input", input, "--dry-run"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stderr, /old\/old \(old\.json\): spine 4\.1-from-4\.2-from-4\.3\.26 \(json 4\.1\), 2 legacy transform bone/);
  assert.match(cli.stdout, /2 transform->inherit bone/);
});

test("unsupported spine versions fail the whole import before anything is written", () => {
  for (const [label, opts] of [
    ["4.3 json", { spine: "4.3.23" }],
    ["3.8 json", { spine: "3.8.99" }],
    ["no version", { spine: null }],
    ["4.1 skel", { skeletonExt: ".skel", skelVersion: "4.1.24" }],
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-reject-"));
    const input = path.join(root, "extractor");
    writeSet(path.join(input, "organized", "good"), { name: "good" });
    writeSet(path.join(input, "organized", "bad"), { name: "bad", ...opts });
    assert.throws(() => importSpine({ root, ip: "demo", input }), /Unsupported Spine skeleton version; nothing was imported[\s\S]*bad\/bad/, label);
    assert.equal(fs.existsSync(path.join(root, "data", "catalog.json")), false, label);
    assert.equal(fs.existsSync(path.join(root, "assets")), false, label);

    const cli = spawnSync(process.execPath, [path.join(repoRoot, "scripts/import-spine.mjs"), "--ip", "demo", "--input", input], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(cli.status, 1, label);
    assert.match(cli.stderr, /Unsupported Spine skeleton version/, label);
  }
});

test("check requires a matching spineVersion and --record-spine-versions repairs it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-record-"));
  const input = path.join(root, "extractor");
  writeSet(path.join(input, "organized", "hero"), { name: "hero", spine: "4.1.24" });
  importSpine({ root, ip: "demo", input });
  const catalogPath = path.join(root, "data", "catalog.json");
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  delete catalog.ips[0].characters[0].variants[0].spineVersion;
  fs.writeFileSync(catalogPath, JSON.stringify(catalog));
  assert.match(checkCatalog({ root }).errors.join("\n"), /spineVersion missing \(skeleton is 4\.1\.24\)/);

  const recorded = recordSpineVersions({ root });
  assert.deepEqual(recorded.changed, ["demo/hero/hero: 4.1.24"]);
  assert.deepEqual(checkCatalog({ root }).errors, []);

  const skeletonPath = path.join(root, "assets/demo/characters/hero/hero/hero.json");
  const data = JSON.parse(fs.readFileSync(skeletonPath, "utf8"));
  data.skeleton.spine = "4.3.10";
  fs.writeFileSync(skeletonPath, JSON.stringify(data));
  const errors = checkCatalog({ root }).errors.join("\n");
  assert.match(errors, /Spine 4\.3\.10 JSON \(format 4\.3\) is not supported/);
  assert.equal(recordSpineVersions({ root }).ok, false);
});

test("every catalog variant records the spine version of its skeleton", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "data/catalog.json"), "utf8"));
  const formats = new Set();
  for (const ip of catalog.ips) for (const ch of ip.characters) for (const v of ch.variants || []) {
    assert.equal(typeof v.spineVersion, "string", `${ch.id}/${v.id}`);
    formats.add(parseSpineVersion(v.spineVersion).format);
  }
  assert.deepEqual([...formats].sort(), ["4.1", "4.2"]);
});

// ---------------------------------------------------------------- framing

function viewerFramingApi() {
  const src = fs.readFileSync(path.join(repoRoot, "js/app.js"), "utf8");
  const start = src.indexOf("const FRAMING_FACE_ANCHOR");
  const end = src.indexOf("class CharacterApp");
  assert.ok(start >= 0 && end > start, "framing helpers are defined in js/app.js");
  return new Function(
    `${src.slice(start, end)}\nreturn { validFraming, framingCamera, FRAMING_FACE_ANCHOR, FRAMING_MAX_WIDTH_ZOOM_OUT };`
  )();
}

test("framingErrors accepts a compute-framing result and rejects malformed framings", () => {
  assert.deepEqual(framingErrors(undefined), []);
  assert.deepEqual(framingErrors({ x: -12.5, y: 3000, height: 9000, width: 3000, source: "face" }), []);
  assert.deepEqual(framingErrors({ x: 0, y: 0, height: 1, width: 1, source: "manual" }), []);
  assert.deepEqual(framingErrors(null), ["must be an object"]);
  assert.deepEqual(framingErrors([1, 2]), ["must be an object"]);
  const bad = framingErrors({ x: "1", y: null, height: 0, width: -3, source: "guess", zoom: 2 });
  assert.deepEqual(bad, [
    "x must be a finite number",
    "y must be a finite number",
    "height must be > 0",
    "width must be > 0",
    "source must be one of face, manual, auto, bounds",
    'unknown key "zoom"',
  ]);
});

test("check validates framing and a re-import keeps it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spine-framing-"));
  const input = path.join(root, "in");
  writeSet(path.join(input, "organized", "hero"), { name: "hero", animation: "idle" });
  importSpine({ root, ip: "demo", input, character: "hero" });
  const catalogPath = path.join(root, "data", "catalog.json");
  assert.deepEqual(checkCatalog({ root }).errors, [], "no framing is valid (viewer falls back to bounds)");

  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const framing = { x: 1, y: 2, height: 300, width: 100, source: "manual" };
  catalog.ips[0].characters[0].variants[0].framing = framing;
  fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
  assert.deepEqual(checkCatalog({ root }).errors, []);

  importSpine({ root, ip: "demo", input, character: "hero" });
  const again = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  assert.deepEqual(again.ips[0].characters[0].variants[0].framing, framing);

  again.ips[0].characters[0].variants[0].framing = { ...framing, height: Number.NaN, source: "x" };
  fs.writeFileSync(catalogPath, JSON.stringify(again));
  const errors = checkCatalog({ root }).errors.join("\n");
  assert.match(errors, /demo\/hero\/hero framing height must be a finite number/);
  assert.match(errors, /demo\/hero\/hero framing source must be one of face, manual, auto/);
});

test("every catalog variant has a framing and the viewer accepts it", () => {
  const { validFraming } = viewerFramingApi();
  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "data/catalog.json"), "utf8"));
  let count = 0;
  for (const ip of catalog.ips) for (const ch of ip.characters) for (const v of ch.variants || []) {
    assert.deepEqual(framingErrors(v.framing), [], `${ch.id}/${v.id}`);
    assert.ok(v.framing, `${ch.id}/${v.id} has no framing; run scripts/compute-framing.py --only ${ch.id}`);
    assert.ok(validFraming(v.framing), `${ch.id}/${v.id}`);
    count++;
  }
  assert.ok(count >= 39);
  assert.equal(validFraming({ x: 0, y: 0, height: 0, width: 1 }), null);
  assert.equal(validFraming({ x: 0, y: 0, height: 1 }), null);
  assert.equal(validFraming(null), null);
});

test("viewer framing constants match scripts/compute-framing.py", () => {
  const { FRAMING_FACE_ANCHOR } = viewerFramingApi();
  const py = fs.readFileSync(path.join(repoRoot, "scripts/compute-framing.py"), "utf8");
  const anchor = Number(/^FACE_ANCHOR = ([\d.]+)/m.exec(py)[1]);
  assert.equal(FRAMING_FACE_ANCHOR, anchor);
});

test("framingCamera puts the face at the anchor, keeps the face size per stage height, and fits narrow stages", () => {
  const { framingCamera, FRAMING_FACE_ANCHOR, FRAMING_MAX_WIDTH_ZOOM_OUT } = viewerFramingApi();
  const framing = { x: 100, y: 5000, height: 10000, width: 3000 };
  // Screen y (CSS px from the top) of a world y, for a camera centred at view.y.
  const screenY = (view, cssH, wy) => cssH / 2 - (wy - view.y) / view.perPx;
  const screenX = (view, cssW, wx) => cssW / 2 + (wx - view.x) / view.perPx;

  // Desktop: height-limited. The face is at the anchor and the framed height fills the stage.
  const desktop = framingCamera(framing, 1920, 1080, { left: 114, top: 0, width: 1806, height: 1080 });
  assert.ok(Math.abs(desktop.perPx - 10000 / 1080) < 1e-9);
  assert.ok(Math.abs(screenY(desktop, 1080, 5000) - 1080 * FRAMING_FACE_ANCHOR) < 1e-6);
  assert.ok(Math.abs(screenX(desktop, 1920, 100) - (114 + 1806 / 2)) < 1e-6);

  // Same aspect at another size (or DPR): same picture, scaled.
  const half = framingCamera(framing, 960, 540, { left: 57, top: 0, width: 903, height: 540 });
  assert.ok(Math.abs(half.perPx - desktop.perPx * 2) < 1e-9);
  assert.ok(Math.abs(screenY(half, 540, 5000) / 540 - FRAMING_FACE_ANCHOR) < 1e-9);

  // Portrait phone: width-limited, the body width fits the stage and the face stays in the upper half.
  const stage = { left: 84, top: 0, width: 306, height: 844 };
  const slim = framingCamera(framing, 390, 844, stage); // 3000 wide fits at the height zoom
  assert.ok(Math.abs(slim.perPx - 10000 / 844) < 1e-9);
  const phone = framingCamera({ ...framing, width: 4500 }, 390, 844, stage);
  assert.ok(Math.abs(phone.perPx - 4500 / 306) < 1e-9);
  const faceY = screenY(phone, 844, 5000);
  assert.ok(faceY > 844 * FRAMING_FACE_ANCHOR && faceY < 844 * 0.45, `face at ${faceY}`);
  assert.ok(Math.abs(screenX(phone, 390, 100 - 2250) - 84) < 1e-6, "body left edge at the stage edge");

  // Very wide props: the zoom-out is capped.
  const wide = framingCamera({ ...framing, width: 30000 }, 390, 844, stage);
  assert.ok(Math.abs(wide.perPx - (10000 / 844) * FRAMING_MAX_WIDTH_ZOOM_OUT) < 1e-9);
});
