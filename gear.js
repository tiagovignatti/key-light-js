// Things to wear in the bubble: glasses, a cap and a mustache, in 3D, that follow the
// head. MediaPipe finds the face in each camera frame and three.js draws over it, all
// on the device. app.js loads this file the first time something is put on.
import * as THREE from './vendor/three/three.module.min.js';
import { FaceLandmarker } from './vendor/mediapipe/vision_bundle.mjs';

const at = (path) => new URL(path, import.meta.url).href;

// MediaPipe places the head in centimeters in front of a camera with this vertical
// field of view, in the space of its canonical face: x to the face's left, y up, z out
// of the face, with the origin inside the head, about level with the ears.
const FOV = 63;
const TRACK_SIZE = 512; // Short side, in pixels, of the frame the tracker sees.
const LOST_MS = 400; // Keep things on for this long when the face is missed.

const { DoubleSide, FrontSide, CustomBlending, DstColorFactor, ZeroFactor, AddEquation } = THREE;
// Darkens or tints what's behind, like a filter.
const MULTIPLY = {
  blending: CustomBlending, blendEquation: AddEquation, blendSrc: DstColorFactor, blendDst: ZeroFactor,
  transparent: true, depthWrite: false, toneMapped: false,
};

// Steady "random" numbers, so everything looks the same every time.
function dice(seed) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

/* ---------- Glasses ---------- */

const LENS = { x: 3.3, y: 2.35, w: 2.42, h: 1.95 };
// The front curves back toward the temples.
const wrap = (x) => 5.75 - 0.025 * x * x;

function lensOutline(grow) {
  const points = [];
  for (let i = 0; i < 72; i++) {
    const a = (i / 72) * 2 * Math.PI;
    const [c, s] = [Math.cos(a), Math.sin(a)];
    // A rounded square, a little wider at the top.
    const round = (v) => Math.sign(v) * Math.abs(v) ** (2 / 2.9);
    const x = round(c) * (LENS.w + grow) * (1 + 0.05 * s);
    const y = round(s) * (LENS.h + grow * (s > 0 ? 1.25 : 0.9));
    points.push(new THREE.Vector2(x, y));
  }
  return points;
}

function bend(geometry, offsetX, offsetY, side = 1) {
  const p = geometry.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = (p.getX(i) + offsetX) * side;
    p.setXYZ(i, x, p.getY(i) + offsetY, p.getZ(i) + wrap(x));
  }
  if (side < 0) {
    // Mirrored triangles face the other way: turn them around.
    const index = geometry.index?.array;
    if (index) for (let i = 0; i < index.length; i += 3) [index[i], index[i + 1]] = [index[i + 1], index[i]];
    else {
      for (const name of Object.keys(geometry.attributes)) {
        const { array, itemSize } = geometry.attributes[name];
        for (let v = 0; v < array.length; v += itemSize * 3) {
          for (let k = 0; k < itemSize; k++) [array[v + k], array[v + itemSize + k]] = [array[v + itemSize + k], array[v + k]];
        }
      }
    }
  }
  geometry.computeVertexNormals();
  return geometry;
}

