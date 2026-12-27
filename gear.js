// Things to wear in the bubble: glasses and mustaches, in 3D, that follow the head. MediaPipe finds the face in each camera frame and three.js draws over it, all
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

const { DoubleSide, CustomBlending, DstColorFactor, ZeroFactor, AddEquation } = THREE;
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

// Half of the front, in centimeters: where the lens sits, its half width and height, how
// thick the rim is, and how its outline differs from an ellipse.
const BOLD = {
  x: 3.3, y: 2.35, w: 2.42, h: 1.95, rim: 0.27, square: 2.9, taper: 0.05,
  hinge: 3.3, bar: [0.3, 0.12], bridge: [[0.85, 2.85], [0, 3.2]], bridgeSize: 0.19,
  tint: [[1, 0.7, 0.3], [0.94, 0.45, 0.08]], opacity: 0.32,
};
// A round frame in tortoiseshell with a high keyhole bridge and thin gold temples.
const ROUND = {
  x: 3.2, y: 2.3, w: 2.2, h: 2.1, rim: 0.2, square: 2.15, taper: 0.07,
  hinge: 3.35, bar: [0.13, 0.08], bridge: [[1.02, 3.0], [0.62, 3.42], [0, 3.6]], bridgeSize: 0.17, gold: true, shell: true,
  tint: [[1, 0.78, 0.42], [0.96, 0.54, 0.14]], opacity: 0.24,
};
// The front curves back toward the temples.
const wrap = (x) => 5.75 - 0.025 * x * x;

