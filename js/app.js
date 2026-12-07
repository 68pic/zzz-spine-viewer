// The catalog (data/catalog.json) is the list of IPs, characters, icons, and spine sets.
// Zenless Zone Zero keeps the original asset paths. Trilingual names for that IP still
// come from zenless_zone_zero_characters.csv so the on-screen names stay the same.

const state = {
    catalog: null,
    ipId: null,
    characterId: null,
    setId: null,
    // Browse mode for IPs with `events` (Genshin): 'character' or 'event'.
    mode: 'character',
    eventId: null,
    modelId: null,
    // Animation chosen in the picker (null = the catalog animation).
    animation: null,
    // Skin chosen in the picker (null = automatic, see chooseSkin).
    skin: null
};

let spineCanvas = null;
let currentApp = null;
let loadToken = 0;
let namesLoadToken = 0;
const characterDataMap = new Map();

function getIp(ipId) {
    if (!state.catalog) return null;
    return state.catalog.ips.find((ip) => ip.id === ipId) || null;
}

function getCharacter(ip, characterId) {
    if (!ip) return null;
    return ip.characters.find((character) => character.id === characterId) || null;
}

function variantsOf(character) {
    if (!character) return [];
    if (Array.isArray(character.variants) && character.variants.length) return character.variants;
    if (Array.isArray(character.sets)) return character.sets;
    return [];
}

function addedRank(character) {
    return typeof character.added === 'number' && Number.isFinite(character.added)
        ? character.added
        : Number.NEGATIVE_INFINITY;
}

function releaseRank(character) {
    const value = character && (character.release_date || character.releaseDate);
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
}

// Newest release_date first. Undated characters follow, newer `added` first, then catalog order.
function charactersInListOrder(ip) {
    if (!ip || !Array.isArray(ip.characters)) return [];
    return ip.characters
        .map((character, index) => ({ character, index }))
        .sort((a, b) => {
            const byDate = releaseRank(b.character).localeCompare(releaseRank(a.character));
            if (byDate) return byDate;
            const byAdded = addedRank(b.character) - addedRank(a.character);
            if (byAdded) return byAdded;
            return a.index - b.index;
        })
        .map((item) => item.character);
}

// IPs that list `events` can be browsed by event as well as by character.
function ipModes(ip) {
    if (!ip || !Array.isArray(ip.events) || !ip.events.length) return ['character'];
    const modes = Array.isArray(ip.modes) && ip.modes.length ? ip.modes : ['character', 'event'];
    return modes.filter((mode) => (mode !== 'character' || (ip.characters && ip.characters.length))
        && (mode !== 'scene' || ip.events.some((event) => event.scene && event.scene.layouts)));
}

// Events newest first (date, then catalog order).
function eventsInListOrder(ip) {
    if (!ip || !Array.isArray(ip.events)) return [];
    return ip.events
        .map((event, index) => ({ event, index }))
        .sort((a, b) => String(b.event.date || '').localeCompare(String(a.event.date || '')) || a.index - b.index)
        .map((item) => item.event);
}

function getEvent(ip, eventId) {
    if (!ip || !Array.isArray(ip.events)) return null;
    return ip.events.find((event) => event.id === eventId) || null;
}

function eventTitle(event) {
    const title = event && event.title;
    if (!title) return event ? event.id : '';
    return typeof title === 'string' ? title : (title.ja || title.en || event.id);
}

function getVariant(character, variantId) {
    const variants = variantsOf(character);
    if (!variants.length) return null;
    return variants.find((variant) => variant.id === variantId) || variants[0];
}

function showLoading(message) {
    const loadingDiv = document.getElementById('loading');
    if (!loadingDiv) return;
    loadingDiv.textContent = message || 'Loading...';
    loadingDiv.style.display = 'flex';
}

function hideLoading() {
    const loadingDiv = document.getElementById('loading');
    if (loadingDiv && loadingDiv.textContent === 'Loading...') {
        loadingDiv.style.display = 'none';
    }
}

function applyIpTheme(ip) {
    document.documentElement.style.setProperty('--accent', (ip && ip.accent) || '#ffd700');
    const titleName = (ip && (ip.shortName || ip.name)) || 'Spine';
    document.title = `${titleName} Spine Viewer`;
}

function renderIpSelect() {
    const select = document.getElementById('ip-select');
    if (!select) return;
    select.replaceChildren();
    for (const ip of state.catalog.ips) {
        const option = document.createElement('option');
        option.value = ip.id;
        option.textContent = ip.name || ip.id;
        select.appendChild(option);
    }
}

function renderIcons(ip) {
    const container = document.getElementById('character-icons');
    if (!container) return;
    container.replaceChildren();
    for (const character of charactersInListOrder(ip)) {
        let node;
        if (character.icon) {
            node = document.createElement('img');
            node.src = character.icon;
            node.alt = character.alt || character.name || character.id;
        } else {
            node = document.createElement('button');
            node.type = 'button';
            const label = character.name || character.id;
            node.textContent = label.slice(0, 2);
            node.title = label;
        }
        node.className = 'character-icon';
        node.dataset.character = character.id;
        if (character.id === state.characterId) node.classList.add('active');
        container.appendChild(node);
    }
}

function markActiveIcon(characterId) {
    document.querySelectorAll('#character-icons .character-icon').forEach((icon) => {
        icon.classList.toggle('active', icon.dataset.character === characterId);
    });
}

function closeVariantMenu() {
    const button = document.getElementById('variant-button');
    const menu = document.getElementById('variant-menu');
    if (menu) menu.hidden = true;
    if (button) button.setAttribute('aria-expanded', 'false');
}

function renderVariantMenu(character) {
    const wrap = document.getElementById('variant-switcher');
    const button = document.getElementById('variant-button');
    const menu = document.getElementById('variant-menu');
    if (!wrap || !button || !menu) return;
    const variants = variantsOf(character);
    const multiple = variants.length > 1;
    wrap.hidden = !multiple;
    button.disabled = !multiple;
    document.body.classList.toggle('has-variants', multiple);
    menu.replaceChildren();
    closeVariantMenu();
    const current = variants.find((variant) => variant.id === state.setId) || variants[0];
    button.textContent = current ? (current.label || current.id) : '';
    for (const variant of variants) {
        const item = document.createElement('li');
        item.setAttribute('role', 'none');
        const option = document.createElement('button');
        option.type = 'button';
        option.setAttribute('role', 'option');
        option.dataset.variant = variant.id;
        option.textContent = variant.label || variant.id;
        option.className = 'variant-option';
        if (current && variant.id === current.id) {
            option.classList.add('active');
            option.setAttribute('aria-selected', 'true');
        } else {
            option.setAttribute('aria-selected', 'false');
        }
        item.appendChild(option);
        menu.appendChild(item);
    }
}