function makeGlasses() {
  const group = new THREE.Group();
  const acetate = new THREE.MeshPhysicalMaterial({
    color: 0x1c100b, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.12,
  });

  const rim = new THREE.Shape(lensOutline(0.27));
  rim.holes.push(new THREE.Path(lensOutline(0).reverse()));
  const extrude = { depth: 0.26, bevelEnabled: true, bevelThickness: 0.09, bevelSize: 0.06, bevelSegments: 3, curveSegments: 12 };
  // Amber, deeper at the top. Blue goes away and the eyes lose their detail.
  const tint = new THREE.ShaderMaterial({
    ...MULTIPLY, side: DoubleSide,
    vertexShader: `varying float v_y;
      void main() { v_y = (position.y - ${LENS.y.toFixed(2)}) / ${LENS.h.toFixed(2)}; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `varying float v_y;
      void main() { gl_FragColor = vec4(mix(vec3(1.0, 0.7, 0.3), vec3(0.94, 0.45, 0.08), smoothstep(-0.9, 0.9, v_y)), 1.0); }`,
  });
  const gloss = new THREE.MeshPhysicalMaterial({
    color: 0xe88a1c, transparent: true, opacity: 0.32, roughness: 0.05, metalness: 0, specularIntensity: 1,
    ior: 1.9, envMapIntensity: 1.1, depthWrite: false, side: DoubleSide,
  });

  for (const side of [1, -1]) {
    group.add(new THREE.Mesh(bend(new THREE.ExtrudeGeometry(rim, extrude), LENS.x, LENS.y, side), acetate));
    // Rings instead of one flat fan, so the lens can bulge a little.
    const outline = lensOutline(0.06);
    const [positions, index] = [[0, 0, 0.3], []];
    const rings = 6;
    for (let r = 1; r <= rings; r++) {
      const k = r / rings;
      for (const { x, y } of outline) positions.push(x * k, y * k, 0.12 + 0.18 * (1 - k * k));
    }
    const n = outline.length;
    for (let i = 0; i < n; i++) index.push(0, 1 + i, 1 + ((i + 1) % n));
    for (let r = 0; r < rings - 1; r++) {
      for (let i = 0; i < n; i++) {
        const [a, b] = [1 + r * n + i, 1 + r * n + ((i + 1) % n)];
        index.push(a, a + n, b, b, a + n, b + n);
      }
    }
    const lens = new THREE.BufferGeometry();
    lens.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    lens.setIndex(index);
    bend(lens, LENS.x, LENS.y, side);
    const [filter, shine] = [new THREE.Mesh(lens, tint), new THREE.Mesh(lens, gloss)];
    filter.renderOrder = 10;
    shine.renderOrder = 11;
    group.add(filter, shine);

    // The temple runs from the corner of the frame to behind the ear.
    const path = new THREE.CatmullRomCurve3([
      new THREE.Vector3(side * 5.75, 3.3, wrap(5.75) + 0.12), new THREE.Vector3(side * 6.9, 3.35, 4),
      new THREE.Vector3(side * 7.7, 3.3, 1.2), new THREE.Vector3(side * 8, 3.2, -2.2), new THREE.Vector3(side * 7.9, 2.4, -3.6),
    ]);
    const bar = new THREE.Shape();
    bar.absellipse(0, 0, 0.3, 0.12, 0, 2 * Math.PI);
    group.add(new THREE.Mesh(new THREE.ExtrudeGeometry(bar, { steps: 28, extrudePath: path, bevelEnabled: false }), acetate));
  }

  const bridge = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.85, 2.85, wrap(0.8) + 0.13), new THREE.Vector3(0, 3.2, wrap(0) + 0.2), new THREE.Vector3(0.85, 2.85, wrap(0.8) + 0.13),
  ]);
  group.add(new THREE.Mesh(new THREE.TubeGeometry(bridge, 16, 0.19, 12), acetate));
  return group;
}

/* ---------- Cap ---------- */

const CROWN = { y: 6.3, z: -2.3, side: 9.1, front: 8.2, back: 9.8, height: 8.6 };
const BRIM_ANGLE = 1.16; // Radians to each side of the front.

// The crown's lower edge at an angle from the front; it dips toward the back.
function crownPoint(angle, up) {
  const [s, c] = [Math.sin(angle), Math.cos(angle)];
  // Upright near the edge, round on top.
  const t = up * Math.PI / 2;
  const r = Math.cos(t) ** 0.72;
  const h = Math.sin(t) ** 1.12;
  const depth = c > 0 ? CROWN.front : CROWN.back;
  return [
    s * CROWN.side * r,
    CROWN.y + h * CROWN.height - (1 - up) * 0.95 * (1 - c),
    CROWN.z + c * depth * r + (c > 0 ? 0.35 * Math.sin(Math.PI * up) * c : 0),
  ];
}

function twill(draw) {
  const canvas = Object.assign(document.createElement('canvas'), { width: 1024, height: 512 });
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 1024, 512);
  const random = dice(7);
  const image = ctx.getImageData(0, 0, 1024, 512);
  for (let y = 0; y < 512; y++) {
    for (let x = 0; x < 1024; x++) {
      const v = 218 + ((x + y) % 4 < 2 ? 18 : -8) + random() * 18;
      const i = (y * 1024 + x) * 4;
      image.data[i] = image.data[i + 1] = image.data[i + 2] = v;
    }
  }
  ctx.putImageData(image, 0, 0);
  draw?.(ctx);
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 8;
  return texture;
}

function gridGeometry(columns, rows, point) {
  const [positions, uvs, index] = [[], [], []];
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= columns; i++) {
      positions.push(...point(i / columns, j / rows));
      uvs.push(i / columns, j / rows);
    }
  }
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) {
      const a = j * (columns + 1) + i;
      index.push(a, a + 1, a + columns + 1, a + 1, a + columns + 2, a + columns + 1);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(index);
  geometry.computeVertexNormals();
  return geometry;
}

function makeCap() {
  const group = new THREE.Group();
  const color = 0x29475c;
  const cloth = (map, more) => new THREE.MeshStandardMaterial({ color, map, bumpMap: map, bumpScale: 1.5, roughness: 0.92, side: DoubleSide, ...more });

  // Six panels, each seam between two rows of stitches, and a stitched band.
  const crownMap = twill((ctx) => {
    for (let k = 0; k <= 6; k++) {
      const x = (k / 6) * 1024;
      ctx.fillStyle = 'rgb(0 0 0 / 0.5)';
      ctx.fillRect(x - 1.5, 0, 3, 512);
      ctx.strokeStyle = 'rgb(255 255 255 / 0.9)';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([7, 5]);
      for (const d of [-9, 9]) {
        ctx.beginPath();
        ctx.moveTo(x + d, 0);
        ctx.lineTo(x + d, 512);
        ctx.stroke();
      }
      // An eyelet in the middle of each panel.
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgb(0 0 0 / 0.75)';
      ctx.beginPath();
      ctx.ellipse(x + 85, 190, 5, 7, 0, 0, 7);
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.ellipse(x + 85, 190, 8, 11, 0, 0, 7);
      ctx.stroke();
    }
    ctx.lineWidth = 1.6;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.moveTo(0, 474);
    ctx.lineTo(1024, 474);
    ctx.stroke();
  });
  // u = 0.5 is the front, so a seam runs down the middle of it, as on most caps.
  const crown = gridGeometry(96, 28, (u, v) => crownPoint((u - 0.5) * 2 * Math.PI, v));
  group.add(new THREE.Mesh(crown, cloth(crownMap)));

  const button = new THREE.Mesh(new THREE.SphereGeometry(0.62, 20, 12), cloth(null));
  button.scale.y = 0.55;
  button.position.set(0, CROWN.y + CROWN.height + 0.08, CROWN.z);
  group.add(button);

  const brimMap = twill((ctx) => {
    ctx.strokeStyle = 'rgb(255 255 255 / 0.85)';
    ctx.lineWidth = 2;
    ctx.setLineDash([9, 6]);
    for (let k = 1; k <= 6; k++) {
      ctx.beginPath();
      ctx.moveTo(0, 512 - k * 78);
      ctx.lineTo(1024, 512 - k * 78);
      ctx.stroke();
    }
  });
  const brimPoint = (a, out, drop) => {
    const angle = a * BRIM_ANGLE;
    const [x, y, z] = crownPoint(angle, 0);
    const reach = Math.sqrt(Math.max(0, 1 - Math.abs(a) ** 2.6));
    return [x * (1 + 0.04 * out * reach), y - drop - out * reach * (0.8 + 0.036 * x * x), z + out * reach * 6.3];
  };
  const thickness = 0.2;
  group.add(new THREE.Mesh(gridGeometry(64, 14, (u, v) => brimPoint(u * 2 - 1, v, 0)), cloth(brimMap)));
  group.add(new THREE.Mesh(gridGeometry(64, 14, (u, v) => brimPoint(u * 2 - 1, v, thickness)), cloth(brimMap, { color: 0x1d3342 })));
  group.add(new THREE.Mesh(gridGeometry(64, 1, (u, v) => brimPoint(u * 2 - 1, 1, v * thickness)), cloth(null)));
  return group;
}

/* ---------- Mustache ---------- */

function makeMustache() {
  const random = dice(41);
  const [positions, normals, colors, index] = [[], [], [], []];
  const SEGMENTS = 5;
  const SIDES = 3;
  const [dark, light] = [new THREE.Color(0x1d0f08), new THREE.Color(0x6b3d1e)];
  const p = new THREE.Vector3();
  const color = new THREE.Color();
  // The skin above the lip curves back toward the cheeks.
  const skin = (x, y) => 5.98 - 0.24 * x * x - 0.06 * (y + 2.6) ** 2;

  for (const side of [-1, 1]) {
    for (let n = 0; n < 1300; n++) {
      // Roots fill a shape that starts under the nose and thins toward the corner.
      const u = random() ** 0.85;
      const x0 = -0.12 + u * 2.95;
      const height = 0.62 * (1 - u ** 1.8) + 0.12;
      const lift = random() * 2 - 1;
      const y0 = -2.72 - 0.5 * u ** 1.6 + lift * height;
      const length = (0.95 + 0.55 * random()) * (1 + 0.35 * u);
      // Hairs fall outward, and the ones near the corner sweep up.
      const angle = -0.62 + 0.5 * u + (random() - 0.5) * 0.35 - lift * 0.12;
      const curl = 0.1 + 0.85 * u ** 2;
      const volume = 0.3 + 0.32 * random() * (1 - 0.4 * u);
      const width = 0.036 + 0.02 * random();
      color.copy(dark).lerp(light, random() ** 2 * 0.8 + (volume - 0.3) * 0.5);

      const base = positions.length / 3;
      let [x, y, turn] = [x0, y0, angle];
      for (let s = 0; s <= SEGMENTS; s++) {
        const k = s / SEGMENTS;
        const z = skin(x, y) + volume * Math.sin(Math.PI * (0.12 + 0.72 * k)) * 0.95;
        const radius = width * (1 - 0.85 * k * k);
        const across = turn + Math.PI / 2;
        for (let e = 0; e < SIDES; e++) {
          const a = (e / SIDES) * 2 * Math.PI + Math.PI / 6;
          p.set(Math.cos(across) * Math.cos(a), Math.sin(across) * Math.cos(a), Math.sin(a));
          positions.push(side * (x + p.x * radius), y + p.y * radius, z + p.z * radius);
          normals.push(side * p.x, p.y, p.z);
          // Darker at the root, where hairs shade each other.
          const shade = 0.45 + 0.55 * k;
          colors.push(color.r * shade, color.g * shade, color.b * shade);
        }
        x += (Math.cos(turn) * length) / SEGMENTS;
        y += (Math.sin(turn) * length) / SEGMENTS;
        turn += curl / SEGMENTS;
      }
      for (let s = 0; s < SEGMENTS; s++) {
        for (let e = 0; e < SIDES; e++) {
          const [a, b] = [base + s * SIDES + e, base + s * SIDES + ((e + 1) % SIDES)];
          // The left half is mirrored, so its triangles go the other way around.
          if (side > 0) index.push(a, b, a + SIDES, b, b + SIDES, a + SIDES);
          else index.push(a, a + SIDES, b, b, a + SIDES, b + SIDES);
        }
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(index);
  const group = new THREE.Group();
  group.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, side: DoubleSide })));
  return group;
}

/* ---------- The head they sit on ---------- */

function faceGeometry({ positions, indices }, push) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  const [p, n] = [geometry.attributes.position, geometry.attributes.normal];
  for (let i = 0; i < p.count; i++) p.setXYZ(i, p.getX(i) + n.getX(i) * push, p.getY(i) + n.getY(i) * push, p.getZ(i) + n.getZ(i) * push);
  return geometry;
}

// Invisible, but hides what goes behind the real head: the far side of the cap, the
// temples, a lens behind the nose.
function makeOccluder(face) {
  const nothing = new THREE.MeshBasicMaterial({ colorWrite: false, side: DoubleSide });
  const group = new THREE.Group();
  const skull = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 24), nothing);
  skull.scale.set(7.3, 8.6, 7.3);
  skull.position.set(0, 4, -3.2);
  group.add(new THREE.Mesh(faceGeometry(face, -0.25), nothing), skull);
  for (const mesh of group.children) mesh.renderOrder = -5;
  return group;
}

// The shade the brim throws on the forehead.
function makeShade(face) {
  return new THREE.Mesh(faceGeometry(face, 0.02), new THREE.ShaderMaterial({
    ...MULTIPLY, side: FrontSide,
    uniforms: { u_amount: { value: 1 } },
    vertexShader: 'varying vec3 v_at; void main() { v_at = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec3 v_at; uniform float u_amount;
      void main() {
        float dark = smoothstep(2.6, 6.8, v_at.y + 0.05 * v_at.x * v_at.x * 0.4) * (1.0 - smoothstep(5.2, 7.4, abs(v_at.x)));
        gl_FragColor = vec4(mix(vec3(1.0), vec3(0.42, 0.38, 0.4), dark * u_amount), 1.0);
      }`,
  }));
}

