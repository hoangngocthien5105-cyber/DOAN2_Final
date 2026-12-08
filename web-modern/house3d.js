/* ==========================================================================
   DHKM17A1CL HOUSE — 3D Digital Twin Module (Three.js)
   Interactive architectural cutaway model synchronized with Firebase state
   ========================================================================== */
(function () {
  'use strict';

  function createHouse3D(opts) {
    const { wrap, canvas, pinsEl, roomInfo, onSelectRoom } = opts;
    const noop = { sync() {}, focus() {}, top() {}, auto() { return false; }, resize() {}, setActive() {}, setTheme() {} };

    if (!wrap || !canvas) return noop;
    if (!window.THREE) {
      wrap.insertAdjacentHTML('beforeend', '<div class="nogl">Không tải được thư viện Three.js.<br>Vui lòng kiểm tra kết nối Internet.</div>');
      return noop;
    }

    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    } catch (err) {
      wrap.insertAdjacentHTML('beforeend', '<div class="nogl">Trình duyệt hiện không hỗ trợ WebGL.</div>');
      return noop;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 200);

    // Studio Lighting (adapts gently to light/dark theme)
    const ambLight = new THREE.AmbientLight(0xb8c9ec, 0.65);
    const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 0.52);
    const sun = new THREE.DirectionalLight(0xfff6e8, 0.96);
    sun.position.set(10, 17, 9);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -12, right: 12, top: 10, bottom: -10, near: 1, far: 45 });
    sun.shadow.bias = -0.0005;
    scene.add(ambLight, hemiLight, sun);

    function setTheme(theme) {
      if (theme === 'light') {
        ambLight.color.setHex(0xe2ecff);
        ambLight.intensity = 0.78;
        hemiLight.color.setHex(0xffffff);
        hemiLight.groundColor.setHex(0x64748b);
        hemiLight.intensity = 0.55;
        sun.intensity = 1.05;
      } else {
        ambLight.color.setHex(0x98b0ec);
        ambLight.intensity = 0.58;
        hemiLight.color.setHex(0xcbe0ff);
        hemiLight.groundColor.setHex(0x1a2250);
        hemiLight.intensity = 0.45;
        sun.intensity = 0.92;
      }
    }

    // Soft particle sprite helper
    function makeSoftSprite(innerRGBA, midRGBA, outerRGBA) {
      const c = document.createElement('canvas');
      c.width = c.height = 128;
      const g = c.getContext('2d');
      const gr = g.createRadialGradient(64, 64, 4, 64, 64, 62);
      gr.addColorStop(0, innerRGBA);
      gr.addColorStop(0.45, midRGBA);
      gr.addColorStop(1, outerRGBA);
      g.fillStyle = gr;
      g.fillRect(0, 0, 128, 128);
      return new THREE.CanvasTexture(c);
    }
    const texFire  = makeSoftSprite('rgba(255,255,220,1)', 'rgba(255,120,20,0.85)', 'rgba(255,30,0,0)');
    const texSmoke = makeSoftSprite('rgba(55,58,65,0.75)', 'rgba(35,38,44,0.42)', 'rgba(20,22,28,0)');
    const texGas   = makeSoftSprite('rgba(160,250,195,0.75)', 'rgba(70,215,155,0.40)', 'rgba(40,180,130,0)');

    // Geometry & material helpers
    const mat = (c, o = {}) => new THREE.MeshStandardMaterial(Object.assign({ color: c, roughness: 0.72, metalness: 0.06 }, o));
    const pick = [];
    let R = 0;

    function reg(m) {
      m.castShadow = m.receiveShadow = true;
      if (R) { m.userData.room = R; pick.push(m); }
      return m;
    }
    function regGroup(g) {
      g.traverse(o => {
        if (o.isMesh) {
          o.castShadow = o.receiveShadow = true;
          if (R) { o.userData.room = R; pick.push(o); }
        }
      });
      return g;
    }
    function box(w, h, d, x, y, z, c, o) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), c && c.isMaterial ? c : mat(c, o));
      m.position.set(x, y + h / 2, z);
      scene.add(m);
      return reg(m);
    }
    function cyl(r, h, x, y, z, c, o, seg = 20) {
      const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, seg), c && c.isMaterial ? c : mat(c, o));
      m.position.set(x, y + h / 2, z);
      scene.add(m);
      return reg(m);
    }
    function cylT(rt, rb, h, x, y, z, c, o, seg = 20) {
      const m = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, seg), c && c.isMaterial ? c : mat(c, o));
      m.position.set(x, y + h / 2, z);
      scene.add(m);
      return reg(m);
    }
    function sph(r, x, y, z, c, o) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(r, 20, 16), c && c.isMaterial ? c : mat(c, o));
      m.position.set(x, y, z);
      scene.add(m);
      return reg(m);
    }

    // Room floorplan coordinates
    const ROOMS = {
      1: { x0: -6, x1: -1, z0: -4.5, z1: 0.5, floor: 0xC29A70 },
      2: { x0: -1, x1: 6,  z0: -4.5, z1: 0.5, floor: 0xD8C8B0 },
      3: { x0: -6, x1: 1,  z0: 0.5,  z1: 4.5, floor: 0xAE8D6C },
      4: { x0: 1,  x1: 6,  z0: 0.5,  z1: 4.5, floor: 0x8F9E93 }
    };
    const center = r => [(ROOMS[r].x0 + ROOMS[r].x1) / 2, (ROOMS[r].z0 + ROOMS[r].z1) / 2];
    const glows = {};

    // Architectural plinth base
    box(14.6, 0.34, 10.6, 0, -0.56, 0, 0x1E293B, { metalness: 0.25, roughness: 0.55 });
    box(12.4, 0.08, 9.4, 0, -0.22, 0, 0x334155, { metalness: 0.18, roughness: 0.6 });
    const shadowCatch = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.ShadowMaterial({ opacity: 0.28 }));
    shadowCatch.rotation.x = -Math.PI / 2;
    shadowCatch.position.y = -0.57;
    shadowCatch.receiveShadow = true;
    shadowCatch.raycast = () => {};
    scene.add(shadowCatch);

    for (const r of [1, 2, 3, 4]) {
      R = r;
      const o = ROOMS[r], [cx, cz] = center(r), w = o.x1 - o.x0, d = o.z1 - o.z0;
      box(w - 0.03, 0.22, d - 0.03, cx, -0.22, cz, mat(o.floor, { roughness: 0.52 }));
      const g = new THREE.Mesh(
        new THREE.PlaneGeometry(w - 0.3, d - 0.3),
        new THREE.MeshBasicMaterial({ color: 0x3B82F6, transparent: true, opacity: 0, depthWrite: false })
      );
      g.rotation.x = -Math.PI / 2;
      g.position.set(cx, 0.035, cz);
      g.raycast = () => {};
      scene.add(g);
      glows[r] = g;
    }
    R = 0;

    // Exterior & interior cutaway walls
    const WH = 2.25;
    const walls = [];
    const wallMat = mat(0xF4EFEA, { roughness: 0.55 });
    const intMat  = mat(0xE2DCD6, { roughness: 0.58 });
    const railMat = new THREE.MeshStandardMaterial({ color: 0x93C5FD, transparent: true, opacity: 0.36, roughness: 0.15, metalness: 0.2 });
    const edgeMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.4 });

    function wall(x0, z0, x1, z1, o = {}) {
      const len = Math.hypot(x1 - x0, z1 - z0), th = o.th || 0.16, h = o.h || WH, y0 = o.y0 || 0;
      const alongX = Math.abs(z1 - z0) < 1e-6;
      const g = new THREE.BoxGeometry(alongX ? len : th, h, alongX ? th : len);
      g.translate(0, y0 + h / 2, 0);
      const m = new THREE.Mesh(g, o.mat || wallMat);
      m.position.set((x0 + x1) / 2, 0, (z0 + z1) / 2);
      m.castShadow = m.receiveShadow = true;
      if (!o.noEdge) m.add(new THREE.LineSegments(new THREE.EdgesGeometry(g), edgeMat));
      m.raycast = () => {};
      scene.add(m);
      if (o.n) { const e = { m, n: o.n, s: 1, linked: [] }; walls.push(e); return e; }
      return null;
    }

    const backL = wall(-6, -4.5, 3.55, -4.5, { n: [0, -1] });
    wall(5.05, -4.5, 6, -4.5, { n: [0, -1] });
    wall(3.55, -4.5, 5.05, -4.5, { n: [0, -1], y0: 1.95, h: 0.3 });
    wall(-6, -4.5, -6, 4.5, { n: [-1, 0] });
    wall(-6, 4.5, 1, 4.5, { n: [0, 1] });
    wall(6, -4.5, 6, 0.5, { n: [1, 0] });

    // Yard glass railings & steel posts
    wall(1, 4.5, 6, 4.5, { h: 0.62, th: 0.06, mat: railMat, noEdge: true });
    wall(6, 0.5, 6, 4.5, { h: 0.62, th: 0.06, mat: railMat, noEdge: true });
    for (const [px, pz] of [[1.1, 4.48], [2.7, 4.48], [4.3, 4.48], [5.96, 4.48], [5.96, 2.8], [5.96, 1.2]]) {
      cyl(0.035, 0.68, px, 0, pz, 0xCBD5E1, { metalness: 0.75, roughness: 0.25 });
    }
    box(5.0, 0.04, 0.08, 3.5, 0.64, 4.48, 0xCBD5E1, { metalness: 0.75, roughness: 0.25 });
    box(0.08, 0.04, 4.0, 5.96, 0.64, 2.5, 0xCBD5E1, { metalness: 0.75, roughness: 0.25 });

    // Interior partition walls
    const IH = 1.05, it = { h: IH, th: 0.12, mat: intMat };
    wall(-1, -4.5, -1, -2.2, it); wall(-1, -1, -1, 0.5, it);
    wall(-6, 0.5, -4, 0.5, it);   wall(-2.8, 0.5, 1, 0.5, it);
    wall(1, 0.5, 2.6, 0.5, it);   wall(3.8, 0.5, 6, 0.5, it);
    wall(1, 0.5, 1, 2.0, it);     wall(1, 3.3, 1, 4.5, it);

    // Detailed main entrance door (Servo 1)
    const doorG = new THREE.Group();
    doorG.position.set(3.55, 0, -4.5);
    scene.add(doorG);
    const doorLeaf = new THREE.Mesh(new THREE.BoxGeometry(1.48, 1.94, 0.08), mat(0x6E4226, { roughness: 0.45 }));
    doorLeaf.position.set(0.74, 0.97, 0);
    doorLeaf.castShadow = true;
    doorLeaf.raycast = () => {};
    doorG.add(doorLeaf);
    const pGlass = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.55, 0.1), new THREE.MeshStandardMaterial({ color: 0xBCE0FF, transparent: true, opacity: 0.45, roughness: 0.15, metalness: 0.2 }));
    pGlass.position.set(0.74, 1.48, 0);
    doorG.add(pGlass);
    const pBot = new THREE.Mesh(new THREE.BoxGeometry(0.98, 0.72, 0.1), mat(0x4E2D18, { roughness: 0.55 }));
    pBot.position.set(0.74, 0.58, 0);
    doorG.add(pBot);
    const handleMat = mat(0xE8C872, { metalness: 0.88, roughness: 0.2 });
    for (const side of [-1, 1]) {
      const plate = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.24, 0.02), handleMat);
      plate.position.set(1.32, 1.0, side * 0.05);
      doorG.add(plate);
      const lever = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 0.14, 12), handleMat);
      lever.rotation.z = Math.PI / 2;
      lever.position.set(1.26, 1.0, side * 0.08);
      doorG.add(lever);
    }
    backL.linked.push(doorG);

    // Plant builder
    function createPlant(x, z, r, scale = 1, type = 'monstera') {
      R = r;
      const g = new THREE.Group();
      g.position.set(x, 0, z);
      g.scale.setScalar(scale);
      scene.add(g);
      const potMat = mat(type === 'palm' ? 0xD8CFC4 : 0xC66B49, { roughness: 0.55 });
      const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.17, 0.38, 18), potMat); pot.position.y = 0.19; g.add(pot);
      const rim = new THREE.Mesh(new THREE.TorusGeometry(0.24, 0.025, 10, 22), potMat); rim.rotation.x = Math.PI / 2; rim.position.y = 0.37; g.add(rim);
      const soil = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, 0.04, 16), mat(0x3B281B, { roughness: 0.95 })); soil.position.y = 0.36; g.add(soil);
      const stemMat = mat(0x4A3723, { roughness: 0.8 });
      const leafColors = [0x2D7A47, 0x3B9458, 0x4CA968, 0x236339];

      if (type === 'monstera') {
        const branches = [
          { ang: 0, tilt: 0.32, h: 0.52, sz: 1.0 }, { ang: 1.1, tilt: 0.42, h: 0.46, sz: 0.9 },
          { ang: 2.2, tilt: 0.35, h: 0.56, sz: 1.05 }, { ang: 3.3, tilt: 0.45, h: 0.44, sz: 0.88 },
          { ang: 4.4, tilt: 0.30, h: 0.58, sz: 1.1 }, { ang: 5.4, tilt: 0.40, h: 0.48, sz: 0.92 },
          { ang: 0.5, tilt: 0.15, h: 0.66, sz: 0.95 }, { ang: 3.8, tilt: 0.18, h: 0.64, sz: 0.95 }
        ];
        branches.forEach((b, i) => {
          const br = new THREE.Group(); br.position.y = 0.36; br.rotation.y = b.ang; g.add(br);
          const st = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.024, b.h, 8), stemMat);
          st.position.set(Math.sin(b.tilt) * b.h * 0.5, b.h / 2, 0);
          st.rotation.z = -b.tilt;
          br.add(st);
          const lf = new THREE.Mesh(new THREE.SphereGeometry(0.19 * b.sz, 12, 10), mat(leafColors[i % leafColors.length], { roughness: 0.55 }));
          lf.scale.set(1.25, 0.14, 0.88);
          lf.position.set(Math.sin(b.tilt) * b.h * 1.05, Math.cos(b.tilt) * b.h, 0);
          lf.rotation.z = -b.tilt - 0.35;
          br.add(lf);
        });
      } else {
        const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.065, 0.68, 12), stemMat); trunk.position.y = 0.68; g.add(trunk);
        [[0, 0.95, 0, 0.34], [0.14, 0.82, 0.1, 0.26], [-0.15, 0.85, -0.08, 0.27], [0.08, 0.78, -0.14, 0.25]].forEach(([sx, sy, sz, sr], i) => {
          const crown = new THREE.Mesh(new THREE.SphereGeometry(sr, 14, 12), mat(leafColors[i % leafColors.length], { roughness: 0.65 }));
          crown.scale.set(1.08, 0.82, 1.08);
          crown.position.set(sx, sy, sz);
          g.add(crown);
        });
        for (let i = 0; i < 7; i++) {
          const a = (i / 7) * Math.PI * 2;
          const frond = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.02, 0.11), mat(leafColors[i % leafColors.length], { roughness: 0.5 }));
          frond.position.set(Math.cos(a) * 0.22, 0.68, Math.sin(a) * 0.22);
          frond.rotation.y = -a;
          frond.rotation.z = -0.42;
          g.add(frond);
        }
      }
      regGroup(g);
      R = 0;
      return g;
    }

    // 5-blade oscillating pedestal fan
    function createPedestalFan(x, z, r, baseYaw = 0) {
      R = r;
      const root = new THREE.Group();
      root.position.set(x, 0, z);
      root.rotation.y = baseYaw;
      scene.add(root);
      const chrome = mat(0xE2E8F0, { metalness: 0.85, roughness: 0.18 });
      const bodyWhite = mat(0xF4F6FA, { roughness: 0.35, metalness: 0.1 });
      const darkGray = mat(0x2D3545, { roughness: 0.45, metalness: 0.25 });
      const bladeMat = new THREE.MeshStandardMaterial({ color: 0x60A5FA, transparent: true, opacity: 0.85, roughness: 0.2, metalness: 0.15, side: THREE.DoubleSide });

      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.30, 0.34, 0.07, 24), bodyWhite); base.position.y = 0.035; root.add(base);
      const baseRing = new THREE.Mesh(new THREE.TorusGeometry(0.31, 0.015, 10, 24), chrome); baseRing.rotation.x = Math.PI / 2; baseRing.position.y = 0.04; root.add(baseRing);
      [0xE53935, 0x43A047, 0xFB8C00, 0x1E88E5].forEach((col, i) => {
        const btn = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.024, 0.042), mat(col, { roughness: 0.3 }));
        btn.position.set(-0.055 + i * 0.038, 0.075, 0.17);
        root.add(btn);
      });
      const lowerPole = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.052, 0.65, 18), bodyWhite); lowerPole.position.y = 0.36; root.add(lowerPole);
      const lockCollar = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.06, 18), darkGray); lockCollar.position.y = 0.69; root.add(lockCollar);
      const upperPole = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.62, 18), chrome); upperPole.position.y = 1.00; root.add(upperPole);

      const headPivot = new THREE.Group(); headPivot.position.set(0, 1.36, 0); root.add(headPivot);
      const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.038, 0.038, 0.13, 14), darkGray); neck.position.y = -0.04; headPivot.add(neck);
      const motor = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.10, 0.26, 20), bodyWhite); motor.rotation.x = Math.PI / 2; motor.position.set(0, 0.04, -0.13); headPivot.add(motor);
      const motorBack = new THREE.Mesh(new THREE.SphereGeometry(0.10, 16, 12), darkGray); motorBack.position.set(0, 0.04, -0.26); headPivot.add(motorBack);

      const cageG = new THREE.Group(); cageG.position.set(0, 0.04, 0.05); headPivot.add(cageG);
      const outerRim = new THREE.Mesh(new THREE.TorusGeometry(0.36, 0.014, 10, 32), chrome); cageG.add(outerRim);
      const ring1 = new THREE.Mesh(new THREE.TorusGeometry(0.24, 0.006, 8, 26), chrome); ring1.position.z = 0.09; cageG.add(ring1);
      const ring2 = new THREE.Mesh(new THREE.TorusGeometry(0.14, 0.006, 8, 22), chrome); ring2.position.z = 0.10; cageG.add(ring2);
      const wireMat = mat(0xD8E0EC, { metalness: 0.7, roughness: 0.3 });
      for (let i = 0; i < 12; i++) {
        const ang = (i / 12) * Math.PI * 2;
        const spokeF = new THREE.Mesh(new THREE.CylinderGeometry(0.0035, 0.0035, 0.35, 6), wireMat);
        spokeF.position.set(Math.cos(ang) * 0.175, Math.sin(ang) * 0.175, 0.085);
        spokeF.rotation.z = ang + Math.PI / 2;
        cageG.add(spokeF);
      }
      const badge = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.018, 18), darkGray);
      badge.rotation.x = Math.PI / 2; badge.position.z = 0.105; cageG.add(badge);

      const rotor = new THREE.Group(); rotor.position.set(0, 0.04, 0.05); headPivot.add(rotor);
      const spinner = new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.06, 0.065, 18), chrome);
      spinner.rotation.x = Math.PI / 2; rotor.add(spinner);
      for (let i = 0; i < 5; i++) {
        const bg = new THREE.Group();
        bg.rotation.z = (i / 5) * Math.PI * 2;
        const paddle = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.052, 0.27, 14), bladeMat);
        paddle.scale.set(1, 1, 0.14);
        paddle.position.set(0, 0.18, 0);
        paddle.rotation.y = 0.42;
        bg.add(paddle);
        rotor.add(bg);
      }
      regGroup(root);
      R = 0;
      return { root, headPivot, rotor };
    }

    // Room lighting bulbs & floor lamps
    const bulbMats = {}, roomLights = {};
    for (const r of [1, 2, 3, 4]) {
      bulbMats[r] = new THREE.MeshStandardMaterial({ color: 0xFFE3A8, emissive: 0xFFC864, emissiveIntensity: 0, roughness: 0.35 });
      const [cx, cz] = center(r);
      const pl = new THREE.PointLight(0xFFC27A, 0, 10, 1.2);
      pl.position.set(cx, 2.1, cz);
      scene.add(pl);
      roomLights[r] = pl;
    }
    function lamp(x, z, r, h = 1.45) {
      R = r;
      cyl(0.16, 0.04, x, 0, z, 0x2A2F3A, { metalness: 0.6, roughness: 0.3 });
      cyl(0.026, h, x, 0, z, 0xC5CCD6, { metalness: 0.8, roughness: 0.2 });
      const shade = new THREE.Mesh(
        new THREE.CylinderGeometry(0.13, 0.21, 0.25, 18, 1, true),
        new THREE.MeshStandardMaterial({ color: 0xFFF5E4, emissive: 0xFFB84D, emissiveIntensity: 0, roughness: 0.7, side: THREE.DoubleSide })
      );
      shade.position.set(x, h + 0.04, z);
      scene.add(shade); reg(shade);
      sph(0.11, x, h + 0.02, z, bulbMats[r]);
      R = 0;
    }

    // ===== ROOM 1: Kitchen & Dining (Đèn 1 + DHT22) =====
    R = 1;
    box(4.4, 0.88, 0.72, -3.6, 0, -4.08, 0x7E5E42);
    box(4.52, 0.07, 0.82, -3.6, 0.88, -4.08, 0xECEFF4, { roughness: 0.25, metalness: 0.1 });
    box(0.72, 0.88, 2.8, -5.58, 0, -2.3, 0x7E5E42);
    box(0.82, 0.07, 2.9, -5.58, 0.88, -2.3, 0xECEFF4, { roughness: 0.25, metalness: 0.1 });
    for (const hx of [-5.1, -4.3, -3.5, -2.7, -1.9]) box(0.18, 0.025, 0.03, hx, 0.68, -3.69, 0xD8E0EA, { metalness: 0.85, roughness: 0.2 });
    box(2.6, 0.58, 0.38, -4.5, 1.48, -4.26, 0x8E6C4E);
    box(0.92, 0.14, 0.52, -2.5, 1.46, -4.18, 0xCFD6DF, { metalness: 0.75, roughness: 0.25 });
    box(0.36, 0.52, 0.32, -2.5, 1.60, -4.26, 0xCFD6DF, { metalness: 0.75, roughness: 0.25 });
    box(0.92, 0.03, 0.54, -2.5, 0.95, -4.06, 0x11151C, { roughness: 0.15, metalness: 0.3 });
    cyl(0.14, 0.14, -2.72, 0.97, -4.06, 0xD8E0E8, { metalness: 0.85, roughness: 0.2 });
    box(0.86, 0.04, 0.5, -4.7, 0.95, -4.08, 0xBAC4CE, { metalness: 0.75, roughness: 0.22 });
    cyl(0.02, 0.28, -4.7, 0.97, -4.28, 0xE2E8F0, { metalness: 0.9, roughness: 0.15 });
    // Refrigerator
    box(0.96, 1.92, 0.82, -1.62, 0, -3.98, 0xCFD6DF, { metalness: 0.55, roughness: 0.28 });
    box(0.02, 1.86, 0.03, -1.62, 0.03, -3.56, 0x454D59);
    // Dining table & chairs
    box(1.75, 0.07, 0.95, -3.35, 0.76, -1.45, 0xA67B51, { roughness: 0.45 });
    for (const [lx, lz] of [[-4.1, -1.85], [-2.6, -1.85], [-4.1, -1.05], [-2.6, -1.05]]) cyl(0.04, 0.76, lx, 0, lz, 0x5C4028);
    for (const [cx, cz, ry] of [[-3.8, -2.15, 0], [-2.9, -2.15, 0], [-3.8, -0.75, Math.PI], [-2.9, -0.75, Math.PI]]) {
      const ch = new THREE.Group(); ch.position.set(cx, 0, cz); ch.rotation.y = ry; scene.add(ch);
      const seat = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.05, 0.42), mat(0x704E32)); seat.position.y = 0.45; ch.add(seat);
      const back = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.44, 0.05), mat(0x704E32)); back.position.set(0, 0.67, -0.19); ch.add(back);
      for (const [sx, sz] of [[-0.17, -0.17], [0.17, -0.17], [-0.17, 0.17], [0.17, 0.17]]) {
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.45, 8), mat(0x4A331F)); leg.position.set(sx, 0.225, sz); ch.add(leg);
      }
      regGroup(ch);
    }
    lamp(-5.55, -0.25, 1);

    // ===== ROOM 2: Living Room (Đèn 2 + Cửa chính + Báo cháy Flame) =====
    R = 2;
    box(3.5, 0.025, 2.5, 2.35, 0, -2.15, 0x364669, { roughness: 0.92 });
    box(3.2, 0.03, 2.2, 2.35, 0, -2.15, 0x465982, { roughness: 0.9 });
    // L-shaped Sofa
    box(2.6, 0.42, 0.96, 2.25, 0, -0.68, 0x586C8E, { roughness: 0.75 });
    box(2.6, 0.56, 0.22, 2.25, 0.42, -0.28, 0x4E6182, { roughness: 0.75 });
    box(0.22, 0.36, 0.96, 1.04, 0.42, -0.68, 0x4E6182);
    box(0.22, 0.36, 0.96, 3.46, 0.42, -0.68, 0x4E6182);
    box(0.88, 0.42, 0.85, 1.38, 0, -1.52, 0x586C8E, { roughness: 0.75 });
    // Coffee table
    box(1.3, 0.06, 0.7, 2.45, 0.34, -2.05, 0x6B482B, { roughness: 0.4 });
    for (const [lx, lz] of [[1.9, -2.32], [3.0, -2.32], [1.9, -1.78], [3.0, -1.78]]) cyl(0.025, 0.34, lx, 0, lz, 0x2C313A);
    // TV Console & Smart TV
    box(2.4, 0.44, 0.52, 2.5, 0, -4.12, 0x3E2F26, { roughness: 0.5 });
    box(1.85, 1.02, 0.06, 2.5, 0.56, -4.22, 0x111318, { roughness: 0.2, metalness: 0.5 });
    const tvScreen = new THREE.Mesh(
      new THREE.PlaneGeometry(1.76, 0.94),
      new THREE.MeshStandardMaterial({ color: 0x163878, emissive: 0x2563EB, emissiveIntensity: 0.55, roughness: 0.15 })
    );
    tvScreen.position.set(2.5, 1.07, -4.185);
    scene.add(tvScreen);
    // Side cabinet (fire simulation point)
    box(0.92, 0.76, 0.62, 4.45, 0, -1.72, 0x6A4E35, { roughness: 0.55 });
    // Flame detector + LED
    cyl(0.14, 0.06, 5.1, 1.92, -4.36, 0xF4F6FA);
    const fireLed = sph(0.045, 5.1, 1.89, -4.32, new THREE.MeshBasicMaterial({ color: 0x4CFF9A }));
    lamp(-0.42, -4.08, 2);
    createPlant(5.45, -3.85, 2, 1.08, 'palm');
    createPlant(-0.45, -0.45, 2, 0.88, 'monstera');

    // Fire + Spark + Smoke Particle System (Room 2)
    const fireSystemGroup = new THREE.Group();
    fireSystemGroup.position.set(4.45, 0.78, -1.72);
    fireSystemGroup.visible = false;
    scene.add(fireSystemGroup);
    const emberBed = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.45, 0.08, 20), new THREE.MeshBasicMaterial({ color: 0xFF4500 }));
    emberBed.position.y = 0.04; emberBed.raycast = () => {}; fireSystemGroup.add(emberBed);

    const fireParticles = [];
    for (let i = 0; i < 80; i++) {
      const isSpark = i >= 62;
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({
        map: texFire, color: isSpark ? 0xFFEE77 : 0xFF7711,
        transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending
      }));
      fireSystemGroup.add(sp);
      fireParticles.push({
        sp, isSpark, phase: Math.random(),
        speed: isSpark ? (1.1 + Math.random() * 0.8) : (0.65 + Math.random() * 0.55),
        ang: Math.random() * Math.PI * 2,
        rad: isSpark ? (0.05 + Math.random() * 0.38) : (0.03 + Math.random() * 0.28),
        wobble: 2 + Math.random() * 4,
        baseScale: isSpark ? (0.12 + Math.random() * 0.12) : (0.42 + Math.random() * 0.48)
      });
    }
    const smokeParticles = [];
    for (let i = 0; i < 42; i++) {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({
        map: texSmoke, color: 0x3A3D45, transparent: true, opacity: 0, depthWrite: false
      }));
      fireSystemGroup.add(sp);
      smokeParticles.push({
        sp, phase: Math.random(), speed: 0.35 + Math.random() * 0.25,
        ang: Math.random() * Math.PI * 2, rad: 0.1 + Math.random() * 0.55,
        baseScale: 0.45 + Math.random() * 0.65
      });
    }
    const fireLight = new THREE.PointLight(0xFF6E1A, 0, 11, 1.3);
    fireLight.position.set(4.45, 1.65, -1.72);
    scene.add(fireLight);

    // ===== ROOM 3: Bedroom + MQ-2 Gas Sensor + Pedestal Fan P3 =====
    R = 3;
    box(2.38, 0.36, 1.92, -4.72, 0, 2.6, 0x634730, { roughness: 0.5 });
    box(2.16, 0.24, 1.76, -4.65, 0.36, 2.6, 0xF6F4F0, { roughness: 0.75 });
    box(0.14, 1.12, 2.0, -5.9, 0, 2.6, 0x4E3724);
    box(0.08, 0.62, 1.8, -5.82, 0.42, 2.6, 0x8B7968, { roughness: 0.8 });
    for (const pz of [2.12, 3.08]) {
      box(0.46, 0.14, 0.68, -5.48, 0.60, pz, 0xFFFFFF);
      box(0.36, 0.12, 0.54, -5.18, 0.59, pz, 0x7FA1D4);
    }
    box(1.32, 0.26, 1.8, -4.16, 0.37, 2.6, 0x496A9E, { roughness: 0.78 });
    box(0.28, 0.27, 1.81, -4.72, 0.37, 2.6, 0xDCE5F2, { roughness: 0.75 });
    for (const tz of [1.1, 4.08]) {
      box(0.52, 0.52, 0.52, -5.62, 0, tz, 0x6E5038);
      cyl(0.1, 0.03, -5.62, 0.52, tz, 0xD4AF37, { metalness: 0.8 });
      cyl(0.02, 0.22, -5.62, 0.55, tz, 0xD4AF37, { metalness: 0.8 });
      cylT(0.11, 0.17, 0.22, -5.62, 0.72, tz, 0xFFF0D6, { roughness: 0.6 });
      sph(0.11, -5.62, 0.82, tz, bulbMats[3]);
    }
    // Wardrobe
    box(1.5, 1.95, 0.62, 0.08, 0, 0.96, 0x73543C, { roughness: 0.5 });
    box(0.68, 1.76, 0.02, -0.28, 0.1, 1.28, 0xBFD8EE, { metalness: 0.85, roughness: 0.12 });
    box(2.7, 0.025, 1.75, -3.55, 0, 2.55, 0x3C4C6E, { roughness: 0.92 });

    // Air Purifier / MQ-2 Gas Monitor Station (aligned with Room 3 hardware)
    cyl(0.27, 0.88, -1.25, 0, 3.92, 0xECEFF4, { roughness: 0.35, metalness: 0.15 });
    cyl(0.24, 0.04, -1.25, 0.88, 3.92, 0x262C36);
    const airRing = new THREE.Mesh(new THREE.TorusGeometry(0.275, 0.028, 10, 32), new THREE.MeshBasicMaterial({ color: 0x4CC38A }));
    airRing.rotation.x = Math.PI / 2;
    airRing.position.set(-1.25, 0.76, 3.92);
    airRing.raycast = () => {};
    scene.add(airRing);
    const gasSensorLed = sph(0.055, -1.25, 0.94, 3.92, new THREE.MeshBasicMaterial({ color: 0x4CFF9A }));

    // Detailed Pedestal Fan placed in Room 3 (matches Quạt P3)
    const mainFan = createPedestalFan(-2.35, 3.65, 3, 2.6);
    createPlant(-0.1, 3.95, 3, 0.88, 'monstera');
    lamp(-0.35, 2.2, 3, 1.35);

    // Gas Leak Plume Particle System (Room 3)
    const gasPlumeGroup = new THREE.Group();
    gasPlumeGroup.position.set(-1.25, 0.88, 3.92);
    gasPlumeGroup.visible = false;
    scene.add(gasPlumeGroup);
    const gasPuffs = [];
    for (let i = 0; i < 65; i++) {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({
        map: texGas, color: i % 3 === 0 ? 0xFF5533 : 0x55FFAA,
        transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending
      }));
      gasPlumeGroup.add(sp);
      gasPuffs.push({
        sp, phase: Math.random(), speed: 0.32 + Math.random() * 0.28,
        ang: Math.random() * Math.PI * 2, rad: 0.08 + Math.random() * 0.95,
        swirl: (Math.random() - 0.5) * 2.2, baseScale: 0.35 + Math.random() * 0.65
      });
    }
    const gasLight = new THREE.PointLight(0xFF3B2F, 0, 8, 1.5);
    gasLight.position.set(-1.25, 1.65, 3.92);
    scene.add(gasLight);

    // ===== ROOM 4: Yard + Rain Sensor + Servo 2 Pulley Clothes Rack =====
    R = 4;
    for (let i = 0; i < 9; i++) box(0.46, 0.025, 3.85, 1.32 + i * 0.55, 0, 2.5, 0x7A634B, { roughness: 0.85 });
    // Polycarbonate shelter
    [[1.12, 1.85], [1.12, 3.85], [2.65, 1.85], [2.65, 3.85]].forEach(([px, pz]) => cyl(0.04, 2.28, px, 0, pz, 0x384152, { metalness: 0.7, roughness: 0.3 }));
    box(1.65, 0.05, 0.06, 1.88, 2.26, 1.85, 0x384152, { metalness: 0.7, roughness: 0.3 });
    box(1.65, 0.05, 0.06, 1.88, 2.26, 3.85, 0x384152, { metalness: 0.7, roughness: 0.3 });
    box(0.06, 0.05, 2.1, 1.12, 2.26, 2.85, 0x384152, { metalness: 0.7, roughness: 0.3 });
    box(0.06, 0.05, 2.1, 2.65, 2.26, 2.85, 0x384152, { metalness: 0.7, roughness: 0.3 });
    const roofCanopy = new THREE.Mesh(
      new THREE.BoxGeometry(1.75, 0.04, 2.2),
      new THREE.MeshStandardMaterial({ color: 0x88C8FF, transparent: true, opacity: 0.44, roughness: 0.15, metalness: 0.25 })
    );
    roofCanopy.position.set(1.9, 2.32, 2.85);
    roofCanopy.rotation.z = -0.06;
    scene.add(roofCanopy); reg(roofCanopy);

    // Rail & Pulley Clothes Rack
    const railZ = 2.85, railY = 2.02;
    cyl(0.055, 2.12, 5.62, 0, railZ, 0x384152, { metalness: 0.75, roughness: 0.25 });
    box(0.24, 0.04, 0.24, 5.62, 0, railZ, 0x384152, { metalness: 0.75, roughness: 0.25 });
    box(4.48, 0.055, 0.07, 3.42, railY, railZ, 0xC8D2E0, { metalness: 0.8, roughness: 0.22 });
    box(4.36, 0.012, 0.012, 3.42, railY - 0.06, railZ + 0.06, 0xE2E8F0, { metalness: 0.9 });
    box(4.36, 0.012, 0.012, 3.42, railY - 0.06, railZ - 0.06, 0xE2E8F0, { metalness: 0.9 });

    const pulleyLeft = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.04, 18), mat(0xF59E0B, { metalness: 0.6, roughness: 0.3 }));
    pulleyLeft.rotation.x = Math.PI / 2; pulleyLeft.position.set(1.32, railY - 0.06, railZ + 0.07); scene.add(pulleyLeft); reg(pulleyLeft);
    const pulleyRight = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.04, 18), mat(0xF59E0B, { metalness: 0.6, roughness: 0.3 }));
    pulleyRight.rotation.x = Math.PI / 2; pulleyRight.position.set(5.55, railY - 0.06, railZ + 0.07); scene.add(pulleyRight); reg(pulleyRight);

    // Servo SG90/MG996R Assembly
    const servoMount = new THREE.Group();
    servoMount.position.set(1.32, railY + 0.12, railZ + 0.12);
    scene.add(servoMount);
    const servoBlue = mat(0x2563EB, { roughness: 0.32, metalness: 0.2 });
    servoMount.add(new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.28, 0.22), servoBlue));
    const sTabs = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.04, 0.22), servoBlue); sTabs.position.y = 0.06; servoMount.add(sTabs);
    const sGearBox = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.08, 18), servoBlue); sGearBox.rotation.x = Math.PI / 2; sGearBox.position.set(0.08, 0.06, 0.13); servoMount.add(sGearBox);

    const servoHorn = new THREE.Group();
    servoHorn.position.set(0.08, 0.06, 0.20);
    servoMount.add(servoHorn);
    const hornWhite = mat(0xFFFFFF, { roughness: 0.3 });
    const hornCenter = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.03, 16), hornWhite); hornCenter.rotation.x = Math.PI / 2; servoHorn.add(hornCenter);
    const hornArm = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.065, 0.025), hornWhite); hornArm.position.set(0.12, 0, 0); servoHorn.add(hornArm);
    regGroup(servoMount);

    // Sliding Clothes Carriage
    const clothesCarriage = new THREE.Group();
    clothesCarriage.position.set(4.15, 0, railZ);
    scene.add(clothesCarriage);
    const sliderBar = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.08, 0.11), mat(0x3B82F6, { metalness: 0.5, roughness: 0.3 }));
    sliderBar.position.set(0, railY, 0);
    clothesCarriage.add(sliderBar);

    const garments = [
      { dx: -0.72, col: 0xE04F56, sleeve: 0xC83E45, type: 'shirt' },
      { dx: -0.36, col: 0x3B82F6, sleeve: 0x2563EB, type: 'shirt' },
      { dx:  0.00, col: 0xF59E0B, sleeve: 0xD97706, type: 'shirt' },
      { dx:  0.36, col: 0x10B981, sleeve: 0x059669, type: 'pants' },
      { dx:  0.72, col: 0x8B5CF6, sleeve: 0x7C3AED, type: 'shirt' }
    ];
    const hangerGroups = [];
    garments.forEach(g => {
      const hg = new THREE.Group();
      hg.position.set(g.dx, railY - 0.04, 0);
      clothesCarriage.add(hg);
      const hook = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.14, 8), mat(0xD8E0EA, { metalness: 0.85 }));
      hook.position.y = -0.07; hg.add(hook);
      if (g.type === 'shirt') {
        const torso = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.52, 0.045), mat(g.col, { roughness: 0.85 })); torso.position.y = -0.44; hg.add(torso);
        const slL = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.24, 0.04), mat(g.sleeve, { roughness: 0.85 })); slL.position.set(-0.21, -0.31, 0); slL.rotation.z = 0.42; hg.add(slL);
        const slR = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.24, 0.04), mat(g.sleeve, { roughness: 0.85 })); slR.position.set(0.21, -0.31, 0); slR.rotation.z = -0.42; hg.add(slR);
      } else {
        const waist = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.14, 0.045), mat(g.col, { roughness: 0.85 })); waist.position.y = -0.26; hg.add(waist);
        const legL = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.46, 0.042), mat(g.sleeve, { roughness: 0.85 })); legL.position.set(-0.08, -0.52, 0); hg.add(legL);
        const legR = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.46, 0.042), mat(g.sleeve, { roughness: 0.85 })); legR.position.set(0.08, -0.52, 0); hg.add(legR);
      }
      hangerGroups.push(hg);
    });
    regGroup(clothesCarriage);

    const linkRod = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 1, 8), mat(0xE2E8F0, { metalness: 0.85, roughness: 0.2 }));
    linkRod.raycast = () => {};
    scene.add(linkRod);

    // Rain sensor board
    cyl(0.035, 1.25, 5.68, 0, 0.95, 0x3E4552, { metalness: 0.6 });
    box(0.22, 0.18, 0.12, 5.68, 1.1, 0.95, 0x1F2937);
    const rainBoard = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.02, 0.20), mat(0x1E6091, { metalness: 0.5, roughness: 0.25 }));
    rainBoard.position.set(5.68, 1.28, 0.95); rainBoard.rotation.x = 0.45; scene.add(rainBoard); reg(rainBoard);

    createPlant(5.25, 3.92, 4, 1.12, 'palm');
    createPlant(1.55, 0.95, 4, 0.92, 'monstera');
    lamp(1.55, 4.12, 4, 1.35);
    R = 0;

    // Rain particles & storm cloud
    const N = 500, rp = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      rp[i * 3] = 1.1 + Math.random() * 4.8;
      rp[i * 3 + 1] = Math.random() * 6;
      rp[i * 3 + 2] = 0.6 + Math.random() * 3.8;
    }
    const rg = new THREE.BufferGeometry();
    rg.setAttribute('position', new THREE.BufferAttribute(rp, 3));
    const rainMat = new THREE.PointsMaterial({ color: 0x93C5FD, size: 0.09, transparent: true, opacity: 0, depthWrite: false });
    const rain = new THREE.Points(rg, rainMat);
    rain.raycast = () => {};
    rain.frustumCulled = false;
    scene.add(rain);

    const cloudG = new THREE.Group();
    cloudG.position.set(3.5, 6.2, 2.5);
    cloudG.scale.setScalar(0.001);
    scene.add(cloudG);
    [[0, 0, 0, 1.1], [1, 0.15, 0.3, 0.9], [-1, 0.1, -0.2, 0.95], [0.4, 0.45, 0, 0.8], [-0.5, 0.4, 0.3, 0.75]].forEach(([x, y, z, s]) => {
      const m = new THREE.Mesh(new THREE.SphereGeometry(s, 14, 10), new THREE.MeshStandardMaterial({ color: 0x64748B, roughness: 1 }));
      m.position.set(x, y, z); m.raycast = () => {}; cloudG.add(m);
    });

    // Floating 3D room pins
    const pins = {};
    if (pinsEl) {
      pinsEl.innerHTML = '';
      for (const r of [1, 2, 3, 4]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pin3d';
        b.innerHTML = `<b>${r}</b><span>${roomInfo[r].short}</span>`;
        b.addEventListener('click', e => { e.stopPropagation(); onSelectRoom(r); });
        pinsEl.appendChild(b);
        pins[r] = b;
      }
    }
    const pinAnchor = r => { const [x, z] = center(r); return new THREE.Vector3(x, 2.85, z); };

    // Camera orbit & zoom controls
    const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
    const goal = { th: 0.62, ph: 0.98, r: 22, x: 0, y: 0, z: 0 };
    const cam = Object.assign({}, goal);
    let fitR = 22, autoRot = false, hover = 0, active = false, selectedRoom = null;
    let lv = { 1: '', 2: '', 3: '', 4: '' };
    let tgt = { door: false, fan: false, den1: false, den2: false, relay4: false, thu: false, rain: false, gas: false, fire: false };

    function resize() {
      const w = wrap.clientWidth, h = wrap.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      const old = fitR;
      fitR = 22 * Math.max(1, 1.35 / camera.aspect);
      if (selectedRoom == null && Math.abs(goal.r - old) < 0.05) goal.r = fitR;
    }
    new ResizeObserver(resize).observe(wrap);
    resize();

    function focus(r) {
      selectedRoom = r || null;
      if (selectedRoom == null) {
        Object.assign(goal, { x: 0, y: 0, z: 0, r: fitR, ph: Math.max(goal.ph, 0.9) });
      } else {
        const [x, z] = center(selectedRoom);
        Object.assign(goal, { x, y: 0.3, z, r: fitR * 0.54, ph: clamp(goal.ph, 0.75, 1.1) });
      }
    }
    function top() {
      Object.assign(goal, { ph: 0.14, th: 0, r: fitR * 1.02, x: 0, y: 0, z: 0 });
    }

    const pts = new Map();
    let moved = 0, pinch0 = 0;
    const pdist = () => { const a = [...pts.values()]; return Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y); };
    const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();

    function pickRoom(e) {
      const b = canvas.getBoundingClientRect();
      if (!b.width || !b.height) return 0;
      ndc.set(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const hit = ray.intersectObjects(pick, false)[0];
      return hit ? hit.object.userData.room : 0;
    }

    canvas.addEventListener('pointerdown', e => {
      canvas.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      moved = 0;
      if (pts.size === 2) pinch0 = pdist();
    });
    canvas.addEventListener('pointermove', e => {
      if (pts.has(e.pointerId)) {
        const p = pts.get(e.pointerId), dx = e.clientX - p.x, dy = e.clientY - p.y;
        p.x = e.clientX; p.y = e.clientY;
        if (pts.size === 1) {
          goal.th -= dx * 0.0075;
          goal.ph = clamp(goal.ph - dy * 0.006, 0.12, 1.48);
          moved += Math.abs(dx) + Math.abs(dy);
        } else if (pts.size === 2) {
          const d = pdist();
          if (pinch0) goal.r = clamp(goal.r * pinch0 / d, 6, 36);
          pinch0 = d; moved += 10;
        }
      } else {
        hover = pickRoom(e);
        canvas.style.cursor = hover ? 'pointer' : 'grab';
      }
    });
    canvas.addEventListener('pointerup', e => {
      const wasOne = pts.size === 1;
      pts.delete(e.pointerId);
      if (wasOne && moved < 6) {
        const r = pickRoom(e);
        if (r) onSelectRoom(r);
      }
    });
    canvas.addEventListener('pointercancel', e => pts.delete(e.pointerId));
    canvas.addEventListener('pointerleave', () => { hover = 0; });
    canvas.addEventListener('wheel', e => {
      e.preventDefault();
      goal.r = clamp(goal.r * Math.exp(e.deltaY * 0.0011), 6, 36);
    }, { passive: false });
    canvas.addEventListener('dblclick', () => onSelectRoom(null));

    function sync(nextTgt, nextLv, sel, gasLevelCode) {
      tgt = Object.assign({}, tgt, nextTgt);
      lv = nextLv || lv;
      selectedRoom = sel || null;
      for (const r of [1, 2, 3, 4]) {
        if (pins[r]) pins[r].className = 'pin3d ' + (lv[r] || '') + (selectedRoom === r ? ' active' : '');
      }
      airRing.material.color.setHex(gasLevelCode === 'bad' ? 0xEF4444 : gasLevelCode === 'warn' ? 0xF59E0B : 0x10B981);
      fireLed.material.color.setHex(tgt.fire ? 0xEF4444 : 0x34D399);
      gasSensorLed.material.color.setHex(tgt.gas ? 0xEF4444 : 0x34D399);
    }

    // Animation loop (paused automatically when view is inactive)
    const clock = new THREE.Clock();
    let fanSpeed = 0, fanOscTime = 0, doorA = 0, clothesK = 0, cloudS = 0, tt = 0;
    const lerp = (a, b, k) => a + (b - a) * k;
    const glowCol = { bad: 0xEF4444, warn: 0xF59E0B, sel: 0x3B82F6, hov: 0x93C5FD };
    const v3 = new THREE.Vector3(), hornTipWorld = new THREE.Vector3(), sliderPinWorld = new THREE.Vector3();
    const upVec = new THREE.Vector3(0, 1, 0);

    function frame() {
      requestAnimationFrame(frame);
      const dt = Math.min(0.05, clock.getDelta());
      if (!active || !wrap.clientWidth || !wrap.clientHeight) return;

      tt += dt;
      const kk = 1 - Math.exp(-dt * 9);

      if (autoRot && !pts.size) goal.th += dt * 0.28;
      for (const k of ['th', 'ph', 'r', 'x', 'y', 'z']) cam[k] = lerp(cam[k], goal[k], kk);
      camera.position.set(
        cam.x + cam.r * Math.sin(cam.ph) * Math.sin(cam.th),
        cam.y + cam.r * Math.cos(cam.ph),
        cam.z + cam.r * Math.sin(cam.ph) * Math.cos(cam.th)
      );
      camera.lookAt(cam.x, cam.y, cam.z);

      // Wall cutaway
      const hx = camera.position.x, hz = camera.position.z, hl = Math.hypot(hx, hz) || 1;
      for (const w of walls) {
        const facing = (w.n[0] * hx + w.n[1] * hz) / hl > 0.12;
        w.s = lerp(w.s, facing ? 0.13 : 1, 1 - Math.exp(-dt * 8));
        w.m.scale.y = w.s;
        for (const l of w.linked) l.scale.y = w.s;
      }

      // Door
      doorA = lerp(doorA, tgt.door ? Math.PI / 2 * 0.94 : 0, 1 - Math.exp(-dt * 5));
      doorG.rotation.y = doorA;

      // Pedestal Fan (Room 3)
      fanSpeed = lerp(fanSpeed, tgt.fan ? 22 : 0, 1 - Math.exp(-dt * 3.2));
      mainFan.rotor.rotation.z -= dt * fanSpeed;
      if (fanSpeed > 0.4) {
        fanOscTime += dt * (fanSpeed / 22) * 1.6;
        mainFan.headPivot.rotation.y = Math.sin(fanOscTime) * 0.52;
      }

      // Room Lights
      const lightMap = { 1: tgt.den1, 2: tgt.den2, 3: tgt.relay4, 4: tgt.relay4 };
      for (const r of [1, 2, 3, 4]) {
        const isLit = !!lightMap[r];
        bulbMats[r].emissiveIntensity = lerp(bulbMats[r].emissiveIntensity, isLit ? 2.4 : 0, kk);
        roomLights[r].intensity = lerp(roomLights[r].intensity, isLit ? 1.45 : 0, kk);
      }

      // Servo Clothes Rack
      const prevK = clothesK;
      clothesK = lerp(clothesK, tgt.thu ? 1 : 0, 1 - Math.exp(-dt * 3.4));
      const velocityK = (clothesK - prevK) / Math.max(dt, 0.001);
      servoHorn.rotation.z = clothesK * Math.PI;
      pulleyLeft.rotation.y = clothesK * Math.PI * 5;
      pulleyRight.rotation.y = clothesK * Math.PI * 5;
      clothesCarriage.position.x = lerp(4.22, 1.88, clothesK);

      const hornAngle = servoHorn.rotation.z;
      hornTipWorld.set(1.32 + 0.08 + Math.cos(hornAngle) * 0.26, railY + 0.18 + Math.sin(hornAngle) * 0.26, railZ + 0.28);
      sliderPinWorld.set(clothesCarriage.position.x - 0.75, railY + 0.04, railZ + 0.08);
      const rodDist = hornTipWorld.distanceTo(sliderPinWorld);
      linkRod.position.copy(hornTipWorld).lerp(sliderPinWorld, 0.5);
      linkRod.scale.set(1, rodDist, 1);
      linkRod.quaternion.setFromUnitVectors(upVec, sliderPinWorld.clone().sub(hornTipWorld).normalize());

      const windSway = (tgt.rain ? 0.08 : 0.02) * Math.sin(tt * 3.5);
      hangerGroups.forEach((hg, idx) => {
        hg.rotation.z = clamp(-velocityK * 0.22 + windSway * Math.cos(idx), -0.35, 0.35);
      });

      // Rain & Storm Cloud
      rainMat.opacity = lerp(rainMat.opacity, tgt.rain ? 0.85 : 0, kk);
      rain.visible = rainMat.opacity > 0.02;
      cloudS = lerp(cloudS, tgt.rain ? 1 : 0.001, 1 - Math.exp(-dt * 3));
      cloudG.scale.setScalar(Math.max(0.001, cloudS));
      if (rain.visible) {
        const a = rg.attributes.position.array;
        for (let i = 0; i < N; i++) {
          a[i * 3 + 1] -= dt * 9.5;
          if (a[i * 3 + 1] < 0) a[i * 3 + 1] += 6.2;
        }
        rg.attributes.position.needsUpdate = true;
      }

      // Gas Leak Plume (Room 3)
      if (tgt.gas) {
        gasPlumeGroup.visible = true;
        gasPuffs.forEach(p => {
          p.phase = (p.phase + dt * p.speed) % 1;
          const t = p.phase;
          const spread = p.rad * (0.15 + t * 1.35);
          const swirlAng = p.ang + tt * p.swirl + t * 2.5;
          p.sp.position.set(Math.cos(swirlAng) * spread - t * 0.55, t * 1.45, Math.sin(swirlAng) * spread - t * 0.25);
          const sc = p.baseScale * (0.35 + t * 1.65);
          p.sp.scale.set(sc, sc, 1);
          p.sp.material.opacity = Math.sin(t * Math.PI) * 0.46;
        });
        gasLight.intensity = 1.3 + 0.9 * Math.sin(tt * 8);
        gasSensorLed.material.color.setHex(Math.sin(tt * 14) > 0 ? 0xFF2211 : 0x550000);
      } else {
        gasPlumeGroup.visible = false;
        gasLight.intensity = lerp(gasLight.intensity, 0, kk);
      }

      // Fire & Smoke (Room 2)
      if (tgt.fire) {
        fireSystemGroup.visible = true;
        fireParticles.forEach(p => {
          p.phase = (p.phase + dt * p.speed) % 1;
          const t = p.phase;
          const r = p.rad * (p.isSpark ? (1 + t * 0.8) : (1 - t * 0.55));
          const a = p.ang + tt * p.wobble;
          p.sp.position.set(Math.cos(a) * r, t * (p.isSpark ? 1.55 : 1.05), Math.sin(a) * r);
          const sc = p.baseScale * (p.isSpark ? (1 - t * 0.6) : (1.15 - t * 0.65));
          p.sp.scale.set(sc, sc * 1.35, 1);
          p.sp.material.opacity = Math.sin(t * Math.PI) * (p.isSpark ? 0.95 : 0.88);
          if (!p.isSpark) p.sp.material.color.setHSL(Math.max(0, 0.13 - t * 0.12), 1, Math.max(0.45, 0.75 - t * 0.35));
        });
        smokeParticles.forEach(p => {
          p.phase = (p.phase + dt * p.speed) % 1;
          const t = p.phase;
          const r = p.rad * (0.3 + t * 1.4);
          const a = p.ang + tt * 0.8;
          p.sp.position.set(Math.cos(a) * r, 0.45 + t * 1.55, Math.sin(a) * r);
          const sc = p.baseScale * (0.5 + t * 1.55);
          p.sp.scale.set(sc, sc, 1);
          p.sp.material.opacity = Math.sin(t * Math.PI) * 0.52;
        });
        fireLight.intensity = 2.1 + 1.1 * Math.sin(tt * 17) + 0.5 * Math.cos(tt * 29);
      } else {
        fireSystemGroup.visible = false;
        fireLight.intensity = lerp(fireLight.intensity, 0, kk);
      }

      // Room Floor Glow
      for (const r of [1, 2, 3, 4]) {
        let c = 0x3B82F6, o = 0;
        if (lv[r] === 'bad') { c = glowCol.bad; o = 0.22 + 0.14 * Math.sin(tt * 6); }
        else if (lv[r] === 'warn') { c = glowCol.warn; o = 0.16; }
        if (selectedRoom === r) { if (!lv[r]) { c = glowCol.sel; o = 0.28; } else o = Math.max(o, 0.28); }
        else if (hover === r && !lv[r]) { c = glowCol.hov; o = 0.16; }
        glows[r].material.color.setHex(c);
        glows[r].material.opacity = lerp(glows[r].material.opacity, o, kk);
      }

      // Floating Pins Projection
      const w = wrap.clientWidth, h = wrap.clientHeight;
      for (const r of [1, 2, 3, 4]) {
        const el = pins[r];
        if (!el) continue;
        v3.copy(pinAnchor(r)).project(camera);
        if (v3.z > 1) { el.style.display = 'none'; continue; }
        el.style.display = '';
        const x = (v3.x * 0.5 + 0.5) * w, y = (-v3.y * 0.5 + 0.5) * h;
        el.style.transform = `translate3d(${x}px,${y}px,0) translate(-50%,-50%)`;
      }

      renderer.render(scene, camera);
    }
    frame();

    return {
      sync,
      focus,
      top,
      resize,
      setTheme,
      setActive(on) {
        active = !!on;
        if (active) {
          clock.getDelta();
          requestAnimationFrame(resize);
        }
      },
      auto() {
        autoRot = !autoRot;
        return autoRot;
      }
    };
  }

  window.createHouse3D = createHouse3D;
})();