function writeUrl() {
    const params = new URLSearchParams(location.search);
    params.set('ip', state.ipId);
    if (state.animation) params.set('anim', state.animation);
    else params.delete('anim');
    if (state.skin) params.set('skin', state.skin);
    else params.delete('skin');
    if (state.mode === 'event') {
        params.set('mode', 'event');
        params.set('event', state.eventId);
        params.set('model', state.modelId);
        params.delete('character');
        params.delete('variant');
        params.delete('set');
        const eventQuery = params.toString();
        history.replaceState(null, '', `${location.pathname}${eventQuery ? `?${eventQuery}` : ''}`);
        return;
    }
    if (state.mode === 'scene') {
        params.set('mode', 'scene');
        params.set('event', state.eventId);
        for (const key of ['model', 'character', 'variant', 'set', 'anim', 'skin']) params.delete(key);
        history.replaceState(null, '', `${location.pathname}?${params.toString()}`);
        return;
    }
    params.delete('mode');
    params.delete('event');
    params.delete('model');
    params.set('character', state.characterId);
    const ip = getIp(state.ipId);
    const character = getCharacter(ip, state.characterId);
    const variants = variantsOf(character);
    if (variants.length > 1 && state.setId && state.setId !== variants[0].id) {
        params.set('variant', state.setId);
    } else {
        params.delete('variant');
    }
    params.delete('set');
    const query = params.toString();
    history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}`);
}

function hasExplicitNames(character) {
    const names = character && character.names;
    return Boolean(names && (names.ja || names.en || names.cn));
}

function updateNameDisplay(characterId) {
    const container = document.getElementById('character-name-container');
    if (!container || !characterId) return;

    const ip = getIp(state.ipId);
    const charInfo = getCharacter(ip, characterId);
    if (!charInfo) {
        console.error(`Character not found: ${characterId}`);
        return;
    }

    const jaEl = container.querySelector('.name-line.ja');
    const enEl = container.querySelector('.name-line.en');
    const cnEl = container.querySelector('.name-line.cn');
    const data = characterDataMap.get(characterId);

    if (hasExplicitNames(charInfo)) {
        if (jaEl) jaEl.textContent = charInfo.names.ja || '';
        if (enEl) enEl.textContent = charInfo.names.en || '';
        if (cnEl) cnEl.textContent = charInfo.names.cn || '';
        return;
    }

    if (data) {
        if (jaEl) jaEl.textContent = data.ja;
        if (enEl) enEl.textContent = data.en;
        if (cnEl) cnEl.textContent = data.cn;
        return;
    }

    let displayJa = charInfo.name || characterId;
    let displayEn = '';
    if (displayJa.includes('(')) {
        const parts = displayJa.split('(');
        displayJa = parts[0].trim();
        displayEn = parts[1].replace(')', '').trim();
    }
    if (jaEl) jaEl.textContent = displayJa;
    if (enEl) enEl.textContent = displayEn;
    if (cnEl) cnEl.textContent = '';
}

// CSV names for IPs that still ship a namesFile. ZZZ keeps the original matcher.
async function loadNamesForIp(ip) {
    const token = ++namesLoadToken;
    characterDataMap.clear();
    if (!ip || !ip.namesFile) return;

    try {
        const response = await fetch(ip.namesFile);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        if (token !== namesLoadToken) return;

        const lines = text.split('\n');
        for (let i = 1; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line || line.startsWith('#')) continue;

            const parts = [];
            let current = '';
            let inQuote = false;
            for (let char of line) {
                if (char === '"') {
                    inQuote = !inQuote;
                } else if (char === ',' && !inQuote) {
                    parts.push(current.trim());
                    current = '';
                } else {
                    current += char;
                }
            }
            parts.push(current.trim());

            if (parts.length >= 3) {
                const normalize = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
                const jaName = parts[0];
                const enName = parts[1];
                const cnName = parts[2];
                const rarity = parts[3];

                for (const character of ip.characters) {
                    const key = character.id;
                    const keyNorm = normalize(key);
                    const enNameNorm = normalize(enName);
                    if (
                        (key === 'yoshunkou' && jaName.includes('葉瞬光')) ||
                        (key === 'youzhen' && jaName.includes('浅羽悠真')) ||
                        (key === 'lucia' && enName.includes('Lucia')) ||
                        (key === 'yidhari' && enName.includes('Yidhari')) ||
                        (key === 'aofeisi' && enName.includes('Orphie')) ||
                        (key === 'youye' && jaName.includes('柚葉')) ||
                        (key === 'jufufu' && jaName.includes('橘福福')) ||
                        (key === 'yixuan' && (jaName.includes('イーシェン') || enName.includes('Yixuan'))) ||
                        (key === 'spanbi' && jaName.includes('アンビー')) ||
                        (key === 'xingjianya' && jaName.includes('雅')) ||
                        (key === 'chinatsu' && jaName.includes('千夏')) ||
                        (key === 'zhao' && jaName === '照') ||
                        (key === 'banyue' && enName.includes('Banyue')) ||
                        (key === 'dialyn' && enName.includes('Dialyn')) ||
                        (keyNorm === enNameNorm) ||
                        (enNameNorm.includes(keyNorm))
                    ) {
                        characterDataMap.set(key, { ja: jaName, en: enName, cn: cnName, rarity: rarity });
                    }
                }
            }
        }

        if (token === namesLoadToken) updateNameDisplay(state.characterId);
    } catch (e) {
        console.error('Failed to load character data:', e);
    }
}

// Spine 4.1 JSON stores a bone's inheritance mode as "transform"
// (e.g. "noRotationOrReflection"). Spine 4.2 renamed the key to "inherit" and its
// reader ignores "transform", so those bones fall back to "normal" and rotate with
// their parents: limbs, hair and cloth bend the wrong way while animating.
// Several ZZZ web exports are 4.1 JSON ("4.1.24", "4.1-from-4.2-from-4.3.x").
// The official site's 4.2 reader prefers "transform" when present; do the same.
// (Variants played with the 4.0 runtime, see SPINE_RUNTIMES, are parsed unchanged.)
function normalizeSkeletonJson(json) {
    const data = typeof json === 'string' ? JSON.parse(json) : json;
    for (const bone of (data && data.bones) || []) {
        if (bone.transform) {
            bone.inherit = bone.transform;
            delete bone.transform;
        }
    }
    return data;
}

// Spine runtimes. index.html loads spine-webgl 4.2 (global `spine`), pinned to one release:
// a floating 4.2.* picked up 4.2.120, whose world-transform math differs by ~1e-6 from the
// 4.2 runtimes on the official pages. Variants from Genshin event pages that shipped
// spine-threejs 4.0 (`reader: "4.0"`, including 4.1 / 4.2 data those pages played) use the
// same open-source 4.0 runtime, so they pose exactly as on the official page. It is loaded
// once, on demand, into its own namespace (the global `spine` stays 4.2).
const SPINE_RUNTIMES = {
    '4.0': { version: '4.0.31', url: 'https://unpkg.com/@esotericsoftware/spine-webgl@4.0.31/dist/iife/spine-webgl.js' }
};
const runtimeCache = new Map();

function loadSpineRuntime(key) {
    const entry = key && SPINE_RUNTIMES[key];
    if (!entry) return Promise.resolve(spine);
    if (!runtimeCache.has(key)) {
        runtimeCache.set(key, fetch(entry.url)
            .then((response) => {
                if (!response.ok) throw new Error(`spine-webgl ${entry.version}: HTTP ${response.status}`);
                return response.text();
            })
            .then((source) => {
                // The IIFE declares `var spine`; inside this function it stays local.
                const runtime = new Function(`${source}\n;return spine;`)();
                runtime.__version = entry.version;
                return runtime;
            })
            .catch((error) => {
                runtimeCache.delete(key);
                throw error;
            }));
    }
    return runtimeCache.get(key);
}

// Per-variant framing written by scripts/compute-framing.py (keep the constants in sync):
// { x, y, height, width, source } in skeleton units. (x, y) is the face centre, `height`
// the world height the stage should show, `width` the world width that must stay visible.
const FRAMING_FACE_ANCHOR = 0.28; // face centre, fraction of the framed height from its top
const FRAMING_SPARE_ABOVE = 0.35; // share of unused stage height put above the framed box
const FRAMING_MAX_WIDTH_ZOOM_OUT = 1.3; // narrow stages zoom out at most this much for `width`

function validFraming(framing) {
    if (!framing || typeof framing !== 'object') return null;
    const { x, y, height, width } = framing;
    if (![x, y, height, width].every((value) => typeof value === 'number' && Number.isFinite(value))) return null;
    if (!(height > 0) || !(width > 0)) return null;
    return { x, y, height, width };
}

// The part of the viewport the character is framed in (CSS pixels): everything right of
// the icon column, so the column never covers the character on narrow screens.
function framingStage(cssW, cssH) {
    let left = 0;
    const selector = document.querySelector('.character-selector');
    if (selector) {
        const rect = selector.getBoundingClientRect();
        if (rect.width > 0 && rect.right < cssW * 0.5) left = Math.max(0, rect.right + 4);
    }
    return { left, top: 0, width: Math.max(1, cssW - left), height: Math.max(1, cssH) };
}

// Camera for a framing on a cssW x cssH viewport whose usable stage is `stage` (CSS px):
// world point at the viewport centre (x, y) and world units per CSS pixel (perPx).
function framingCamera(framing, cssW, cssH, stage) {
    // The face-derived height fills the stage height, unless the stage is too narrow for
    // the body width (portrait phones). Past FRAMING_MAX_WIDTH_ZOOM_OUT only far-out props
    // (wings, scythes) are cropped.
    const byHeight = framing.height / stage.height;
    const perPx = Math.max(byHeight, Math.min(framing.width / stage.width, byHeight * FRAMING_MAX_WIDTH_ZOOM_OUT));
    // The framed box (framing.height tall) puts the face at FRAMING_FACE_ANCHOR. When the
    // width limits the zoom the box is shorter than the stage; it moves down a little so
    // the spare space is shared above and below.
    const boxH = framing.height / perPx;
    const faceY = stage.top + (stage.height - boxH) * FRAMING_SPARE_ABOVE + boxH * FRAMING_FACE_ANCHOR;
    const centerX = stage.left + stage.width / 2;
    return {
        x: framing.x - (centerX - cssW / 2) * perPx,
        y: framing.y + (faceY - cssH / 2) * perPx,
        perPx
    };
}

// Event models that are not characters store `framing.source: "bounds"`: (x, y) is the
// centre and width/height the size of the skeleton's bounds over its animation. The whole
// box is shown, centred in the free stage, with FRAMING_BOUNDS_MARGIN around it.
const FRAMING_BOUNDS_MARGIN = 1.12;

// Free area for a whole-skeleton fit: below the top controls, above the bottom bar.
function boundsStage(cssW, cssH) {
    const stage = framingStage(cssW, cssH);
    let top = 0;
    let bottom = cssH;
    for (const selector of ['.ip-switcher', '#event-browser', '#variant-switcher']) {
        const el = document.querySelector(selector);
        if (!el || el.hidden) continue;
        const rect = el.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom < cssH * 0.35) top = Math.max(top, rect.bottom + 8);
    }
    const bar = document.querySelector('.bottom-bar .controls-ui');
    if (bar) {
        const rect = bar.getBoundingClientRect();
        if (rect.height > 0 && rect.top > cssH * 0.65) bottom = Math.min(bottom, rect.top - 8);
    }
    return { left: stage.left, top, width: stage.width, height: Math.max(1, bottom - top) };
}

function boundsCamera(framing, cssW, cssH, stage) {
    const perPx = Math.max(framing.width / stage.width, framing.height / stage.height) * FRAMING_BOUNDS_MARGIN;
    const centerX = stage.left + stage.width / 2;
    const centerY = stage.top + stage.height / 2;
    return {
        x: framing.x - (centerX - cssW / 2) * perPx,
        y: framing.y + (centerY - cssH / 2) * perPx,
        perPx
    };
}

class CharacterApp {
    constructor(character, set, runtime) {
        // spine-webgl namespace this variant plays with (global 4.2 unless SPINE_RUNTIMES says otherwise).
        this.rt = runtime || spine;
        this.runtimeVersion = this.rt.__version || '4.2';
        this.characterKey = character.id;
        this.character = {
            name: character.name,
            jsonUrl: set.skeleton,
            atlasUrl: set.atlas,
            animation: set.animation,
            format: set.format || (String(set.skeleton).toLowerCase().endsWith('.skel') ? 'skel' : 'json'),
            reader: set.reader || null
        };
        this.framing = validFraming(set.framing);
        this.framingMode = set.framing && set.framing.source === 'bounds' ? 'bounds' : 'face';
        this.preferredAnimation = state.animation;
        this.preferredSkin = state.skin;
        this.skeleton = null;
        this.animationState = null;
        this.cameraController = null;
        this.debugRenderer = null;
        this.debugShader = null;
        this.shapes = null;
        this.showBones = false;
    }

    loadAssets(canvas) {
        if (this.character.format === 'skel') {
            canvas.assetManager.loadBinary(this.character.jsonUrl);
        } else {
            canvas.assetManager.loadText(this.character.jsonUrl);
        }
        canvas.assetManager.loadTextureAtlas(this.character.atlasUrl);
    }

    initialize(canvas) {
        try {
            this.initializeSkeleton(canvas);
        } catch (error) {
            console.error(error);
            showLoading('Failed to load character');
            throw error;
        }
    }

    initializeSkeleton(canvas) {
        let assetManager = canvas.assetManager;
        var atlas = assetManager.require(this.character.atlasUrl);
        var atlasLoader = new this.rt.AtlasAttachmentLoader(atlas);
        var skeletonData;
        if (this.character.format === 'skel') {
            var bytes = assetManager.require(this.character.jsonUrl);
            var skeletonBinary = new this.rt.SkeletonBinary(atlasLoader);
            skeletonData = skeletonBinary.readSkeletonData(bytes);
        } else {
            var skeletonJson = new this.rt.SkeletonJson(atlasLoader);
            var raw = assetManager.require(this.character.jsonUrl);
            // The 4.0 runtime reads the JSON exactly as the official 4.0 page did; 4.2 needs
            // the 4.1 bone-inheritance key mapped (normalizeSkeletonJson).
            skeletonData = skeletonJson.readSkeletonData(this.rt === spine
                ? normalizeSkeletonJson(raw)
                : (typeof raw === 'string' ? JSON.parse(raw) : raw));
        }
        this.skeleton = new this.rt.Skeleton(skeletonData);

        this.skeleton.x = 0;
        this.skeleton.y = 0;
        this.applyInitialSkin();

        var animationStateData = new this.rt.AnimationStateData(skeletonData);
        this.animationState = new this.rt.AnimationState(animationStateData);
        var available = (skeletonData.animations || []).map((animation) => animation.name);
        var animName = this.preferredAnimation && available.includes(this.preferredAnimation)
            ? this.preferredAnimation
            : this.character.animation;
        if (available.length && !available.includes(animName)) {
            console.warn(`Animation "${animName}" missing for ${this.characterKey}; using a fallback`);
            animName = available.find((name) => /^idle$/i.test(name))
                || available.find((name) => /idle|loop/i.test(name))
                || available[0];
        }
        if (animName) this.animationState.setAnimation(0, animName, true);
        this.animationName = animName || null;
        this.animationNames = available;

        this.skeleton.setToSetupPose();
        this.skeleton.updateWorldTransform((this.rt.Physics ? this.rt.Physics.update : undefined));

        this.cameraController = new this.rt.CameraController(canvas.htmlCanvas, canvas.renderer.camera);
        // The camera is framed in render() once the canvas has its real size, and again
        // whenever the viewport size changes (resize, orientation change, DPR change).
        // The fallback uses the setup-pose bounds measured here, as before.
        this.framedViewport = null;
        const offset = new this.rt.Vector2();
        const size = new this.rt.Vector2();
        this.skeleton.getBounds(offset, size);
        this.autoBounds = { offset, size };

        const gl = canvas.context.gl;
        this.debugRenderer = new this.rt.SkeletonDebugRenderer(gl);
        this.debugRenderer.drawBones = true;
        this.debugRenderer.drawRegionAttachments = false;
        this.debugRenderer.drawMeshHull = false;
        this.debugRenderer.drawMeshTriangles = false;
        this.debugRenderer.drawPaths = false;

        this.debugShader = this.rt.Shader.newColored(gl);
        this.shapes = new this.rt.ShapeRenderer(gl);

        const checkbox = document.getElementById('toggle-bones');
        if (checkbox) {
            this.showBones = checkbox.checked;
        }

        renderAnimationPicker(this);
        hideLoading();
    }

    // Skins (IPs with `animationPicker`, i.e. Genshin): many event models keep their art in
    // named skins and draw little or nothing with the default skin alone. Without a choice in
    // the URL the named skin with the most attachments is used when it has more than the
    // default skin. Attachments a named skin lacks fall back to the default skin (spine-core).
    applyInitialSkin() {
        const ip = getIp(state.ipId);
        this.skinNames = [];
        this.skinName = null;
        if (!ip || !ip.animationPicker) return;
        const counts = skinAttachmentCounts(this.skeleton.data);
        this.skinNames = counts.filter((item) => item.count > 0).map((item) => item.name);
        const wanted = this.preferredSkin && this.skinNames.includes(this.preferredSkin) ? this.preferredSkin : chooseSkin(counts);
        if (wanted && wanted !== 'default') {
            this.skeleton.setSkinByName(wanted);
            this.skeleton.setSlotsToSetupPose();
        }
        this.skinName = wanted || (this.skinNames.includes('default') ? 'default' : null);
        this.autoSkin = chooseSkin(counts);
    }

    setSkin(name) {
        if (!this.skeleton || !this.skinNames.includes(name)) return;
        this.skeleton.setSkin(name === 'default' ? null : this.skeleton.data.findSkin(name));
        this.skeleton.setSlotsToSetupPose();
        this.skinName = name;
    }

    setAnimation(name) {
        if (!this.animationState || !this.animationNames.includes(name)) return;
        this.animationState.setAnimation(0, name, true);
        this.animationName = name;
    }

    // Camera framing. With a catalog `framing` (world units, see validFraming) the face
    // sits at FRAMING_FACE_ANCHOR of the stage height and the scale comes from the face
    // size, so every character appears at the same size on any viewport. Without it the
    // original setup-pose bounds rule is used.
    frameCamera(canvas) {
        const camera = canvas.renderer.camera;
        const framing = this.framing;
        if (!framing) {
            this.frameByBounds(canvas);
            return;
        }
        const htmlCanvas = canvas.htmlCanvas;
        const cssW = htmlCanvas.clientWidth || window.innerWidth;
        const cssH = htmlCanvas.clientHeight || window.innerHeight;
        const dpr = camera.viewportWidth / cssW || 1;
        const view = this.framingMode === 'bounds'
            ? boundsCamera(framing, cssW, cssH, boundsStage(cssW, cssH))
            : framingCamera(framing, cssW, cssH, framingStage(cssW, cssH));
        camera.position.x = view.x;
        camera.position.y = view.y;
        camera.zoom = view.perPx / dpr;
    }

    // Original rule: setup-pose bounds, zoom = 0.425 * bounds height / window height
    // (in canvas pixels), bounds centred horizontally, 3/5 of the bounds height centred.
    frameByBounds(canvas) {
        const camera = canvas.renderer.camera;
        const { offset, size } = this.autoBounds;

        // zoom = character_height / browser_height
        // 係数で調整可能（小さくするほどキャラクターが大きく表示される）
        const zoomFactor = 0.425;
        const calculatedZoom = (size.y / window.innerHeight) * zoomFactor;

        const boundingCenterX = offset.x + size.x / 2;
        // Y位置：キャラクターの3/5の位置（下から3/5、上から2/5）
        const targetY = offset.y + size.y * (3 / 5);

        camera.position.x = boundingCenterX;
        camera.position.y = targetY;
        camera.zoom = calculatedZoom;
    }

    update(canvas, delta) {
        this.animationState.update(delta);
        this.animationState.apply(this.skeleton);
        this.skeleton.updateWorldTransform((this.rt.Physics ? this.rt.Physics.update : undefined));
    }

    render(canvas) {
        let renderer = canvas.renderer;
        renderer.resize(this.rt.ResizeMode.Expand);
        const camera = renderer.camera;
        // Re-frame when the canvas or the stage changes (resize, rotation, DPR, and the icon
        // column settling after its CSS transition). Pan/zoom by the user is kept until then.
        let stageKey = 0;
        if (this.framing) {
            const stage = this.framingMode === 'bounds'
                ? boundsStage(window.innerWidth, window.innerHeight)
                : framingStage(window.innerWidth, window.innerHeight);
            stageKey = `${Math.round(stage.left)},${Math.round(stage.top)},${Math.round(stage.height)}`;
        }
        const viewportKey = `${camera.viewportWidth}x${camera.viewportHeight}@${window.innerWidth}x${window.innerHeight}+${stageKey}`;
        if (this.framedViewport !== viewportKey) {
            this.framedViewport = viewportKey;
            this.frameCamera(canvas);
            camera.update();
        }
        canvas.clear(0, 0, 0, 0);
        renderer.begin();
        renderer.drawSkeleton(this.skeleton, false);
        renderer.end();

        if (this.showBones && this.debugRenderer && this.debugShader && this.shapes) {
            this.debugShader.bind();
            const mvp = renderer.camera.projectionView;
            this.debugShader.setUniform4x4f(this.rt.Shader.MVP_MATRIX, mvp.values);
            this.shapes.begin(this.debugShader);
            this.debugRenderer.draw(this.shapes, this.skeleton);
            this.shapes.end();
            this.debugShader.unbind();
        }
    }

    dispose() {
        if (this.cameraController) {
            this.cameraController.dispose();
        }
    }
}

function replaceCanvasElement() {
    const canvasElement = document.getElementById('spine-canvas');
    if (!canvasElement) return;
    const newCanvas = document.createElement('canvas');
    newCanvas.id = 'spine-canvas';
    canvasElement.parentNode.replaceChild(newCanvas, canvasElement);
}

function loadCharacter(character, set, token) {
    loadSpineRuntime(set.reader).then((runtime) => {
        if (token !== loadToken) return;
        currentApp = new CharacterApp(character, set, runtime);
        spineCanvas = new runtime.SpineCanvas(document.getElementById('spine-canvas'), {
            app: currentApp
        });
    }).catch((error) => {
        console.error(error);
        showLoading('Spine runtime failed to load');
    });
}

function switchTo(character, set, { updateUrl = false, force = false, keepAnimation = false } = {}) {
    if (!character || !set) return;
    if (!force && state.mode === 'character' && state.characterId === character.id && state.setId === set.id) return;

    showLoading();
    if (!keepAnimation) {
        state.animation = null;
        state.skin = null;
    }
    state.mode = 'character';
    document.body.classList.remove('mode-event', 'mode-scene');
    state.characterId = character.id;
    state.setId = set.id;
    markActiveIcon(character.id);
    renderVariantMenu(character);
    updateNameDisplay(character.id);
    if (updateUrl) writeUrl();

    startLoad(character, set);
}

function startLoad(character, set) {
    renderAnimationPicker(null);
    const delay = spineCanvas ? 100 : 0;
    if (spineCanvas) replaceCanvasElement();

    const token = ++loadToken;
    setTimeout(() => {
        if (token !== loadToken) return;
        loadCharacter(character, set, token);
    }, delay);
}

// ---- Animation and skin pickers (IPs with `animationPicker`) ----

function skinAttachmentCounts(skeletonData) {
    return (skeletonData.skins || []).map((skin) => {
        let count = 0;
        for (const slot of skin.attachments || []) if (slot) count += Object.keys(slot).length;
        return { name: skin.name, count };
    });
}

// The default skin, unless a named skin has more attachments (the richest one wins).
function chooseSkin(counts) {
    const base = counts.find((item) => item.name === 'default');
    let best = null;
    for (const item of counts) {
        if (item.name === 'default' || item.count <= 0) continue;
        if (!best || item.count > best.count) best = item;
    }
    if (best && best.count > (base ? base.count : 0)) return best.name;
    return base && base.count > 0 ? 'default' : (best ? best.name : null);
}

function renderSkinPicker(app) {
    const wrap = document.getElementById('skin-picker');
    const select = document.getElementById('skin-select');
    if (!wrap || !select) return;
    const names = app && app.skinNames ? app.skinNames : [];
    const show = names.length > 1;
    wrap.hidden = !show;
    select.replaceChildren();
    if (!show) return;
    for (const name of names) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        select.appendChild(option);
    }
    select.value = app.skinName || names[0];
}

function renderAnimationPicker(app) {
    const wrap = document.getElementById('animation-picker');
    const select = document.getElementById('animation-select');
    if (!wrap || !select) return;
    const ip = getIp(state.ipId);
    const names = app ? app.animationNames : [];
    const show = Boolean(ip && ip.animationPicker && names.length > 1);
    wrap.hidden = !show;
    select.replaceChildren();
    if (!show) {
        renderSkinPicker(app);
        return;
    }
    for (const name of names) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        select.appendChild(option);
    }
    select.value = app.animationName || names[0];
    renderSkinPicker(app);
}

// ---- Event mode ----

function modelDisplayName(ip, model) {
    const character = model.character ? getCharacter(ip, model.character) : null;
    if (character) {
        const name = (character.names && (character.names.ja || character.names.en)) || character.name || character.id;
        return `${name} — ${model.label || model.set || model.id}`;
    }
    return model.label || model.set || model.id;
}

function renderModeSwitch(ip) {
    const wrap = document.getElementById('mode-switch');
    if (!wrap) return;
    const modes = ipModes(ip);
    wrap.hidden = modes.length < 2;
    document.body.classList.toggle('has-modes', modes.length > 1);
    wrap.querySelectorAll('[data-mode]').forEach((button) => {
        button.hidden = !modes.includes(button.dataset.mode);
        const active = button.dataset.mode === state.mode;
        button.classList.toggle('active', active);
        button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
}

function renderEventBrowser(ip) {
    const browser = document.getElementById('event-browser');
    if (!browser) return;
    const show = state.mode === 'event' || state.mode === 'scene';
    browser.hidden = !show;
    if (!show) return;
    const eventSelect = document.getElementById('event-select');
    const modelSelect = document.getElementById('model-select');
    const counter = document.getElementById('model-counter');
    eventSelect.replaceChildren();
    const sceneMode = state.mode === 'scene';
    for (const event of sceneMode ? sceneEvents(ip) : eventsInListOrder(ip)) {
        const option = document.createElement('option');
        option.value = event.id;
        const count = sceneMode ? event.scene.layouts.desktop ? event.scene.layouts.desktop.items.length : event.scene.layouts.mobile.items.length : event.models.length;
        option.textContent = `${event.date || ''} ${eventTitle(event)} (${count})`.trim();
        eventSelect.appendChild(option);
    }
    eventSelect.value = state.eventId;
    if (sceneMode) return;
    const event = getEvent(ip, state.eventId);
    modelSelect.replaceChildren();
    const models = (event && event.models) || [];
    models.forEach((model, index) => {
        const option = document.createElement('option');
        option.value = model.id;
        option.textContent = `${index + 1}. ${modelDisplayName(ip, model)}`;
        modelSelect.appendChild(option);
    });
    modelSelect.value = state.modelId;
    const index = models.findIndex((model) => model.id === state.modelId);
    if (counter) counter.textContent = models.length ? `${index + 1} / ${models.length}` : '';
}

function showModelNames(ip, event, model) {
    const container = document.getElementById('character-name-container');
    if (!container) return;
    const character = model.character ? getCharacter(ip, model.character) : null;
    const jaEl = container.querySelector('.name-line.ja');
    const enEl = container.querySelector('.name-line.en');
    const cnEl = container.querySelector('.name-line.cn');
    if (character) {
        const names = character.names || {};
        if (jaEl) jaEl.textContent = names.ja || character.name || character.id;
        if (enEl) enEl.textContent = names.en || '';
        if (cnEl) cnEl.textContent = `${model.set || model.id} · ${eventTitle(event)}`;
    } else {
        if (jaEl) jaEl.textContent = model.label || model.set || model.id;
        if (enEl) enEl.textContent = eventTitle(event);
        if (cnEl) cnEl.textContent = event.date || '';
    }
}

function showEventModel(eventId, modelId, { updateUrl = false, force = false, keepAnimation = false } = {}) {
    const ip = getIp(state.ipId);
    const events = eventsInListOrder(ip);
    const event = getEvent(ip, eventId) || events[0];
    if (!event || !event.models || !event.models.length) {
        showLoading('No event models');
        return;
    }
    const model = event.models.find((item) => item.id === modelId) || event.models[0];
    if (!force && state.mode === 'event' && state.eventId === event.id && state.modelId === model.id) return;
    showLoading();
    if (!keepAnimation) {
        state.animation = null;
        state.skin = null;
    }
    state.mode = 'event';
    state.eventId = event.id;
    state.modelId = model.id;
    document.body.classList.add('mode-event');
    document.body.classList.remove('mode-scene');
    document.body.classList.remove('has-variants');
    const variantWrap = document.getElementById('variant-switcher');
    if (variantWrap) variantWrap.hidden = true;
    renderModeSwitch(ip);
    renderEventBrowser(ip);
    showModelNames(ip, event, model);
    if (updateUrl) writeUrl();
    const pseudo = { id: `event:${event.id}`, name: model.label || model.id };
    startLoad(pseudo, model);
}

function stepModel(delta) {
    if (state.mode !== 'event') return;
    const ip = getIp(state.ipId);
    const event = getEvent(ip, state.eventId);
    if (!event || !event.models.length) return;
    const index = event.models.findIndex((model) => model.id === state.modelId);
    const next = event.models[(index + delta + event.models.length) % event.models.length];
    showEventModel(event.id, next.id, { updateUrl: true });
}

function enterCharacterMode({ updateUrl = false } = {}) {
    const ip = getIp(state.ipId);
    document.body.classList.remove('mode-event', 'mode-scene');
    state.mode = 'character';
    renderModeSwitch(ip);
    renderEventBrowser(ip);
    const ordered = charactersInListOrder(ip);
    const character = getCharacter(ip, state.characterId) || ordered[0];
    if (!character) return;
    switchTo(character, getVariant(character, state.setId), { updateUrl, force: true });
}

function selectIp(ipId, { characterId = null, setId = null, mode = null, eventId = null, modelId = null, updateUrl = false, keepAnimation = false } = {}) {
    const ip = getIp(ipId) || (state.catalog.ips.length ? state.catalog.ips[0] : null);
    if (!ip) {
        showLoading('No IPs in catalog');
        return;
    }
    state.ipId = ip.id;
    const select = document.getElementById('ip-select');
    if (select) select.value = ip.id;
    applyIpTheme(ip);
    renderIcons(ip);
    loadNamesForIp(ip);

    const modes = ipModes(ip);
    state.mode = modes.includes(mode) ? mode : modes[0];
    if (characterId && modes.includes('character') && mode !== 'event') state.mode = 'character';
    renderModeSwitch(ip);
    if (state.mode === 'event') {
        showEventModel(eventId, modelId, { updateUrl, force: true, keepAnimation });
        return;
    }
    if (state.mode === 'scene') {
        showScene(eventId, { updateUrl, force: true });
        return;
    }
    renderEventBrowser(ip);

    const ordered = charactersInListOrder(ip);
    const character = (characterId && getCharacter(ip, characterId)) || ordered[0];
    if (!character) {
        state.characterId = null;
        state.setId = null;
        renderVariantMenu(null);
        showLoading('No characters');
        return;
    }
    const set = getVariant(character, setId);
    if (!set) {
        showLoading('No spine set');
        return;
    }
    switchTo(character, set, { updateUrl, force: true, keepAnimation });
}

// ---- Scene mode (Genshin): every Spine of an event's first screen, laid out like the page ----
// event.scene (scripts/genshin-scene-extract.py) stores, per layout (desktop / mobile), the
// page's design viewport and for each Spine the affine map from skeleton world coordinates to
// CSS pixels of that viewport, read from the page's own three.js scene (camera + composite
// passes). The design viewport is letterboxed into the stage; portrait screens use the mobile
// layout when the page has one.
function sceneLayoutFor(scene, cssW, cssH) {
    const layouts = (scene && scene.layouts) || {};
    if (cssH > cssW && layouts.mobile) return layouts.mobile;
    return layouts.desktop || layouts.mobile || null;
}

function sceneEvents(ip) {
    return eventsInListOrder(ip).filter((event) => event.scene && event.scene.layouts);
}

class SceneApp {
    constructor(event, runtime) {
        this.rt = runtime || spine;
        this.runtimeVersion = this.rt.__version || '4.2';
        this.event = event;
        this.scene = event.scene;
        this.models = new Map(event.models.map((model) => [model.id, model]));
        this.items = [];
        this.paused = false;
        this.showBones = false;
        // `character` mirrors CharacterApp for tools that wait on jsonUrl.
        this.character = { jsonUrl: null, animation: null };
    }

    layoutItems() {
        const all = [];
        for (const [name, layout] of Object.entries(this.scene.layouts)) for (const item of layout.items) all.push({ name, item });
        return all;
    }

    loadAssets(canvas) {
        const seen = new Set();
        for (const { item } of this.layoutItems()) {
            const model = this.models.get(item.model);
            if (!model || seen.has(model.id)) continue;
            seen.add(model.id);
            canvas.assetManager.loadText(model.skeleton);
            canvas.assetManager.loadTextureAtlas(model.atlas);
        }
    }

    initialize(canvas) {
        const assetManager = canvas.assetManager;
        const dataCache = new Map();
        const skeletonData = (model) => {
            if (!dataCache.has(model.id)) {
                const loader = new this.rt.AtlasAttachmentLoader(assetManager.require(model.atlas));
                const raw = assetManager.require(model.skeleton);
                const json = new this.rt.SkeletonJson(loader);
                dataCache.set(model.id, json.readSkeletonData(this.rt === spine
                    ? normalizeSkeletonJson(raw)
                    : (typeof raw === 'string' ? JSON.parse(raw) : raw)));
            }
            return dataCache.get(model.id);
        };
        this.byLayout = {};
        for (const [name, layout] of Object.entries(this.scene.layouts)) {
            this.byLayout[name] = layout.items.slice().sort((a, b) => a.z - b.z).map((item) => {
                const model = this.models.get(item.model);
                const data = skeletonData(model);
                const skeleton = new this.rt.Skeleton(data);
                const sk = item.skeleton || {};
                skeleton.x = sk.x || 0;
                skeleton.y = sk.y || 0;
                skeleton.scaleX = sk.scaleX === undefined ? 1 : sk.scaleX;
                skeleton.scaleY = sk.scaleY === undefined ? 1 : sk.scaleY;
                if (item.skin && item.skin !== 'default' && data.findSkin(item.skin)) {
                    skeleton.setSkinByName(item.skin);
                    skeleton.setSlotsToSetupPose();
                }
                skeleton.color.a = (item.alpha === undefined ? 1 : item.alpha) * (item.opacity === undefined ? 1 : item.opacity);
                const animationState = new this.rt.AnimationState(new this.rt.AnimationStateData(data));
                animationState.timeScale = item.timeScale === undefined ? 1 : item.timeScale;
                for (const track of item.tracks || []) {
                    if (!data.findAnimation(track.animation)) continue;
                    const entry = animationState.setAnimation(track.track || 0, track.animation, !!track.loop);
                    entry.trackTime = track.time || 0;
                    if (track.timeScale !== undefined) entry.timeScale = track.timeScale;
                }
                skeleton.setToSetupPose();
                if (item.skin && item.skin !== 'default' && data.findSkin(item.skin)) skeleton.setSkinByName(item.skin);
                animationState.apply(skeleton);
                skeleton.updateWorldTransform(this.rt.Physics ? this.rt.Physics.pose : undefined);
                return { item, model, skeleton, animationState, hidden: false };
            });
        }
        this.matrix = new this.rt.Matrix4();
        hideLoading();
    }

    // Seek every item to its captured track times plus `seconds` (tools / comparison).
    seek(seconds) {
        for (const list of Object.values(this.byLayout || {})) {
            for (const entry of list) {
                entry.skeleton.setToSetupPose();
                (entry.item.tracks || []).forEach((track) => {
                    const current = entry.animationState.tracks[track.track || 0];
                    if (current) current.trackTime = (track.time || 0) + seconds * (entry.animationState.timeScale || 0) * (track.timeScale === undefined ? 1 : track.timeScale);
                });
                entry.animationState.apply(entry.skeleton);
                entry.skeleton.updateWorldTransform(this.rt.Physics ? this.rt.Physics.pose : undefined);
            }
        }
    }

    update(canvas, delta) {
        if (this.paused) return;
        for (const list of Object.values(this.byLayout || {})) {
            for (const entry of list) {
                entry.animationState.update(delta);
                entry.animationState.apply(entry.skeleton);
                entry.skeleton.updateWorldTransform(this.rt.Physics ? this.rt.Physics.update : undefined);
            }
        }
    }

    render(canvas) {
        const renderer = canvas.renderer;
        renderer.resize(this.rt.ResizeMode.Expand);
        const gl = canvas.context.gl;
        const cssW = canvas.htmlCanvas.clientWidth || window.innerWidth;
        const cssH = canvas.htmlCanvas.clientHeight || window.innerHeight;
        const bufW = gl.drawingBufferWidth;
        const bufH = gl.drawingBufferHeight;
        const layout = sceneLayoutFor(this.scene, cssW, cssH);
        canvas.clear(0, 0, 0, 0);
        if (!layout) return;
        this.layoutName = layout === this.scene.layouts.mobile ? 'mobile' : 'desktop';
        // letterbox the design viewport into the canvas
        const s = Math.min(cssW / layout.width, cssH / layout.height);
        const ox = (cssW - layout.width * s) / 2;
        const oy = (cssH - layout.height * s) / 2;
        this.view = { scale: s, x: ox, y: oy };
        const m = this.matrix.values;
        renderer.end();
        this.drawBackdrop(canvas, layout, s, ox, oy, cssW, cssH);
        gl.enable(gl.SCISSOR_TEST);
        for (const entry of this.byLayout[this.layoutName] || []) {
            if (entry.hidden) continue;
            const [a, b, c, d, e, f] = entry.item.affine;
            // css = (a x + c y + e, b x + d y + f); canvas css = o + s * css; clip = 2 * css / size - 1 (y flipped)
            const kx = 2 * s / cssW, ky = -2 * s / cssH;
            m.fill(0);
            m[0] = a * kx; m[4] = c * kx; m[12] = (ox + e * s) * 2 / cssW - 1;
            m[1] = b * ky; m[5] = d * ky; m[13] = 1 - (oy + f * s) * 2 / cssH;
            m[10] = 1; m[15] = 1;
            // clip to the page's composite area and to the letterboxed design viewport
            let clip = [0, 0, layout.width, layout.height];
            if (entry.item.clip) clip = [Math.max(clip[0], entry.item.clip[0]), Math.max(clip[1], entry.item.clip[1]), Math.min(clip[2], entry.item.clip[2]), Math.min(clip[3], entry.item.clip[3])];
            const px = (v) => v * bufW / cssW;
            const x0 = px(ox + clip[0] * s), x1 = px(ox + clip[2] * s);
            const y0 = (oy + clip[1] * s) * bufH / cssH, y1 = (oy + clip[3] * s) * bufH / cssH;
            if (x1 <= x0 || y1 <= y0) continue;
            gl.scissor(Math.floor(x0), Math.floor(bufH - y1), Math.ceil(x1 - x0), Math.ceil(y1 - y0));
            renderer.camera.projectionView.set(m);
            renderer.enableRenderer(renderer.batcher);
            renderer.drawSkeleton(entry.skeleton, false);
            renderer.end();
        }
        gl.disable(gl.SCISSOR_TEST);
    }

    // Check tools only (scripts/genshin-scene-check.py): an image drawn first, filling the
    // design viewport, e.g. the official page's frame with its Spines hidden.
    setBackdrop(url) {
        return new Promise((resolve, reject) => {
            const image = new Image();
            image.onload = () => { this.backdropImage = image; this.backdropTexture = null; resolve(); };
            image.onerror = reject;
            image.src = url;
        });
    }

    drawBackdrop(canvas, layout, s, ox, oy, cssW, cssH) {
        if (!this.backdropImage) return;
        const renderer = canvas.renderer;
        if (!this.backdropTexture) this.backdropTexture = new this.rt.GLTexture(canvas.context, this.backdropImage);
        const m = this.matrix.values;
        m.fill(0);
        // world (x, y up) -> design css (x, H - y)
        m[0] = 2 * s / cssW; m[12] = ox * 2 / cssW - 1;
        m[5] = 2 * s / cssH; m[13] = 1 - (oy + layout.height * s) * 2 / cssH;
        m[10] = 1; m[15] = 1;
        renderer.camera.projectionView.set(m);
        renderer.enableRenderer(renderer.batcher);
        renderer.drawTexture(this.backdropTexture, 0, 0, layout.width, layout.height);
        renderer.end();
    }

    dispose() {}
}

function loadScene(event, token) {
    const reader = event.models.find((model) => model.reader) ? event.models.find((model) => model.reader).reader : null;
    loadSpineRuntime(reader).then((runtime) => {
        if (token !== loadToken) return;
        currentApp = new SceneApp(event, runtime);
        spineCanvas = new runtime.SpineCanvas(document.getElementById('spine-canvas'), { app: currentApp });
    }).catch((error) => {
        console.error(error);
        showLoading('Spine runtime failed to load');
    });
}

function showScene(eventId, { updateUrl = false, force = false } = {}) {
    const ip = getIp(state.ipId);
    const events = sceneEvents(ip);
    const event = events.find((item) => item.id === eventId) || events[0];
    state.mode = 'scene';
    document.body.classList.add('mode-event', 'mode-scene');
    document.body.classList.remove('has-variants');
    const variantWrap = document.getElementById('variant-switcher');
    if (variantWrap) variantWrap.hidden = true;
    renderModeSwitch(ip);
    if (!event) {
        renderEventBrowser(ip);
        showLoading('No scenes');
        return;
    }
    if (!force && state.eventId === event.id && currentApp instanceof SceneApp) return;
    state.eventId = event.id;
    state.animation = null;
    state.skin = null;
    renderEventBrowser(ip);
    const container = document.getElementById('character-name-container');
    if (container) {
        container.querySelector('.name-line.ja').textContent = eventTitle(event);
        container.querySelector('.name-line.en').textContent = (event.title && event.title.en) || '';
        container.querySelector('.name-line.cn').textContent = event.date || '';
    }
    if (updateUrl) writeUrl();
    showLoading();
    renderAnimationPicker(null);
    const delay = spineCanvas ? 100 : 0;
    if (spineCanvas) replaceCanvasElement();
    const token = ++loadToken;
    setTimeout(() => {
        if (token !== loadToken) return;
        loadScene(event, token);
    }, delay);
}

function bindStaticControls() {
    const icons = document.getElementById('character-icons');
    if (icons) {
        icons.addEventListener('click', (event) => {
            const icon = event.target.closest('[data-character]');
            if (!icon) return;
            const ip = getIp(state.ipId);
            const character = getCharacter(ip, icon.dataset.character);
            const variants = variantsOf(character);
            if (!variants.length) return;
            switchTo(character, variants[0], { updateUrl: true, force: false });
        });
    }

    const variantButton = document.getElementById('variant-button');
    const variantMenu = document.getElementById('variant-menu');
    if (variantButton && variantMenu) {
        variantButton.addEventListener('click', () => {
            const open = variantMenu.hidden;
            variantMenu.hidden = !open;
            variantButton.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        variantMenu.addEventListener('click', (event) => {
            const option = event.target.closest('[data-variant]');
            if (!option) return;
            const ip = getIp(state.ipId);
            const character = getCharacter(ip, state.characterId);
            const variant = getVariant(character, option.dataset.variant);
            closeVariantMenu();
            if (!character || !variant) return;
            switchTo(character, variant, { updateUrl: true });
        });
        document.addEventListener('click', (event) => {
            if (!event.target.closest('#variant-switcher')) closeVariantMenu();
        });
    }

    const ipSelect = document.getElementById('ip-select');
    if (ipSelect) {
        ipSelect.addEventListener('change', () => {
            selectIp(ipSelect.value, { updateUrl: true });
        });
    }

    const modeSwitch = document.getElementById('mode-switch');
    if (modeSwitch) {
        modeSwitch.addEventListener('click', (event) => {
            const button = event.target.closest('[data-mode]');
            if (!button || button.dataset.mode === state.mode) return;
            if (button.dataset.mode === 'event') showEventModel(state.eventId, state.modelId, { updateUrl: true, force: true });
            else if (button.dataset.mode === 'scene') showScene(state.eventId, { updateUrl: true, force: true });
            else enterCharacterMode({ updateUrl: true });
        });
    }
    const eventSelect = document.getElementById('event-select');
    if (eventSelect) {
        eventSelect.addEventListener('change', () => {
            if (state.mode === 'scene') showScene(eventSelect.value, { updateUrl: true });
            else showEventModel(eventSelect.value, null, { updateUrl: true });
        });
    }
    const modelSelect = document.getElementById('model-select');
    if (modelSelect) {
        modelSelect.addEventListener('change', () => showEventModel(state.eventId, modelSelect.value, { updateUrl: true }));
    }
    const prev = document.getElementById('model-prev');
    const next = document.getElementById('model-next');
    if (prev) prev.addEventListener('click', () => stepModel(-1));
    if (next) next.addEventListener('click', () => stepModel(1));
    document.addEventListener('keydown', (event) => {
        if (state.mode !== 'event' || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.target && event.target.closest && event.target.closest('select, input, textarea')) return;
        if (event.key === 'ArrowLeft') {
            event.preventDefault();
            stepModel(-1);
        } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            stepModel(1);
        }
    });
    const animationSelect = document.getElementById('animation-select');
    if (animationSelect) {
        animationSelect.addEventListener('change', () => {
            if (!currentApp) return;
            const name = animationSelect.value;
            currentApp.setAnimation(name);
            state.animation = name === currentApp.character.animation ? null : name;
            writeUrl();
        });
    }

    const skinSelect = document.getElementById('skin-select');
    if (skinSelect) {
        skinSelect.addEventListener('change', () => {
            if (!currentApp) return;
            const name = skinSelect.value;
            currentApp.setSkin(name);
            state.skin = name === currentApp.autoSkin ? null : name;
            writeUrl();
        });
    }

    const bonesToggle = document.getElementById('toggle-bones');
    if (bonesToggle) {
        bonesToggle.addEventListener('change', function () {
            if (currentApp) currentApp.showBones = this.checked;
        });
    }
}

document.addEventListener('DOMContentLoaded', async function () {
    bindStaticControls();
    if (typeof spine === 'undefined') {
        showLoading('Spine runtime failed to load');
        return;
    }
    showLoading();
    try {
        const response = await fetch('data/catalog.json');
        if (!response.ok) throw new Error(`catalog HTTP ${response.status}`);
        state.catalog = await response.json();
        if (!state.catalog.ips || !state.catalog.ips.length) throw new Error('catalog has no IPs');
    } catch (error) {
        console.error(error);
        showLoading('Failed to load catalog');
        return;
    }

    renderIpSelect();
    const params = new URLSearchParams(location.search);
    state.animation = params.get('anim') || null;
    state.skin = params.get('skin') || null;
    selectIp(params.get('ip') || state.catalog.defaultIp, {
        characterId: params.get('character'),
        setId: params.get('variant') || params.get('set'),
        mode: params.get('mode'),
        eventId: params.get('event'),
        modelId: params.get('model'),
        keepAnimation: true,
        updateUrl: false
    });
});