// A dim room with a big soft light in front, for the reflections.
function makeRoom(renderer) {
  const room = new THREE.Scene();
  const panel = (w, h, x, y, z, light) => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(light, light, light), side: DoubleSide }));
    mesh.position.set(x, y, z);
    mesh.lookAt(0, 0, 0);
    room.add(mesh);
  };
  room.add(new THREE.Mesh(new THREE.SphereGeometry(20, 24, 16), new THREE.MeshBasicMaterial({ color: 0x3a3836, side: THREE.BackSide })));
  panel(7, 9, -5, 5, 10, 9);
  panel(4, 9, 11, 3, 5, 3.5);
  panel(16, 8, 0, 13, 0, 3);
  panel(20, 20, 0, -12, 0, 0.35);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const { texture } = pmrem.fromScene(room, 0.02);
  pmrem.dispose();
  return texture;
}

/* ---------- Following the head ---------- */

// Steady when the head is still, quick when it moves (after the One Euro filter).
function follow(current, target, dt, speed, still, quick) {
  const cutoff = still + quick * speed;
  return current + (target - current) * (1 - Math.exp(-2 * Math.PI * cutoff * dt));
}

// Faces differ from the canonical one, so each piece slides to where its own landmarks are.
const ANCHORS = { glasses: [168, 33, 263, 133, 362], cap: [10, 151, 54, 284], mustache: [164, 2] };

