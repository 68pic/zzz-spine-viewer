// In-page helpers for scripts/genshin-scene-extract.py and genshin-scene-check.py (official
// Genshin event pages). Installed as an init script, before the page's own code runs.
//
// Every event page uses the same in-house three.js engine (spine-threejs SkeletonMesh created
// in `createSpine`, which sets `playerType = 3` on the mesh). The hook records those meshes,
// the cameras and the WebGLRenderer, wraps renderer.render to log every pass of a frame
// (scene, camera, render target), and can freeze time. __sceneCapture() then resolves each
// visible Spine mesh to CSS pixels through the page's own camera and composite passes.
(() => {
  const cap = window.__sceneCap = { spines: [], renderers: [], cameras: [], renders: [], frame: 0 };
  const trap = (prop, cb) => {
    try {
      Object.defineProperty(Object.prototype, prop, {
        configurable: true,
        set(v) {
          Object.defineProperty(this, prop, { value: v, writable: true, configurable: true, enumerable: true });
          try { cb(this, v); } catch (e) {}
        },
      });
    } catch (e) {}
  };
  trap('playerType', (o, v) => { if (v === 3) cap.spines.push(o); });
  trap('projectionMatrixInverse', (o) => cap.cameras.push(o));
  const wrap = (r) => {
    if (r.__wrapped) return;
    if (typeof r.render !== 'function') return setTimeout(() => wrap(r), 0);
    const orig = r.render;
    r.__wrapped = true;
    r.render = function (scene, camera) {
      const target = typeof r.getRenderTarget === 'function' ? r.getRenderTarget() : null;
      cap.renders.push({ scene, camera, target, frame: cap.frame });
      if (cap.renders.length > 64) cap.renders.splice(0, cap.renders.length - 64);
      return orig.apply(this, arguments);
    };
  };
  trap('toneMappingExposure', (o) => { if (!cap.renderers.includes(o)) { cap.renderers.push(o); setTimeout(() => wrap(o), 0); } });
  const tick = () => { cap.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  // Time freeze: performance.now / Date.now / rAF timestamps stop, so every frame has delta 0.
  const pnow = performance.now.bind(performance), dnow = Date.now;
  let frozenAt = null, dateAt = null;
  performance.now = () => (frozenAt === null ? pnow() : frozenAt);
  Date.now = () => (dateAt === null ? dnow() : dateAt);
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => raf((t) => cb(frozenAt === null ? t : frozenAt));
  window.__freezeTime = () => { frozenAt = pnow(); dateAt = dnow(); };
})();

// ---- Tiny GLSL evaluator (straight-line fragment code of the engine's node-graph shaders) ----
// Evaluates the coordinate passed to texture2D(<uniform>, ...) on a grid of uv values with the
// material's current uniform values. Used only to prove that a distortion offset is exactly 0
// (e.g. a finished ripple transition); anything it cannot evaluate is reported as unsupported.
const GLSL = (() => {
  const tokenize = (src) => {
    const re = /\s*(?:(\d+\.\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?|\d+(?:[eE][-+]?\d+)?)|([A-Za-z_]\w*)|(.))/gy;
    const out = []; let m;
    while (re.lastIndex < src.length && (m = re.exec(src))) {
      if (m[1] !== undefined) out.push({ t: 'num', v: parseFloat(m[1]) });
      else if (m[2] !== undefined) out.push({ t: 'id', v: m[2] });
      else if (m[3] !== undefined && m[3].trim()) out.push({ t: 'op', v: m[3] });
    }
    return out;
  };
  const arr = (v) => (Array.isArray(v) ? v : [v]);
  const zip = (a, b, f) => {
    if (!Array.isArray(a) && !Array.isArray(b)) return f(a, b);
    const n = Math.max(arr(a).length, arr(b).length);
    const A = Array.isArray(a) ? a : Array(n).fill(a), B = Array.isArray(b) ? b : Array(n).fill(b);
    if (A.length !== B.length) throw new Error('dim');
    return A.map((x, i) => f(x, B[i]));
  };
  const map = (a, f) => (Array.isArray(a) ? a.map(f) : f(a));
  const sstep = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
  const fns = {
    vec2: (...a) => ctor(a, 2), vec3: (...a) => ctor(a, 3), vec4: (...a) => ctor(a, 4), float: (a) => a,
    mix: (a, b, t) => {
      if (!Array.isArray(a) && !Array.isArray(b) && !Array.isArray(t)) return a * (1 - t) + b * t;
      const n = Math.max(arr(a).length, arr(b).length, arr(t).length);
      const at = (v, i) => (Array.isArray(v) ? v[i] : v);
      return Array.from({ length: n }, (_, i) => at(a, i) * (1 - at(t, i)) + at(b, i) * at(t, i));
    },
    smoothstep: (e0, e1, x) => (Array.isArray(x) ? x.map((v, i) => sstep(arr(e0)[i] ?? e0, arr(e1)[i] ?? e1, v)) : sstep(e0, e1, x)),
    clamp: (x, lo, hi) => zip(zip(x, lo, Math.max), hi, Math.min), min: (a, b) => zip(a, b, Math.min), max: (a, b) => zip(a, b, Math.max),
    abs: (a) => map(a, Math.abs), sqrt: (a) => map(a, Math.sqrt), sin: (a) => map(a, Math.sin), cos: (a) => map(a, Math.cos),
    fract: (a) => map(a, (x) => x - Math.floor(x)), floor: (a) => map(a, Math.floor), pow: (a, b) => zip(a, b, Math.pow),
    step: (e, x) => zip(e, x, (ee, xx) => (xx < ee ? 0 : 1)), exp: (a) => map(a, Math.exp),
    length: (a) => Math.hypot(...arr(a)), dot: (a, b) => arr(a).reduce((s, x, i) => s + x * arr(b)[i], 0),
    normalize: (a) => { const l = Math.hypot(...arr(a)); return arr(a).map((x) => x / l); },
    texture2D: () => { throw new Error('texture read in coordinate'); }, texture: () => { throw new Error('texture read in coordinate'); },
  };
  function ctor(a, n) { const flat = []; for (const x of a) flat.push(...arr(x)); if (flat.length === 1) return Array(n).fill(flat[0]); if (flat.length !== n) throw new Error('ctor'); return flat; }
  const swz = (v, s) => { const idx = { x: 0, y: 1, z: 2, w: 3, r: 0, g: 1, b: 2, a: 3, s: 0, t: 1 }; const out = [...s].map((c) => { if (!(c in idx)) throw new Error('swizzle'); return arr(v)[idx[c]]; }); return out.length === 1 ? out[0] : out; };
  const parse = (toks) => {
    let i = 0;
    const peek = () => toks[i], next = () => toks[i++];
    const expect = (v) => { const t = next(); if (!t || t.v !== v) throw new Error('expected ' + v); };
    const primary = () => {
      const t = next();
      if (!t) throw new Error('eof');
      let node;
      if (t.t === 'num') node = { k: 'num', v: t.v };
      else if (t.t === 'id') {
        if (peek() && peek().v === '(') { next(); const args = []; if (peek().v !== ')') { args.push(expr()); while (peek().v === ',') { next(); args.push(expr()); } } expect(')'); node = { k: 'call', f: t.v, args }; }
        else node = { k: 'var', v: t.v };
      } else if (t.v === '(') { node = expr(); expect(')'); }
      else if (t.v === '-') node = { k: 'neg', a: unary() };
      else throw new Error('unexpected ' + t.v);
      while (peek() && peek().v === '.') { next(); node = { k: 'swz', a: node, s: next().v }; }
      return node;
    };
    const unary = () => (peek() && peek().v === '-' ? (next(), { k: 'neg', a: unary() }) : primary());
    const term = () => { let a = unary(); while (peek() && (peek().v === '*' || peek().v === '/')) { const op = next().v; a = { k: op, a, b: unary() }; } return a; };
    const expr = () => { let a = term(); while (peek() && (peek().v === '+' || peek().v === '-')) { const op = next().v; a = { k: op, a, b: term() }; } return a; };
    const e = expr();
    if (i !== toks.length) throw new Error('trailing tokens');
    return e;
  };
  const ev = (n, env) => {
    switch (n.k) {
      case 'num': return n.v;
      case 'var': if (!(n.v in env)) throw new Error('unknown ' + n.v); return env[n.v];
      case 'neg': return map(ev(n.a, env), (x) => -x);
      case '+': return zip(ev(n.a, env), ev(n.b, env), (x, y) => x + y);
      case '-': return zip(ev(n.a, env), ev(n.b, env), (x, y) => x - y);
      case '*': return zip(ev(n.a, env), ev(n.b, env), (x, y) => x * y);
      case '/': return zip(ev(n.a, env), ev(n.b, env), (x, y) => x / y);
      case 'swz': return swz(ev(n.a, env), n.s);
      case 'call': { const f = fns[n.f]; if (!f) throw new Error('fn ' + n.f); return f(...n.args.map((a) => ev(a, env))); }
    }
    throw new Error('node');
  };
  const uniformValue = (u) => {
    const v = u && u.value;
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v && v.isVector2) return [v.x, v.y];
    if (v && v.isVector3) return [v.x, v.y, v.z];
    if (v && v.isVector4) return [v.x, v.y, v.z, v.w];
    if (v && v.isColor) return [v.r, v.g, v.b];
    return undefined; // textures, matrices: not usable in a coordinate
  };
  // max |coord - uv| over a grid, or throws
  const coordOffset = (code, material, sampler, uvName) => {
    const body = code.slice(code.indexOf('main'));
    const stmts = body.slice(body.indexOf('{') + 1, body.lastIndexOf('}')).split(';').map((x) => x.trim()).filter(Boolean);
    const plan = [];
    let coord = null;
    for (const st of stmts) {
      const m = /^(?:(?:highp|mediump|lowp)\s+)?(?:float|vec2|vec3|vec4|int)?\s*([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(st);
      if (!m) { if (/^(?:if|for|while|return|discard)\b/.test(st)) throw new Error('control flow'); continue; }
      const re = new RegExp('texture(?:2D)?\\(\\s*' + sampler + '\\s*,\\s*([A-Za-z_]\\w*)\\s*\\)');
      const t = re.exec(m[2]);
      if (t) { coord = t[1]; break; }
      plan.push([m[1], parse(tokenize(m[2]))]);
    }
    if (!coord) throw new Error('sample coordinate not a variable');
    const base = {};
    for (const [k, u] of Object.entries(material.uniforms || {})) { const v = uniformValue(u); if (v !== undefined) base[k] = v; }
    let worst = 0;
    for (let a = 0; a <= 32; a++) for (let b = 0; b <= 32; b++) {
      const uv = [a / 32, b / 32];
      const env = Object.assign({}, base, { [uvName]: uv });
      for (const [k, n] of plan) { try { env[k] = ev(n, env); } catch (e) { if (/texture read/.test(e.message)) env[k] = undefined; else throw e; } }
      const c = env[coord];
      if (!Array.isArray(c) || c.length !== 2 || c.some((x) => !Number.isFinite(x))) {
        // a degenerate sample (e.g. normalize(0) at the exact centre) is skipped only if isolated
        if (a === 16 && b === 16) continue;
        throw new Error('coordinate not finite');
      }
      worst = Math.max(worst, Math.abs(c[0] - uv[0]), Math.abs(c[1] - uv[1]));
    }
    return worst;
  };
  return { coordOffset };
})();

// In-page: resolve every Spine mesh the page draws this frame to CSS-pixel space.
window.__sceneCapture = function (opts) {
  opts = opts || {};
  const c = window.__sceneCap;
  const renderer = c.renderers[0];
  if (!renderer || !c.renders.length || !c.spines.length) return { error: 'no renderer / renders / spines' };
  const canvas = renderer.domElement;
  const rect = canvas.getBoundingClientRect();
  const lastFrame = Math.max(...c.renders.map((r) => r.frame));
  // Called after __freezeTime(): the engine no longer renders, and all passes of a frame run in
  // one requestAnimationFrame callback, so the last recorded frame is complete.
  const frame = lastFrame;
  const passes = c.renders.filter((r) => r.frame === frame);
  if (!passes.length) return { error: 'no complete frame' };
  const any = c.spines[0];
  const V3 = any.position.constructor;
  const root = (o) => { while (o.parent) o = o.parent; return o; };
  const visibleChain = (o) => { for (let x = o; x; x = x.parent) if (!x.visible) return false; return true; };
  const texOf = (t) => (t && (t.texture || (t.textures && t.textures[0]))) || null;

  // Meshes that sample a texture (map or any uniform value).
  const consumers = (tex, fromPass) => {
    const out = [];
    for (let i = 0; i < passes.length; i++) {
      if (i === fromPass) continue;
      const seen = new Set();
      passes[i].scene.traverse((o) => {
        if (!o.isMesh || seen.has(o)) return;
        seen.add(o);
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) {
          if (!m) continue;
          let hit = m.map === tex;
          if (!hit && m.uniforms) for (const u of Object.values(m.uniforms)) if (u && u.value === tex) hit = true;
          if (hit) out.push({ mesh: o, pass: i, material: m });
        }
      });
    }
    return out;
  };

  // local = A * uv + b fitted on the consumer geometry (plane / quad).
  const uvToLocal = (mesh) => {
    const g = mesh.geometry;
    const pos = g.attributes && g.attributes.position;
    const uv = g.attributes && g.attributes.uv;
    if (!pos || !uv) return null;
    const P = [], U = [];
    for (let i = 0; i < pos.count; i++) { P.push([pos.getX(i), pos.getY(i), pos.getZ(i)]); U.push([uv.getX(i), uv.getY(i)]); }
    // pick 3 non-collinear uv points
    let a = 0, b = -1, cc = -1;
    for (let i = 1; i < U.length && b < 0; i++) if (Math.hypot(U[i][0] - U[a][0], U[i][1] - U[a][1]) > 1e-6) b = i;
    for (let i = 1; i < U.length && cc < 0; i++) {
      if (i === b) continue;
      const cr = (U[b][0] - U[a][0]) * (U[i][1] - U[a][1]) - (U[b][1] - U[a][1]) * (U[i][0] - U[a][0]);
      if (Math.abs(cr) > 1e-6) cc = i;
    }
    if (b < 0 || cc < 0) return null;
    const du1 = [U[b][0] - U[a][0], U[b][1] - U[a][1]], du2 = [U[cc][0] - U[a][0], U[cc][1] - U[a][1]];
    const det = du1[0] * du2[1] - du1[1] * du2[0];
    const f = (uu, vv) => {
      const x = uu - U[a][0], y = vv - U[a][1];
      const s = (x * du2[1] - y * du2[0]) / det, t = (du1[0] * y - du1[1] * x) / det;
      return [0, 1, 2].map((k) => P[a][k] + s * (P[b][k] - P[a][k]) + t * (P[cc][k] - P[a][k]));
    };
    // verify linearity on all vertices
    let err = 0;
    for (let i = 0; i < P.length; i++) { const q = f(U[i][0], U[i][1]); err = Math.max(err, Math.hypot(q[0] - P[i][0], q[1] - P[i][1], q[2] - P[i][2])); }
    return { f, err, bounds: (() => { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const u of U) { x0 = Math.min(x0, u[0]); y0 = Math.min(y0, u[1]); x1 = Math.max(x1, u[0]); y1 = Math.max(y1, u[1]); } return [x0, y0, x1, y1]; })() };
  };

  const notes = new Set();
  // Minimal GLSL preprocessor: keeps the lines whose #if / #ifdef chain is true for the material defines.
  const preprocess = (src, defines, isPoints) => {
    const defs = Object.assign({}, defines || {});
    if (isPoints) defs.USE_POINTS = 1;
    const val = (name) => (name in defs ? (defs[name] === true ? 1 : Number(defs[name]) || (defs[name] === '' ? 1 : 0)) : 0);
    const evalCond = (expr) => {
      const e = expr.replace(/defined\s*\(\s*(\w+)\s*\)/g, (_, n) => (n in defs ? '1' : '0')).replace(/[A-Za-z_]\w*/g, (n) => String(val(n)));
      if (!/^[\d\s.+\-*/%()<>=!&|]*$/.test(e)) return null;
      try { return !!Function('return (' + e + ')')(); } catch (er) { return null; }
    };
    const out = []; const stack = []; let unknown = false;
    for (const line of src.split('\n')) {
      const t = line.trim();
      let m;
      const active = () => stack.every((f) => f.on);
      if ((m = /^#\s*ifdef\s+(\w+)/.exec(t))) { stack.push({ on: m[1] in defs, done: m[1] in defs }); continue; }
      if ((m = /^#\s*ifndef\s+(\w+)/.exec(t))) { stack.push({ on: !(m[1] in defs), done: !(m[1] in defs) }); continue; }
      if ((m = /^#\s*if\s+(.*)$/.exec(t))) { const c = evalCond(m[1]); if (c === null) unknown = true; stack.push({ on: !!c, done: !!c }); continue; }
      if ((m = /^#\s*elif\s+(.*)$/.exec(t))) { const f = stack[stack.length - 1]; const c = evalCond(m[1]); if (c === null) unknown = true; f.on = !f.done && !!c; f.done = f.done || !!c; continue; }
      if (/^#\s*else/.test(t)) { const f = stack[stack.length - 1]; f.on = !f.done; f.done = true; continue; }
      if (/^#\s*endif/.test(t)) { stack.pop(); continue; }
      if (active()) out.push(line);
    }
    return { code: out.join('\n'), unknown };
  };
  // How a consumer material samples texture uniform `name`: 'uv' (vUv), 'frag' (gl_FragCoord/resolution) or a reason.
  const sampleMode = (material, name, mesh) => {
    if (!material.fragmentShader) return material.map ? 'uv' : 'no shader';
    const pre = preprocess(material.fragmentShader, material.defines, !!mesh.isPoints);
    if (pre.unknown) return 'unevaluated #if';
    const code = pre.code.replace(/\/\/.*$/gm, '');
    // the uv varying: `varying vec2 X;` assigned from the geometry uv in the vertex shader
    const varyings = [...code.matchAll(/varying\s+(?:highp\s+|mediump\s+)?vec2\s+([A-Za-z_]\w*)\s*;/g)].map((m) => m[1]);
    const vs = material.vertexShader || '';
    const uvNames = varyings.filter((v) => new RegExp('\\b' + v + '\\s*=\\s*uv\\s*;').test(vs) || v === 'vUv');
    const resolveExpr = (expr, depth) => {
      expr = expr.replace(/\s+/g, '');
      if (uvNames.includes(expr)) return 'uv';
      if (/^gl_FragCoord\.xy\/resolution(\.xy)?$/.test(expr)) return 'frag';
      if (/^[A-Za-z_]\w*$/.test(expr) && depth < 4) {
        const asg = [...code.matchAll(new RegExp('(?:^|[;{}\\s])(?:vec2\\s+)?' + expr + '\\s*=\\s*([^;]+);', 'g'))];
        if (asg.length !== 1) return `${expr} assigned ${asg.length}x`;
        return resolveExpr(asg[0][1], depth + 1);
      }
      return 'expr ' + expr;
    };
    const evaluated = (why) => {
      // straight-line node-graph shader: prove the distortion offset is 0 with the current uniforms
      if (uvNames.length !== 1) return why;
      try {
        const off = GLSL.coordOffset(code, material, name, uvNames[0]);
        return off <= 1e-6 ? 'uv' : `${why} (offset up to ${off.toFixed(4)} with current uniforms)`;
      } catch (e) { return `${why} (${e.message})`; }
    };
    const re = new RegExp('texture(?:2D)?\\(\\s*' + name + '\\s*,\\s*([^,()]+(?:\\([^()]*\\))?[^,()]*)\\)', 'g');
    const modes = new Set();
    for (const m of code.matchAll(re)) { const r = resolveExpr(m[1], 0); modes.add(r === 'uv' || r === 'frag' ? r : evaluated(r)); }
    if (modes.size !== 1) return modes.size ? 'mixed: ' + [...modes].join(',') : 'not sampled';
    return [...modes][0];
  };
  const uniformNameOf = (material, tex) => {
    if (material.map === tex) return 'map';
    if (material.uniforms) for (const [k, u] of Object.entries(material.uniforms)) if (u && u.value === tex) return k;
    return null;
  };
  // Canvas CSS px -> client px, including CSS transforms on the canvas and its ancestors (some
  // pages rotate the landscape canvas 90deg on portrait phones): a probe box with the canvas's
  // computed box and transform, markers at its corners, read back with getBoundingClientRect.
  const canvasToClient = (() => {
    const cs = getComputedStyle(canvas);
    const probe = document.createElement('div');
    for (const k of ['position', 'left', 'top', 'right', 'bottom', 'width', 'height', 'marginLeft', 'marginTop', 'marginRight', 'marginBottom',
      'transform', 'transformOrigin', 'boxSizing', 'display', 'float', 'borderLeftWidth', 'borderTopWidth', 'paddingLeft', 'paddingTop']) probe.style[k] = cs[k];
    probe.style.visibility = 'hidden';
    probe.style.pointerEvents = 'none';
    if (probe.style.position === 'static') probe.style.position = 'relative';
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    const pts = [[0, 0], [cw, 0], [0, ch]].map(([x, y]) => {
      const m = document.createElement('div');
      m.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:0;height:0;`;
      probe.appendChild(m);
      return m;
    });
    canvas.parentNode.insertBefore(probe, canvas);
    const r = pts.map((m) => m.getBoundingClientRect());
    probe.remove();
    const o = [r[0].left, r[0].top], ux = [(r[1].left - o[0]) / cw, (r[1].top - o[1]) / cw], uy = [(r[2].left - o[0]) / ch, (r[2].top - o[1]) / ch];
    // sanity: the probe must land on the canvas rect
    const xs = [o[0], o[0] + ux[0] * cw, o[0] + uy[0] * ch, o[0] + ux[0] * cw + uy[0] * ch];
    const ys = [o[1], o[1] + ux[1] * cw, o[1] + uy[1] * ch, o[1] + ux[1] * cw + uy[1] * ch];
    const ok = Math.abs(Math.min(...xs) - rect.left) < 1 && Math.abs(Math.min(...ys) - rect.top) < 1
      && Math.abs(Math.max(...xs) - rect.right) < 1 && Math.abs(Math.max(...ys) - rect.bottom) < 1;
    return { cw, ch, f: (x, y) => ({ x: o[0] + ux[0] * x + uy[0] * y, y: o[1] + ux[1] * x + uy[1] * y }), ok, rotated: Math.abs(ux[1]) > 1e-6 || Math.abs(uy[0]) > 1e-6 };
  })();
  if (!canvasToClient.ok) return { error: 'canvas CSS transform could not be measured' };
  if (canvasToClient.rotated) notes.add('the page rotates its canvas with CSS on this viewport (included in the layout)');
  const toCssFromNdc = (x, y) => canvasToClient.f((x + 1) / 2 * canvasToClient.cw, (1 - y) / 2 * canvasToClient.ch);
  const projectIn = (passIdx, w) => { const cam = passes[passIdx].camera; cam.updateMatrixWorld(); return new V3(w[0], w[1], w[2]).project(cam); };
  // ndc in pass `passIdx` output -> css px via every composite path that reaches the screen
  const resolveNdc = (passIdx, nx, ny, visited) => {
    const pass = passes[passIdx];
    if (!pass.target) { const q = toCssFromNdc(nx, ny); return [{ x: q.x, y: q.y, chain: [] }]; }
    const tex = texOf(pass.target);
    const out = [];
    const errors = [];
    for (const con of consumers(tex, passIdx)) {
      if (!visibleChain(con.mesh) || visited.includes(con.pass)) continue;
      const name = uniformNameOf(con.material, tex);
      const mode = name === 'map' ? 'uv' : sampleMode(con.material, name, con.mesh);
      let next = null;
      if (mode === 'frag') {
        const res = con.material.uniforms && con.material.uniforms.resolution && con.material.uniforms.resolution.value;
        const cp = passes[con.pass];
        const size = cp.target ? [cp.target.width, cp.target.height] : [renderer.domElement.width, renderer.domElement.height];
        if (!res || Math.abs(res.x - size[0]) > 0.5 || Math.abs(res.y - size[1]) > 0.5) { errors.push(`resolution ${res ? res.x + 'x' + res.y : '?'} != output ${size.join('x')}`); continue; }
        next = [nx, ny];
      } else if (mode === 'uv') {
        if (con.material.map === tex && con.material.map.matrix) {
          const e = con.material.map.matrix.elements;
          if (Math.abs(e[0] - 1) > 1e-9 || Math.abs(e[4] - 1) > 1e-9 || Math.abs(e[6]) > 1e-9 || Math.abs(e[7]) > 1e-9 || Math.abs(e[1]) > 1e-9 || Math.abs(e[3]) > 1e-9) { errors.push('uv transform'); continue; }
        }
        const map = uvToLocal(con.mesh);
        if (!map || map.err > 1e-3) { errors.push('composite mesh not uv-linear'); continue; }
        con.mesh.updateMatrixWorld();
        const lp = map.f((nx + 1) / 2, (ny + 1) / 2);
        const w = new V3(lp[0], lp[1], lp[2]).applyMatrix4(con.mesh.matrixWorld);
        const p = projectIn(con.pass, [w.x, w.y, w.z]);
        next = [p.x, p.y];
      } else { errors.push(`sampled as ${mode}`); continue; }
      for (const r of resolveNdc(con.pass, next[0], next[1], visited.concat([passIdx]))) {
        if (r.error) { errors.push(r.error); continue; }
        r.chain = [{ mesh: con.mesh, pass: con.pass, mode }].concat(r.chain);
        out.push(r);
      }
    }
    if (!out.length) return [{ error: errors.length ? `no screen path (${[...new Set(errors)].join('; ')})` : 'render target not shown' }];
    return out;
  };
  const resolve = (passIdx, world) => {
    const p = projectIn(passIdx, world);
    const all = resolveNdc(passIdx, p.x, p.y, []);
    if (all[0].error) return all[0];
    const a = all[0];
    for (const r of all.slice(1)) if (Math.hypot(r.x - a.x, r.y - a.y) > 0.5) return { error: `ambiguous composite paths (${all.length})` };
    return a;
  };
  const passOf = (mesh) => {
    const r = root(mesh);
    let idx = -1;
    passes.forEach((p, i) => { if (p.scene === r) idx = i; });
    return idx;
  };

  // three's transparent sort inside one pass: renderOrder, then farther first, then id.
  const sortKey = (mesh, passIdx) => {
    const cam = passes[passIdx].camera;
    mesh.updateMatrixWorld();
    const pos = new V3().setFromMatrixPosition(mesh.matrixWorld).applyMatrix4(cam.matrixWorldInverse);
    const m = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const transparent = m && m.transparent ? 1 : 0;
    return [passIdx, transparent, mesh.renderOrder || 0, transparent ? pos.z : -pos.z, mesh.id];
  };

  const items = [];
  const skipped = [];
  c.spines.forEach((s, idx) => {
    const id = (s.userData || {}).spineId;
    const pi = passOf(s);
    const rec = { id, index: idx };
    if (!visibleChain(s)) { skipped.push({ ...rec, why: 'hidden' }); return; }
    if (pi < 0) { skipped.push({ ...rec, why: 'scene not rendered this frame' }); return; }
    const sk = s.skeleton;
    if (!sk) { skipped.push({ ...rec, why: 'no skeleton' }); return; }
    const alpha = sk.color ? sk.color.a : 1;
    // The meshes that draw are the SkeletonMesh's children; the engine's SPINE shader multiplies
    // alpha by its `opacity` uniform and has optional effects (BLEND_MODE, USE_GRADIENT, ALPHA_TEST).
    const fx = drawEffects(s);
    const opacity = fx.opacity;
    // bounds in skeleton space (the vertices SkeletonMesh writes are skeleton world coords)
    let bx = 0, by = 0, bw = 0, bh = 0;
    try {
      const o = { x: 0, y: 0, set(x, y) { this.x = x; this.y = y; return this; } }, z = { x: 0, y: 0, set(x, y) { this.x = x; this.y = y; return this; } };
      sk.getBounds(o, z, []);
      bx = o.x; by = o.y; bw = z.x; bh = z.y;
    } catch (e) {}
    s.updateMatrixWorld(true);
    const toCss = (x, y) => {
      const w = new V3(x, y, 0).applyMatrix4(s.matrixWorld);
      return resolve(pi, [w.x, w.y, w.z]);
    };
    // affine skeleton-world -> css from 3 points spread over the bounds (or unit square)
    const span = Math.max(bw, bh, 100);
    const x0 = isFinite(bx) && bw > 0 ? bx : -span / 2, y0 = isFinite(by) && bh > 0 ? by : -span / 2;
    const x1 = x0 + (bw > 0 ? bw : span), y1 = y0 + (bh > 0 ? bh : span);
    const A = toCss(x0, y0), B = toCss(x1, y0), C = toCss(x0, y1), D = toCss(x1, y1), M = toCss((x0 + x1) / 2, (y0 + y1) / 2);
    for (const r of [A, B, C, D, M]) if (r.error) { skipped.push({ ...rec, why: r.error }); return; }
    const ax = (B.x - A.x) / (x1 - x0), bxx = (C.x - A.x) / (y1 - y0);
    const ay = (B.y - A.y) / (x1 - x0), byy = (C.y - A.y) / (y1 - y0);
    // css = [a c e; b d f] * [x y 1]
    const aff = [ax, ay, bxx, byy, A.x - ax * x0 - bxx * y0, A.y - ay * x0 - byy * y0];
    const pred = (x, y) => [aff[0] * x + aff[2] * y + aff[4], aff[1] * x + aff[3] * y + aff[5]];
    const errD = Math.hypot(pred(x1, y1)[0] - D.x, pred(x1, y1)[1] - D.y);
    const errM = Math.hypot(pred((x0 + x1) / 2, (y0 + y1) / 2)[0] - M.x, pred((x0 + x1) / 2, (y0 + y1) / 2)[1] - M.y);
    // clip: screen box of each composite mesh in the chain (it only draws inside itself)
    let clip = null;
    for (const link of A.chain) {
      const g = link.mesh.geometry;
      if (!g.boundingBox) g.computeBoundingBox();
      const bb = g.boundingBox;
      const corners = [[bb.min.x, bb.min.y], [bb.max.x, bb.min.y], [bb.min.x, bb.max.y], [bb.max.x, bb.max.y]].map(([x, y]) => {
        const w = new V3(x, y, 0).applyMatrix4(link.mesh.matrixWorld); return resolve(link.pass, [w.x, w.y, w.z]);
      });
      if (corners.some((q) => q.error)) continue;
      const xs = corners.map((q) => q.x), ys = corners.map((q) => q.y);
      const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      clip = clip ? [Math.max(clip[0], box[0]), Math.max(clip[1], box[1]), Math.min(clip[2], box[2]), Math.min(clip[3], box[3])] : box;
    }
    // order key: screen-level ancestors first, then the spine itself
    const key = [];
    const chain = A.chain.slice().reverse();
    for (const link of chain) key.push(...sortKey(link.mesh, link.pass));
    key.push(...sortKey(s, pi));
    const tracks = (s.state && s.state.tracks || []).map((t, i) => t && t.animation ? { track: i, animation: t.animation.name, loop: !!t.loop, time: t.trackTime, timeScale: t.timeScale, duration: t.animation.duration, alpha: t.alpha } : null).filter(Boolean);
    items.push({
      ...rec, node: s.parent ? s.parent.name : null, uuid: s.uuid, name: s.name,
      affine: aff.map((v) => Math.round(v * 1e6) / 1e6), affineError: Math.max(errD, errM),
      clip: clip && clip.map((v) => Math.round(v * 100) / 100),
      skeleton: { x: sk.x, y: sk.y, scaleX: sk.scaleX, scaleY: sk.scaleY, hash: sk.data && sk.data.hash, bones: sk.bones.length },
      bounds: [bx, by, bw, bh],
      skin: sk.skin ? sk.skin.name : null, alpha, opacity,
      tracks, stateTimeScale: s.state ? (s.__ts !== undefined ? s.__ts : s.state.timeScale) : null,
      effects: fx.effects,
      orderKey: key,
      composite: A.chain.length,
    });
  });
  items.sort((p, q) => { for (let i = 0; i < Math.max(p.orderKey.length, q.orderKey.length); i++) { const a = p.orderKey[i] ?? -Infinity, b = q.orderKey[i] ?? -Infinity; if (a !== b) return a < b ? -1 : 1; } return 0; });
  items.forEach((it, i) => { it.z = i; });
  return {
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    canvas: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    passes: passes.map((p) => ({ camera: p.camera.type, target: !!p.target, scene: p.scene.uuid })),
    frame, items, skipped, notes: [...notes],
  };
};

// Freeze all spines (AnimationState.timeScale = 0); returns previous values.
window.__sceneFreeze = function () {
  for (const s of window.__sceneCap.spines) if (s.state && s.__ts === undefined) { s.__ts = s.state.timeScale; s.state.timeScale = 0; }
};
window.__sceneSetVisible = function (index, v) {
  const s = window.__sceneCap.spines[index];
  s.visible = v;
};
// Opacity and non-default shader effects of the meshes a SkeletonMesh draws with.
function drawEffects(s) {
  const mats = [];
  s.traverse((o) => { if (o !== s && o.isMesh && o.material) for (const m of [].concat(o.material)) mats.push(m); });
  if (!mats.length && s.material) mats.push(...[].concat(s.material));
  const ops = new Set();
  const effects = new Set();
  for (const m of mats) {
    if (m.uniforms && m.uniforms.opacity) ops.add(Math.round(m.uniforms.opacity.value * 1e4) / 1e4);
    else if (typeof m.opacity === 'number') ops.add(m.opacity);
    const d = m.defines || {};
    for (const k of ['BLEND_MODE', 'USE_GRADIENT', 'ALPHA_TEST']) if (d[k] !== undefined && Number(d[k]) !== 0) effects.add(`${k}=${d[k]}`);
    if (m.visible === false) effects.add('material hidden');
  }
  if (ops.size > 1) effects.add(`mixed opacity ${[...ops].join('/')}`);
  return { opacity: ops.size ? [...ops][0] : 1, effects: [...effects] };
}

// Re-render the last complete frame's passes (time is frozen, the engine renders nothing by itself).
window.__sceneReplay = function () {
  const c = window.__sceneCap;
  const r = c.renderers[0];
  const lastFrame = Math.max(...c.renders.map((x) => x.frame));
  const passes = c.renders.filter((x) => x.frame === lastFrame);
  window.__replayPasses = window.__replayPasses || passes.slice();
  const ps = window.__replayPasses;
  const saved = c.renders.length;
  for (let k = 0; k < 2; k++) for (const p of ps) { r.setRenderTarget(p.target || null); r.render(p.scene, p.camera); }
  r.setRenderTarget(null);
  c.renders.length = saved; // keep the recorded frame list unchanged
};

// Ids of the Spines drawn in the last frame (for waiting until the first screen is stable).
window.__sceneStatus = function () {
  const c = window.__sceneCap;
  if (!c.renders.length) return { frame: c.frame, renders: 0, drawn: [] };
  const lastFrame = Math.max(...c.renders.map((r) => r.frame));
  const scenes = new Set(c.renders.filter((r) => r.frame === lastFrame).map((r) => r.scene));
  const root = (o) => { while (o.parent) o = o.parent; return o; };
  const vis = (o) => { for (let x = o; x; x = x.parent) if (!x.visible) return false; return true; };
  return { frame: c.frame, renders: c.renders.length, renderers: c.renderers.length,
           drawn: c.spines.filter((s) => vis(s) && scenes.has(root(s))).map((s) => `${(s.userData || {}).spineId}@${drawEffects(s).opacity.toFixed(2)}`).sort() };
};

// Hide every non-Spine mesh the page draws AFTER a captured Spine in the same pass (light /
// shadow / overlay layers over the Spines, e.g. album's main_light_a overlay and main_top_yy
// shadow). Returns their names. Used for colour comparisons only (not for the layout).
window.__sceneHideForeground = function () {
  const c = window.__sceneCap;
  const lastFrame = Math.max(...c.renders.map((r) => r.frame));
  const passes = c.renders.filter((r) => r.frame === lastFrame);
  const spineSet = new Set();
  for (const s of c.spines) s.traverse((o) => spineSet.add(o));
  const hidden = [];
  for (const p of passes) {
    const cam = p.camera;
    const V3 = c.spines[0].position.constructor;
    const key = (o) => {
      o.updateMatrixWorld();
      const z = new V3().setFromMatrixPosition(o.matrixWorld).applyMatrix4(cam.matrixWorldInverse).z;
      const m = [].concat(o.material)[0] || {};
      return [m.transparent ? 1 : 0, o.renderOrder || 0, m.transparent ? z : -z, o.id];
    };
    const less = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i]; return false; };
    const spinesHere = [];
    const others = [];
    p.scene.traverse((o) => {
      if (!o.isMesh) return;
      let vis = true; for (let x = o; x; x = x.parent) if (!x.visible) vis = false;
      if (!vis) return;
      (spineSet.has(o) ? spinesHere : others).push(o);
    });
    if (!spinesHere.length) continue;
    const first = spinesHere.map(key).reduce((a, b) => (less(b, a) ? b : a));
    for (const o of others) if (less(first, key(o))) { o.visible = false; hidden.push(o.name || (o.parent && o.parent.name) || o.type); }
  }
  return hidden;
};

// The page engine's SkeletonJson reads `extra` / `extraSlot` from the skeleton JSON and its
// SkeletonMesh.update drives them procedurally every frame (autoBone: noise scale / rotation,
// autoSlot: alpha blinking). The viewer plays the Spine animation only. For the comparison the
// procedural layer is switched off and every captured Spine is re-posed from its animation at
// the captured track times; returns the ids that had procedural bones / slots.
window.__sceneNeutralizeProcedural = function () {
  const out = [];
  for (const s of window.__sceneCap.spines) {
    const bones = (s.autoBone || []).length, slots = (s.autoSlot || []).length;
    if (!bones && !slots) continue;
    out.push({ id: (s.userData || {}).spineId, bones, slots });
    s.autoBone = [];
    s.autoSlot = [];
    if (!s.skeleton || !s.state) continue;
    s.skeleton.setToSetupPose();
    s.state.apply(s.skeleton);
    s.skeleton.updateWorldTransform(3); // Physics.pose on 4.2; ignored by 4.0
    if (typeof s.updateGeometry === 'function') s.updateGeometry();
  }
  return out;
};

// Advance every captured Spine's animation by `dt` seconds on the frozen page (its own
// AnimationState and timeScales, procedural layer already off) and re-pose it, so a later
// frame of the official animation can be compared with the viewer's seek(dt).
window.__sceneAdvance = function (dt) {
  for (const s of window.__sceneCap.spines) {
    if (!s.state || !s.skeleton) continue;
    const ts = s.__ts !== undefined ? s.__ts : s.state.timeScale;
    // detach the page's listeners: Spine events / completions would run page logic (show
    // buttons, switch screens) instead of only moving the Spine
    const listeners = s.state.listeners;
    s.state.listeners = [];
    const entryListeners = s.state.tracks.map((t) => (t ? t.listener : null));
    s.state.tracks.forEach((t) => { if (t) t.listener = null; });
    s.state.timeScale = ts;
    s.state.update(dt);
    s.state.apply(s.skeleton); // drains the event queue while nobody listens
    s.state.timeScale = 0;
    s.state.listeners = listeners;
    s.state.tracks.forEach((t, i) => { if (t && entryListeners[i]) t.listener = entryListeners[i]; });
    s.skeleton.setToSetupPose();
    s.state.apply(s.skeleton);
    s.skeleton.updateWorldTransform(3);
    if (typeof s.updateGeometry === 'function') s.updateGeometry();
  }
};
