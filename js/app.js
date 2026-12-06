// The catalog (data/catalog.json) is the list of IPs, characters, icons, and spine sets.
// Zenless Zone Zero keeps the original asset paths. Trilingual names for that IP still
// come from zenless_zone_zero_characters.csv so the on-screen names stay the same.

const state = {
    catalog: null,
    ipId: null,
    characterId: null,
    setId: null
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

class CharacterApp {
    constructor(character, set) {
        this.characterKey = character.id;
        this.character = {
            name: character.name,
            jsonUrl: set.skeleton,
            atlasUrl: set.atlas,
            animation: set.animation,
            format: set.format || (String(set.skeleton).toLowerCase().endsWith('.skel') ? 'skel' : 'json')
        };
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
        var atlasLoader = new spine.AtlasAttachmentLoader(atlas);
        var skeletonData;
        if (this.character.format === 'skel') {
            var bytes = assetManager.require(this.character.jsonUrl);
            var skeletonBinary = new spine.SkeletonBinary(atlasLoader);
            skeletonData = skeletonBinary.readSkeletonData(bytes);
        } else {
            var skeletonJson = new spine.SkeletonJson(atlasLoader);
            skeletonData = skeletonJson.readSkeletonData(normalizeSkeletonJson(assetManager.require(this.character.jsonUrl)));
        }
        this.skeleton = new spine.Skeleton(skeletonData);

        this.skeleton.x = 0;
        this.skeleton.y = 0;

        var animationStateData = new spine.AnimationStateData(skeletonData);
        this.animationState = new spine.AnimationState(animationStateData);
        var animName = this.character.animation;
        var available = (skeletonData.animations || []).map((animation) => animation.name);
        if (available.length && !available.includes(animName)) {
            console.warn(`Animation "${animName}" missing for ${this.characterKey}; using a fallback`);
            animName = available.find((name) => /^idle$/i.test(name))
                || available.find((name) => /idle|loop/i.test(name))
                || available[0];
        }
        if (animName) this.animationState.setAnimation(0, animName, true);

        this.skeleton.setToSetupPose();
        this.skeleton.updateWorldTransform(spine.Physics.update);

        this.cameraController = new spine.CameraController(canvas.htmlCanvas, canvas.renderer.camera);
        this.experimentWithZoom(canvas);

        const gl = canvas.context.gl;
        this.debugRenderer = new spine.SkeletonDebugRenderer(gl);
        this.debugRenderer.drawBones = true;
        this.debugRenderer.drawRegionAttachments = false;
        this.debugRenderer.drawMeshHull = false;
        this.debugRenderer.drawMeshTriangles = false;
        this.debugRenderer.drawPaths = false;

        this.debugShader = spine.Shader.newColored(gl);
        this.shapes = new spine.ShapeRenderer(gl);

        const checkbox = document.getElementById('toggle-bones');
        if (checkbox) {
            this.showBones = checkbox.checked;
        }

        hideLoading();
    }

    experimentWithZoom(canvas) {
        const camera = canvas.renderer.camera;

        const browserHeight = window.innerHeight;
        const browserWidth = window.innerWidth;
        const canvasHeight = canvas.htmlCanvas.height;

        const offset = new spine.Vector2();
        const size = new spine.Vector2();
        this.skeleton.getBounds(offset, size);

        // zoom = character_height / browser_height
        // 係数で調整可能（小さくするほどキャラクターが大きく表示される）
        const zoomFactor = 0.425;
        const calculatedZoom = (size.y / browserHeight) * zoomFactor;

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
        this.skeleton.updateWorldTransform(spine.Physics.update);
    }

    render(canvas) {
        let renderer = canvas.renderer;
        renderer.resize(spine.ResizeMode.Expand);
        canvas.clear(0, 0, 0, 0);
        renderer.begin();
        renderer.drawSkeleton(this.skeleton, false);
        renderer.end();

        if (this.showBones && this.debugRenderer && this.debugShader && this.shapes) {
            this.debugShader.bind();
            const mvp = renderer.camera.projectionView;
            this.debugShader.setUniform4x4f(spine.Shader.MVP_MATRIX, mvp.values);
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

function loadCharacter(character, set) {
    currentApp = new CharacterApp(character, set);
    spineCanvas = new spine.SpineCanvas(document.getElementById('spine-canvas'), {
        app: currentApp
    });
}

function switchTo(character, set, { updateUrl = false, force = false } = {}) {
    if (!character || !set) return;
    if (!force && state.characterId === character.id && state.setId === set.id) return;

    showLoading();
    state.characterId = character.id;
    state.setId = set.id;
    markActiveIcon(character.id);
    renderVariantMenu(character);
    updateNameDisplay(character.id);
    if (updateUrl) writeUrl();

    const delay = spineCanvas ? 100 : 0;
    if (spineCanvas) replaceCanvasElement();

    const token = ++loadToken;
    setTimeout(() => {
        if (token !== loadToken) return;
        loadCharacter(character, set);
    }, delay);
}

function selectIp(ipId, { characterId = null, setId = null, updateUrl = false } = {}) {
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
    switchTo(character, set, { updateUrl, force: true });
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
    selectIp(params.get('ip') || state.catalog.defaultIp, {
        characterId: params.get('character'),
        setId: params.get('variant') || params.get('set'),
        updateUrl: false
    });
});