export const PIECES = Object.keys(ANCHORS);

export async function createGear(canvas) {
  const [tracker, face] = await Promise.all([
    FaceLandmarker.createFromOptions({
      wasmLoaderPath: at('vendor/mediapipe/vision_wasm_internal.js'),
      wasmBinaryPath: at('vendor/mediapipe/vision_wasm_internal.wasm'),
    }, {
      // The CPU gives the same answer everywhere; iPhones have had trouble with the GPU.
      baseOptions: { modelAssetPath: at('vendor/mediapipe/face_landmarker.task'), delegate: 'CPU' },
      runningMode: 'VIDEO', numFaces: 1, outputFacialTransformationMatrixes: true,
    }),
    fetch(at('vendor/mediapipe/canonical-face.json')).then((response) => response.json()),
  ]);

  // Every frame is redrawn whole, but a recording may read the canvas in between.
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.toneMapping = THREE.NeutralToneMapping;
  const scene = new THREE.Scene();
  scene.environment = makeRoom(renderer);
  const key = new THREE.DirectionalLight(0xfff4e6, 1.6);
  key.position.set(-5, 12, 16);
  scene.add(key);
  const camera = new THREE.PerspectiveCamera(FOV, 1, 1, 500);

  // The bubble as app.js drew it, effect included, goes behind everything, untouched.
  let backdrop = null;
  const back = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    uniforms: { u_bubble: { value: null } }, depthTest: false, depthWrite: false, toneMapped: false,
    vertexShader: 'varying vec2 v_uv; void main() { v_uv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: 'varying vec2 v_uv; uniform sampler2D u_bubble; void main() { gl_FragColor = vec4(texture2D(u_bubble, v_uv).rgb, 1.0); }',
  }));
  back.frustumCulled = false;
  back.renderOrder = -10;
  scene.add(back);

  const flip = new THREE.Group(); // Mirrors the head when the camera is mirrored.
  const head = new THREE.Group();
  const shade = makeShade(face);
  shade.renderOrder = 1;
  const pieces = { glasses: makeGlasses(), cap: makeCap(), mustache: makeMustache() };
  head.add(makeOccluder(face), shade, ...Object.values(pieces));
  flip.add(head);
  scene.add(flip);

  const frame = document.createElement('canvas');
  const frameCtx = frame.getContext('2d', { alpha: false });
  const meter = Object.assign(document.createElement('canvas'), { width: 8, height: 8 });
  const meterCtx = meter.getContext('2d', { alpha: false, willReadFrequently: true });

  const pose = { seen: -Infinity, position: new THREE.Vector3(), turn: new THREE.Quaternion() };
  const slide = Object.fromEntries(PIECES.map((name) => [name, new THREE.Vector2()]));
  const amount = Object.fromEntries(PIECES.map((name) => [name, 0]));
  const target = { matrix: new THREE.Matrix4(), position: new THREE.Vector3(), turn: new THREE.Quaternion(), scale: new THREE.Vector3() };
  const [point, wanted, inverse] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Quaternion()];
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  let last = 0;
  let metered = -Infinity;
  let stamp = 0;
  let cost = 0;
  let turnOf = 0;

  function track(now, dt) {
    stamp = Math.max(stamp + 1, Math.round(now)); // The tracker wants time to move on.
    const { facialTransformationMatrixes: [found], faceLandmarks: [marks] } = tracker.detectForVideo(frame, stamp);
    if (!found) return;
    target.matrix.fromArray(found.data).decompose(target.position, target.turn, target.scale);

    const fresh = now - pose.seen > LOST_MS;
    pose.seen = now;
    if (fresh) {
      pose.position.copy(target.position);
      pose.turn.copy(target.turn);
    } else {
      const speed = pose.position.distanceTo(target.position) / dt;
      for (const axis of ['x', 'y', 'z']) {
        pose.position[axis] = follow(pose.position[axis], target.position[axis], dt, speed, axis === 'z' ? 1 : 2.5, axis === 'z' ? 0.25 : 1.2);
      }
      const spin = pose.turn.angleTo(target.turn) / dt;
      pose.turn.slerp(target.turn, follow(0, 1, dt, spin, 2, 9));
    }

    const tall = 2 * Math.tan((FOV / 2) * (Math.PI / 180));
    inverse.copy(pose.turn).invert();
    for (const name of PIECES) {
      let [dx, dy] = [0, 0];
      for (const i of ANCHORS[name]) {
        point.fromArray(face.positions, i * 3).applyQuaternion(pose.turn).add(pose.position);
        const depth = -point.z;
        wanted.set((marks[i].x - 0.5) * tall * (frame.width / frame.height) * depth, (0.5 - marks[i].y) * tall * depth, point.z);
        wanted.sub(point).applyQuaternion(inverse);
        dx += wanted.x / ANCHORS[name].length;
        dy += wanted.y / ANCHORS[name].length;
      }
      // The lip moves with speech, so the mustache follows it faster.
      const ease = fresh ? 1 : 1 - Math.exp(-dt * (name === 'mustache' ? 25 : 8));
      slide[name].x += (THREE.MathUtils.clamp(dx, -1.5, 1.5) - slide[name].x) * ease;
      slide[name].y += (THREE.MathUtils.clamp(dy, -1.5, 1.5) - slide[name].y) * ease;
    }
  }

  // Match the brightness of the picture, so nothing glows in a dim room.
  function meterLight(now) {
    if (now - metered < 500) return;
    const first = metered === -Infinity;
    metered = now;
    meterCtx.drawImage(frame, frame.width * 0.2, frame.height * 0.2, frame.width * 0.6, frame.height * 0.6, 0, 0, 8, 8);
    const { data } = meterCtx.getImageData(0, 0, 8, 8);
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    const level = THREE.MathUtils.clamp((sum / 64 / 255) * 2, 0.25, 1.25);
    scene.environmentIntensity += (level - scene.environmentIntensity) * (first ? 1 : 0.3);
    key.intensity = 1.6 * scene.environmentIntensity;
  }

  // Takes a copy of the camera frame for the tracker. Called next to the drawing of
  // the bubble, so that both see the same frame and nothing trails behind the head.
  function look(video) {
    const scale = Math.min(1, TRACK_SIZE / Math.min(video.videoWidth, video.videoHeight));
    const [w, h] = [Math.round(video.videoWidth * scale), Math.round(video.videoHeight * scale)];
    if (frame.width !== w || frame.height !== h) Object.assign(frame, { width: w, height: h });
    frameCtx.drawImage(video, 0, 0, w, h);
  }

  // Draws the bubble in `source` with the pieces in `worn` on top. False if it can't.
  function draw(source, worn, mirrored, now) {
    const dt = Math.min(0.1, Math.max(0.001, (now - last) / 1000));
    last = now;
    // On a slow device, find the face in every other frame, so the video keeps moving.
    turnOf ^= 1;
    if (cost < 28 || turnOf) {
      const began = performance.now();
      track(now, dt);
      cost += (performance.now() - began - cost) * 0.1;
    }
    meterLight(now);

    if (canvas.width !== source.width || canvas.height !== source.height) renderer.setSize(source.width, source.height, false);
    if (!backdrop || backdrop.image !== source || backdrop.userData.size !== source.width) {
      backdrop?.dispose();
      backdrop = new THREE.CanvasTexture(source);
      backdrop.generateMipmaps = false;
      backdrop.minFilter = THREE.LinearFilter;
      backdrop.userData = { size: source.width };
      back.material.uniforms.u_bubble.value = backdrop;
    }
    backdrop.needsUpdate = true;

    // The tracker sees the whole frame, the bubble a square from its middle.
    const { width: w, height: h } = frame;
    const side = Math.min(w, h);
    camera.aspect = w / h;
    camera.setViewOffset(w, h, (w - side) / 2, (h - side) / 2, side, side);

    head.visible = now - pose.seen < LOST_MS;
    head.position.copy(pose.position);
    head.quaternion.copy(pose.turn);
    flip.scale.x = mirrored ? -1 : 1;
    for (const name of PIECES) {
      const on = worn.includes(name) ? 1 : 0;
      amount[name] = calm.matches ? on : THREE.MathUtils.clamp(amount[name] + (on ? dt : -dt) / 0.22, 0, 1);
      const k = 1 - (1 - amount[name]) ** 3;
      const piece = pieces[name];
      piece.visible = k > 0;
      piece.scale.setScalar(0.7 + 0.3 * k);
      // They come on from above, or from the front.
      piece.position.set(slide[name].x, slide[name].y + (1 - k) * (name === 'cap' ? 6 : 2), (1 - k) * 3);
    }
    shade.visible = amount.cap > 0;
    shade.material.uniforms.u_amount.value = amount.cap;
    renderer.render(scene, camera);
    return !renderer.getContext().isContextLost();
  }

  // Whether anything still shows, counting what's on its way off.
  const busy = () => PIECES.some((name) => amount[name] > 0);

  // Compile and upload everything now, not in the middle of a recording.
  Object.assign(frame, { width: 64, height: 64 });
  tracker.detectForVideo(frame, (stamp = 1));
  head.position.z = -40;
  renderer.setSize(64, 64, false);
  back.visible = false;
  renderer.render(scene, camera);
  back.visible = true;

  return { look, draw, busy };
}
