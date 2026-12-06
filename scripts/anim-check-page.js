// Injected into the viewer page by scripts/anim-check.py.
// Needs the viewer (globals `spine`, `currentApp`, `normalizeSkeletonJson`) and the
// official spine-core (global `officialSpine`): the ZZZ site's, built by
// scripts/official-runtime.mjs, or a Genshin event page's (spine-core 4.0 or 4.2), built by
// scripts/genshin-runtime.mjs. The 4.0 runtime has no physics and no sequences.
(function () {
  const O = officialSpine.default;

  function loadData(rt, raw, atlasText) {
    const atlas = new rt.TextureAtlas(atlasText);
    for (const p of atlas.pages) p.setTexture(new rt.FakeTexture({ width: p.width || 1, height: p.height || 1 }));
    return new rt.SkeletonJson(new rt.AtlasAttachmentLoader(atlas)).readSkeletonData(raw);
  }

  // Skin the viewer shows (Genshin models often keep their art in a named skin).
  let skinName = null;

  function makeRig(rt, data, animName) {
    const skeleton = new rt.Skeleton(data);
    if (skinName && skinName !== 'default') skeleton.setSkinByName(skinName);
    const state = new rt.AnimationState(new rt.AnimationStateData(data));
    const entry = state.setAnimation(0, animName, true);
    return { rt, skeleton, state, entry };
  }

  function seek(rig, t) {
    rig.skeleton.setToSetupPose();
    rig.entry.trackTime = t;
    rig.state.apply(rig.skeleton);
    rig.skeleton.updateWorldTransform(rig.rt.Physics ? rig.rt.Physics.pose : undefined);
  }

  function snapshot(skel) {
    return {
      bones: skel.bones.map((b) => [b.a, b.b, b.c, b.d, b.worldX, b.worldY]),
      slots: skel.slots.map((s) => ({
        att: s.attachment ? s.attachment.name : null,
        color: [s.color.r, s.color.g, s.color.b, s.color.a],
        deform: Array.from(s.deform || []),
        seq: s.sequenceIndex === undefined ? -1 : s.sequenceIndex,
      })),
      order: skel.drawOrder.map((s) => s.data.index),
    };
  }

  function compare(a, b, skel) {
    let maxMat = 0, maxPos = 0, worstBone = null, attMismatch = 0, maxDeform = 0, maxColor = 0;
    if (a.bones.length !== b.bones.length || a.slots.length !== b.slots.length) {
      return { maxMat: Infinity, maxPos: Infinity, worstBone: 'bone/slot count differs', attMismatch: Infinity, maxDeform: Infinity, maxColor: Infinity, orderMismatch: true };
    }
    // NaN on both sides (degenerate data both runtimes compute the same way) is a match;
    // NaN on one side only stays a mismatch (NaN -> Infinity below).
    const d = (u, w) => (Number.isNaN(u) && Number.isNaN(w) ? 0 : Math.abs(u - w));
    for (let i = 0; i < a.bones.length; i++) {
      const x = a.bones[i], y = b.bones[i];
      const m = Math.max(...[0, 1, 2, 3].map((k) => d(x[k], y[k])));
      const p = Math.hypot(d(x[4], y[4]), d(x[5], y[5]));
      if (!(m <= maxMat)) maxMat = Number.isNaN(m) ? Infinity : m;
      if (!(p <= maxPos)) { maxPos = Number.isNaN(p) ? Infinity : p; worstBone = skel.bones[i].data.name; }
    }
    for (let i = 0; i < a.slots.length; i++) {
      const x = a.slots[i], y = b.slots[i];
      if (x.att !== y.att || x.seq !== y.seq) attMismatch++;
      for (let k = 0; k < 4; k++) maxColor = Math.max(maxColor, Math.abs(x.color[k] - y.color[k]));
      const n = Math.max(x.deform.length, y.deform.length);
      for (let k = 0; k < n; k++) {
        const dv = d(x.deform[k] === undefined ? 0 : x.deform[k], y.deform[k] === undefined ? 0 : y.deform[k]);
        maxDeform = Math.max(maxDeform, Number.isNaN(dv) ? Infinity : dv);
      }
    }
    const orderMismatch = a.order.join() !== b.order.join();
    return { maxMat, maxPos, worstBone, attMismatch, maxDeform, maxColor, orderMismatch };
  }

  // Largest bone displacement between two snapshots of the same rig (does the pose move?).
  function motion(a, b) {
    let max = 0;
    for (let i = 0; i < a.bones.length; i++) {
      max = Math.max(max, Math.hypot(a.bones[i][4] - b.bones[i][4], a.bones[i][5] - b.bones[i][5]));
    }
    return max;
  }

  // Write a pose computed by another rig into the viewer's skeleton (same bone/slot order).
  function applySnapshot(skel, snap) {
    skel.bones.forEach((b, i) => {
      const v = snap.bones[i];
      b.a = v[0]; b.b = v[1]; b.c = v[2]; b.d = v[3]; b.worldX = v[4]; b.worldY = v[5];
    });
    skel.slots.forEach((s, i) => {
      const v = snap.slots[i];
      s.setAttachment(v.att == null ? null : skel.getAttachment(i, v.att));
      s.color.set(v.color[0], v.color[1], v.color[2], v.color[3]);
      s.deform.length = 0;
      for (const d of v.deform) s.deform.push(d);
      s.sequenceIndex = v.seq;
    });
    skel.drawOrder = snap.order.map((i) => skel.slots[i]);
  }

  window.__animCheck = {
    async setup() {
      const app = currentApp;
      app.update = function () {}; // freeze: we drive the pose ourselves
      const track = app.animationState.tracks[0];
      const animName = track.animation.name;
      const duration = track.animation.duration;
      const jsonUrl = app.character.jsonUrl, atlasUrl = app.character.atlasUrl;
      const raw = await (await fetch(jsonUrl)).text();
      const atlasText = await (await fetch(atlasUrl)).text();
      const parsed = JSON.parse(raw);
      const legacyBones = (parsed.bones || []).filter((b) => b.transform).length;
      this.raw = raw; this.atlasText = atlasText;
      // A fresh rig on the SkeletonData the viewer parsed (normalizeSkeletonJson + its reader).
      // The live skeleton has already run frames with Physics.update, and physics constraints
      // keep simulation state that Physics.pose still applies; the reference rigs start fresh.
      this.live = app.skeleton;
      skinName = app.skeleton.skin ? app.skeleton.skin.name : null;
      // The runtime the viewer plays this variant with (spine-webgl 4.2, or 4.0 for reader "4.0").
      this.rt = app.rt || spine;
      this.viewer = makeRig(this.rt, app.skeleton.data, animName);
      this.officialData = loadData(O, raw, atlasText);
      this.official = makeRig(O, this.officialData, animName);
      this.unpatched = makeRig(spine, loadData(spine, raw, atlasText), animName);
      return {
        officialRuntime: officialSpine.runtime || 'zzz-4.2',
        viewerRuntime: app.runtimeVersion || null,
        skin: skinName,
        animName, duration, dataVersion: parsed.skeleton && parsed.skeleton.spine, legacyBones,
        requestedAnimation: app.character.animation,
        animations: app.skeleton.data.animations.map((a) => [a.name, a.duration]),
        bones: app.skeleton.bones.length,
      };
    },
    compareAt(t) {
      seek(this.viewer, t); const v = snapshot(this.viewer.skeleton);
      seek(this.official, t); const o = snapshot(this.official.skeleton);
      seek(this.unpatched, t); const u = snapshot(this.unpatched.skeleton);
      if (!this.first) this.first = v;
      return {
        viewerVsOfficial: compare(v, o, this.viewer.skeleton),
        unpatchedVsOfficial: compare(u, o, this.viewer.skeleton),
        motionFromStart: motion(this.first, v),
      };
    },
    // Numeric check of every animation in the skeleton (viewer data vs official), no rendering.
    compareAnimations(fractions) {
      const out = [];
      for (const anim of this.viewer.skeleton.data.animations) {
        const v = makeRig(this.rt, this.viewer.skeleton.data, anim.name);
        const o = makeRig(O, this.officialData, anim.name);
        let worst = { maxPos: 0, maxMat: 0, maxDeform: 0, attMismatch: 0, orderMismatch: false, worstBone: null, time: 0 };
        for (const f of fractions) {
          const t = anim.duration * f;
          seek(v, t); seek(o, t);
          const c = compare(snapshot(v.skeleton), snapshot(o.skeleton), v.skeleton);
          if (c.maxPos >= worst.maxPos) { worst.maxPos = c.maxPos; worst.worstBone = c.worstBone; worst.time = t; }
          worst.maxMat = Math.max(worst.maxMat, c.maxMat);
          worst.maxDeform = Math.max(worst.maxDeform, c.maxDeform);
          worst.maxColor = Math.max(worst.maxColor || 0, c.maxColor);
          worst.attMismatch = Math.max(worst.attMismatch, c.attMismatch);
          worst.orderMismatch = worst.orderMismatch || c.orderMismatch;
        }
        out.push({ name: anim.name, duration: anim.duration, ...worst });
      }
      return out;
    },
    // which: 'viewer' | 'official' | 'unpatched'
    pose(which, t) {
      const rig = this[which];
      seek(rig, t);
      applySnapshot(this.live, snapshot(rig.skeleton));
    },
  };
})();