function lensOutline({ w, h, square, taper }, grow) {
  const points = [];
  for (let i = 0; i < 72; i++) {
    const a = (i / 72) * 2 * Math.PI;
    const [c, s] = [Math.cos(a), Math.sin(a)];
    // Between an ellipse (2) and a square, a little wider at the top.
    const round = (v) => Math.sign(v) * Math.abs(v) ** (2 / square);
    const x = round(c) * (w + grow) * (1 + taper * s);
    const y = round(s) * (h + grow * (s > 0 ? 1.25 : 0.9));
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

// Amber and dark brown blotches that run into each other.
function tortoiseshell() {
  const canvas = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
  const ctx = canvas.getContext('2d');
  const random = dice(19);
  ctx.fillStyle = '#7a3d12';
  ctx.fillRect(0, 0, 256, 256);
  ctx.filter = 'blur(3px)'; // Safari before 18 draws them with hard edges, which is fine too.
  for (let i = 0; i < 230; i++) {
    const [x, y, size] = [random() * 256, random() * 256, 7 + random() * 20];
    ctx.fillStyle = ['#1c0b04', '#260f05', '#3a1807', '#b5651d', '#d08a35'][Math.floor(random() * 5)];
    ctx.globalAlpha = 0.45 + 0.4 * random();
    // Again on the other side of each edge, so the pattern repeats without a seam.
    for (const dx of [-256, 0, 256]) {
      for (const dy of [-256, 0, 256]) {
        ctx.beginPath();
        ctx.ellipse(x + dx, y + dy, size, size * 0.45, i, 0, 7);
        ctx.fill();
      }
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(0.3, 0.3); // The shape's coordinates are in centimeters.
  return texture;
}

function makeGlasses(style) {
  const { x: lensX, y: lensY, hinge } = style;
  const group = new THREE.Group();
  const acetate = new THREE.MeshPhysicalMaterial({
    color: style.shell ? 0xffffff : 0x1c100b, map: style.shell ? tortoiseshell() : null,
    roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.12,
  });
  const gold = new THREE.MeshStandardMaterial({ color: 0xc99a4b, metalness: 1, roughness: 0.28 });

  const rim = new THREE.Shape(lensOutline(style, style.rim));
  rim.holes.push(new THREE.Path(lensOutline(style, 0).reverse()));
  const extrude = { depth: 0.26, bevelEnabled: true, bevelThickness: 0.09, bevelSize: 0.06, bevelSegments: 3, curveSegments: 12 };
  // Amber, deeper at the top. Blue goes away and the eyes lose their detail.
  const vec3 = (color) => `vec3(${color.map((v) => v.toFixed(2)).join(', ')})`;
  const tint = new THREE.ShaderMaterial({
    ...MULTIPLY, side: DoubleSide,
    vertexShader: `varying float v_y;
      void main() { v_y = (position.y - ${lensY.toFixed(2)}) / ${style.h.toFixed(2)}; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `varying float v_y;
      void main() { gl_FragColor = vec4(mix(${vec3(style.tint[0])}, ${vec3(style.tint[1])}, smoothstep(-0.9, 0.9, v_y)), 1.0); }`,
  });
  const gloss = new THREE.MeshPhysicalMaterial({
    color: 0xe88a1c, transparent: true, opacity: style.opacity, roughness: 0.05, metalness: 0, specularIntensity: 1,
    ior: 1.9, envMapIntensity: 1.1, depthWrite: false, side: DoubleSide,
  });

  for (const side of [1, -1]) {
    group.add(new THREE.Mesh(bend(new THREE.ExtrudeGeometry(rim, extrude), lensX, lensY, side), acetate));
    // Rings instead of one flat fan, so the lens can bulge a little.
    const outline = lensOutline(style, 0.06);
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
    bend(lens, lensX, lensY, side);
    const [filter, shine] = [new THREE.Mesh(lens, tint), new THREE.Mesh(lens, gloss)];
    filter.renderOrder = 10;
    shine.renderOrder = 11;
    group.add(filter, shine);

    // The temple runs from the corner of the frame to behind the ear.
    const corner = lensX + style.w + 0.05;
    const path = new THREE.CatmullRomCurve3([
      new THREE.Vector3(side * corner, hinge, wrap(corner) + 0.12), new THREE.Vector3(side * 6.9, hinge + 0.05, 4),
      new THREE.Vector3(side * 7.7, 3.3, 1.2), new THREE.Vector3(side * 8, 3.2, -2.2), new THREE.Vector3(side * 7.9, 2.4, -3.6),
    ]);
    const bar = new THREE.Shape();
    bar.absellipse(0, 0, ...style.bar, 0, 2 * Math.PI);
    group.add(new THREE.Mesh(new THREE.ExtrudeGeometry(bar, { steps: 28, extrudePath: path, bevelEnabled: false }), style.gold ? gold : acetate));

    if (style.gold) {
      // The end piece that holds the hinge, with its pin.
      const end = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.4, 6, 12), acetate);
      end.rotation.z = side * 1.35;
      end.position.set(side * (corner + 0.02), hinge, wrap(corner) + 0.13);
      const pin = new THREE.Mesh(new THREE.SphereGeometry(0.085, 12, 8), gold);
      pin.position.set(side * (corner - 0.02), hinge, wrap(corner) + 0.31);
      group.add(end, pin);
    }
  }

  const half = style.bridge.map(([x, y]) => new THREE.Vector3(x, y, wrap(x) + 0.13 + 0.07 * (1 - x)));
  const bridge = new THREE.CatmullRomCurve3([
    ...half.slice(0, -1).map((v) => v.clone().setX(-v.x)), half[half.length - 1], ...half.slice(0, -1).reverse(),
  ]);
  group.add(new THREE.Mesh(new THREE.TubeGeometry(bridge, 24, style.bridgeSize, 12), acetate));
  return group;
}

/* ---------- Mustaches ---------- */

// The skin above the lip curves back toward the cheeks.
const skin = (x, y) => 5.98 - 0.24 * x * x - 0.06 * (y + 2.6) ** 2;

// Hairs as thin tapered tubes, all in one mesh. grow(add) calls add(points, turns, width,
// color) for the right half of the face, and each hair is mirrored to the left.
function hairMesh(segments, grow) {
  const SIDES = 3;
  const [positions, normals, colors, index] = [[], [], [], []];
  const p = new THREE.Vector3();
  for (const side of [-1, 1]) {
    grow((points, turns, width, color) => {
      const base = positions.length / 3;
      points.forEach(([x, y, z], s) => {
        const k = s / segments;
        const radius = width * (1 - 0.85 * k * k);
        const across = turns[s] + Math.PI / 2;
        for (let e = 0; e < SIDES; e++) {
          const a = (e / SIDES) * 2 * Math.PI + Math.PI / 6;
          p.set(Math.cos(across) * Math.cos(a), Math.sin(across) * Math.cos(a), Math.sin(a));
          positions.push(side * (x + p.x * radius), y + p.y * radius, z + p.z * radius);
          normals.push(side * p.x, p.y, p.z);
          // Darker at the root, where hairs shade each other.
          const shade = 0.45 + 0.55 * k;
          colors.push(color.r * shade, color.g * shade, color.b * shade);
        }
      });
      for (let s = 0; s < segments; s++) {
        for (let e = 0; e < SIDES; e++) {
          const [a, b] = [base + s * SIDES + e, base + s * SIDES + ((e + 1) % SIDES)];
          // The left half is mirrored, so its triangles go the other way around.
          if (side > 0) index.push(a, b, a + SIDES, b, b + SIDES, a + SIDES);
          else index.push(a, a + SIDES, b, b, a + SIDES, b + SIDES);
        }
      }
    });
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

// Full and natural.
function makeMustache() {
  const random = dice(41);
  const SEGMENTS = 5;
  const [dark, light, color] = [new THREE.Color(0x1d0f08), new THREE.Color(0x6b3d1e), new THREE.Color()];
  return hairMesh(SEGMENTS, (add) => {
    for (let n = 0; n < 1300; n++) {
      // Roots fill a shape that starts under the nose and thins toward the corner.
      const u = random() ** 0.85;
      const height = 0.62 * (1 - u ** 1.8) + 0.12;
      const lift = random() * 2 - 1;
      let x = -0.12 + u * 2.95;
      let y = -2.72 - 0.5 * u ** 1.6 + lift * height;
      const length = (0.95 + 0.55 * random()) * (1 + 0.35 * u);
      // Hairs fall outward, and the ones near the corner sweep up.
      let turn = -0.62 + 0.5 * u + (random() - 0.5) * 0.35 - lift * 0.12;
      const curl = 0.1 + 0.85 * u ** 2;
      const volume = 0.3 + 0.32 * random() * (1 - 0.4 * u);
      const width = 0.036 + 0.02 * random();
      color.copy(dark).lerp(light, random() ** 2 * 0.8 + (volume - 0.3) * 0.5);
      const [points, turns] = [[], []];
      for (let s = 0; s <= SEGMENTS; s++) {
        points.push([x, y, skin(x, y) + volume * Math.sin(Math.PI * (0.12 + 0.72 * (s / SEGMENTS))) * 0.95]);
        turns.push(turn);
        x += (Math.cos(turn) * length) / SEGMENTS;
        y += (Math.sin(turn) * length) / SEGMENTS;
        turn += curl / SEGMENTS;
      }
      add(points, turns, width, color);
    }
  });
}

// Parted in the middle, combed along one line and waxed into upturned points.
function makeWaxed() {
  const random = dice(77);
  const SEGMENTS = 7;
  const [dark, light, silver, color] = [new THREE.Color(0x1a100b), new THREE.Color(0x4d2f1c), new THREE.Color(0x9a8f84), new THREE.Color()];
  const line = new THREE.CatmullRomCurve3([
    [0.1, -2.5], [0.9, -2.72], [1.9, -3.08], [2.9, -3.2], [3.7, -2.82], [4.05, -2.2],
  ].map(([x, y]) => new THREE.Vector3(x, y, 0)));
  const [on, along] = [new THREE.Vector3(), new THREE.Vector3()];
  return hairMesh(SEGMENTS, (add) => {
    for (let n = 0; n < 1100; n++) {
      const start = random() ** 1.25 * 0.72;
      const length = 0.2 + 0.2 * random() + 0.08 * start;
      const lane = random() * 2 - 1; // Which side of the line this hair keeps to.
      const lift = random();
      const gray = random() < 0.07;
      color.copy(dark).lerp(gray ? silver : light, gray ? 0.6 : random() ** 1.6);
      const [points, turns] = [[], []];
      for (let s = 0; s <= SEGMENTS; s++) {
        const t = Math.min(1, start + (length * s) / SEGMENTS);
        line.getPoint(t, on);
        line.getTangent(t, along);
        // Fullest a third of the way, then narrowing to the point.
        const body = 0.5 * Math.sin(Math.PI * Math.min(1, 0.2 + t * 0.9)) ** 0.9 * (1 - t) ** 0.35 + 0.035;
        const [x, y] = [on.x - along.y * lane * body, on.y + along.x * lane * body];
        const round = Math.sqrt(Math.max(0, 1 - lane * lane));
        // The points stand clear of the cheek.
        points.push([x, y, skin(Math.min(x, 2.7), y) + 0.12 + body * round * (0.55 + 0.55 * lift) + Math.max(0, x - 2.7) * -0.25]);
        turns.push(Math.atan2(along.y, along.x));
      }
      add(points, turns, 0.034 + 0.016 * random(), color);
    }
  });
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

// Invisible, but hides what goes behind the real head: the temples, or a lens behind
// the nose.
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
const EYES = [168, 33, 263, 133, 362];
const LIP = [164, 2];
const ANCHORS = { glasses: EYES, round: EYES, mustache: LIP, waxed: LIP };

export const PIECES = Object.keys(ANCHORS);

export async function createGear(canvas) {
  const trackerCanvas = document.createElement('canvas');
  const [tracker, face] = await Promise.all([
    FaceLandmarker.createFromOptions({
      wasmLoaderPath: at('vendor/mediapipe/vision_wasm_internal.js'),
      wasmBinaryPath: at('vendor/mediapipe/vision_wasm_internal.wasm'),
    }, {
      // The CPU gives the same answer everywhere; iPhones have had trouble with the GPU.
      baseOptions: { modelAssetPath: at('vendor/mediapipe/face_landmarker.task'), delegate: 'CPU' },
      canvas: trackerCanvas, runningMode: 'VIDEO', numFaces: 1, outputFacialTransformationMatrixes: true,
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
  const pieces = { glasses: makeGlasses(BOLD), round: makeGlasses(ROUND), mustache: makeMustache(), waxed: makeWaxed() };
  head.add(makeOccluder(face), ...Object.values(pieces));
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
      const ease = fresh ? 1 : 1 - Math.exp(-dt * (ANCHORS[name] === LIP ? 25 : 8));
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
  function draw(source, worn, mirrored, now, limit) {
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

    const size = Math.min(source.width, limit);
    if (canvas.width !== size) renderer.setSize(size, size, false);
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
      // They come on from the front.
      piece.position.set(slide[name].x, slide[name].y + (1 - k) * 2, (1 - k) * 3);
    }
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

  // Gives everything back now, instead of whenever the browser gets to it.
  function close() {
    tracker.close();
    backdrop?.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    trackerCanvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
    for (const used of [frame, meter]) used.width = used.height = 0;
  }

  return { look, draw, busy, close };
}
