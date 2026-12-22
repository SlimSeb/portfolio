/**
 * Hero grid room: a box drawn in the site's teal grid, seen from inside, with
 * the crow perched in the middle and a handful of objects standing on plinths
 * that are grid cells pushed out of the floor and walls.
 *
 * This module owns the WebGL side only. The labels, headline and cards are real
 * HTML in HeroRoom.astro; the scene moves the labels, reports clicks through
 * `onPick`, and is told which object is open through `focus()`.
 *
 * One world unit is one grid cell, and everything that touches the grid sits on
 * whole numbers so plinth edges always land on grid lines.
 *
 * Colors come from the --sl-room-* and --sl-canvas-* tokens in global.css.
 */
import {
  AmbientLight,
  BackSide,
  Box3,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  DoubleSide,
  EdgesGeometry,
  Euler,
  ExtrudeGeometry,
  Group,
  LinearSRGBColorSpace,
  MathUtils,
  Matrix4,
  Mesh,
  MeshLambertMaterial,
  MeshStandardMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  Raycaster,
  Scene,
  ShaderMaterial,
  ShadowMaterial,
  Shape,
  SphereGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { ConvexGeometry } from "three/addons/geometries/ConvexGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";

const MODEL_URL = "/models/crow-room.glb";
const FOV = 38;
const TAN = Math.tan(MathUtils.degToRad(FOV / 2));

/* ------------------------------------------------------------
   Layouts. Same objects, three arrangements: the room gets narrower and
   taller as the hero does, so nothing is ever cropped by the screen edge.
   ------------------------------------------------------------ */
type Slot = {
  /** Plinth center on the floor plane. */
  x: number;
  z: number;
  /** Top of the plinth. */
  top: number;
  /** Bottom of the plinth; above 0 it is a shelf pushed out of a wall. */
  from?: number;
  /** Footprint in cells. */
  w?: number;
  d?: number;
  scale?: number;
};
type Layout = {
  width: number;
  height: number;
  back: number;
  /** Half-width that must stay visible at the crow's depth. */
  need: number;
  minDist: number;
  eye: number;
  look: number;
  /** Height, centered on `look`, to fit between the headline and the copy.
      Without it the room fills the hero and the copy sits on its floor. */
  fit?: number;
  slots: Record<string, Slot>;
};

const LAYOUTS: Record<"wide" | "mid" | "tall", Layout> = {
  wide: {
    width: 14,
    height: 7,
    back: -6,
    need: 5.6,
    minDist: 11,
    eye: 3.4,
    look: 2.7,
    slots: {
      crow: { x: 0, z: 0, top: 1, scale: 1.22 },
      simplex: { x: -5, z: -1, top: 1 },
      blog: { x: -4, z: -4, top: 3 },
      stack: { x: 5, z: -1, top: 1 },
      packages: { x: 4, z: -4, top: 2 },
      bot: { x: 6, z: -3, top: 4, from: 3 },
    },
  },
  mid: {
    width: 10,
    height: 8,
    back: -6,
    need: 4.3,
    minDist: 11,
    eye: 4,
    look: 2.6,
    fit: 6.7,
    slots: {
      crow: { x: 0, z: 0, top: 1, scale: 1.1 },
      simplex: { x: -3, z: 1, top: 1 },
      blog: { x: -3, z: -4, top: 4 },
      stack: { x: 3, z: 1, top: 1 },
      packages: { x: 3, z: -3, top: 2 },
      bot: { x: 4, z: -4, top: 5, from: 4 },
    },
  },
  tall: {
    width: 6,
    height: 11,
    back: -5,
    need: 3.25,
    minDist: 12,
    eye: 5,
    look: 2.95,
    fit: 8.3,
    slots: {
      crow: { x: 0, z: 0, top: 2, scale: 0.95 },
      simplex: { x: -2, z: 2, top: 1 },
      blog: { x: -2, z: -4, top: 5 },
      stack: { x: 2, z: 2, top: 1 },
      packages: { x: 2, z: -2, top: 3 },
      bot: { x: 2, z: -4, top: 6, from: 5 },
    },
  },
};

/* ------------------------------------------------------------
   Small helpers
   ------------------------------------------------------------ */
const damp = (a: number, b: number, k: number, dt: number) =>
  dt === Infinity ? b : a + (b - a) * (1 - Math.exp(-k * dt));
const easeOut = (t: number) => 1 - Math.pow(1 - t, 4);
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const clamp01 = (t: number) => Math.min(1, Math.max(0, t));

const segments = (positions: number[], material: LineMaterial) => {
  const geometry = new LineSegmentsGeometry();
  geometry.setPositions(positions);
  return new LineSegments2(geometry, material);
};
const outline = (geometry: BufferGeometry, material: LineMaterial, angle = 12) =>
  segments([...new EdgesGeometry(geometry, angle).attributes.position.array], material);

/** Every unit grid line on a box standing on y = 0, split into rim and inner. */
function boxGrid(w: number, h: number, d: number) {
  const rim: number[] = [];
  const inner: number[] = [];
  const x = w / 2;
  const z = d / 2;
  for (let i = 0; i <= w; i++) {
    const px = i - x;
    const to = i === 0 || i === w ? rim : inner;
    to.push(px, 0, z, px, h, z, px, 0, -z, px, h, -z);
    inner.push(px, h, -z, px, h, z);
  }
  for (let i = 0; i <= d; i++) {
    const pz = i - z;
    inner.push(-x, h, pz, x, h, pz);
    if (i > 0 && i < d) inner.push(x, 0, pz, x, h, pz, -x, 0, pz, -x, h, pz);
  }
  for (let j = 0; j <= h; j++) {
    const to = j === h ? rim : inner;
    to.push(-x, j, z, x, j, z, -x, j, -z, x, j, -z, x, j, -z, x, j, z, -x, j, -z, -x, j, z);
  }
  return { rim, inner };
}

/* ------------------------------------------------------------
   The room itself: one box seen from inside. The shader draws anti-aliased
   grid lines of constant screen width, corner shading, the scatter of filled
   cells from the old isometric scene, and the cells that light up around the
   pointer.
   ------------------------------------------------------------ */
const roomVertex = /* glsl */ `
  varying vec3 vPos;
  varying vec3 vNormalW;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vPos = world.xyz;
    vNormalW = normal;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;
const roomFragment = /* glsl */ `
  uniform vec3 uLine;
  uniform vec3 uDeep;
  uniform vec3 uGlow;
  uniform vec3 uGlowPos;
  uniform float uGlowAmount;
  uniform float uReveal;
  uniform float uLineAlpha;
  uniform float uShade;
  uniform float uCells;
  uniform float uWidth;
  uniform vec3 uMin;
  uniform vec3 uMax;
  varying vec3 vPos;
  varying vec3 vNormalW;

  float hash(vec3 p) {
    p = fract(p * vec3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yxz + 33.33);
    return fract((p.x + p.y) * p.z);
  }
  void over(inout vec4 dst, vec3 rgb, float a) {
    float outA = a + dst.a * (1.0 - a);
    dst.rgb = outA > 0.0 ? (rgb * a + dst.rgb * dst.a * (1.0 - a)) / outA : dst.rgb;
    dst.a = outA;
  }

  void main() {
    vec3 n = abs(vNormalW);
    vec3 axis = step(0.5, n); // 1 on the axis this face looks along

    // Constant-width lines, faded where the cells get smaller than the line.
    vec3 fw = max(fwidth(vPos), vec3(1e-5));
    vec3 g = abs(fract(vPos - 0.5) - 0.5) / fw + axis * 1e3;
    vec3 l = (1.0 - smoothstep(uWidth * 0.5 - 0.5, uWidth * 0.5 + 0.5, g))
      * (1.0 - smoothstep(0.12, 0.5, fw));
    float line = max(l.x, max(l.y, l.z));

    vec3 cell = mix(floor(vPos) + 0.5, vPos, axis);
    vec3 id = mix(floor(vPos), sign(vPos) * 40.0, axis);
    float rnd = hash(id + 7.0);

    // Corner shading: distance to the nearest room edge on this face.
    vec3 e = min(vPos - uMin, uMax - vPos) + axis * 1e3;
    float corner = exp(-min(e.x, min(e.y, e.z)) * 0.75);
    float facing = axis.y * (vNormalW.y > 0.0 ? 0.0 : 0.55) + axis.x * 0.8 + axis.z * 0.3;

    vec4 c = vec4(uDeep, 0.0);
    over(c, uDeep, uShade * (corner + facing * 0.55));

    float dist = length(vPos - vec3(0.0, 0.5, 0.0));
    float shown = 1.0 - smoothstep(uReveal - 4.0, uReveal, dist);
    float front = smoothstep(uReveal - 5.0, uReveal - 2.0, dist) * shown;

    float fill = step(0.955, rnd) * uCells * (0.55 + 0.45 * hash(id + 21.0));
    float d = distance(cell, uGlowPos);
    float lit = exp(-d * d * 0.42) * uGlowAmount * (0.55 + 0.45 * rnd);
    over(c, uDeep, fill * shown);
    over(c, uGlow, clamp(lit + front * 0.25 * step(0.6, rnd), 0.0, 0.85));
    over(c, uLine, line * shown * (uLineAlpha + front * 0.4 + lit * 0.4));

    gl_FragColor = c;
  }
`;

/**
 * Light every panel of the crow as one flat facet. Each panel is its own
 * island of triangles with slightly uneven authored normals, which show up as
 * smudges under a directional light; averaging them per island removes that.
 */
function facet(geometry: BufferGeometry) {
  const index = geometry.index;
  if (!index) return;
  const pos = geometry.attributes.position;
  const parent = Array.from({ length: pos.count }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  for (let t = 0; t < index.count; t += 3) {
    const a = find(index.getX(t));
    parent[find(index.getX(t + 1))] = a;
    parent[find(index.getX(t + 2))] = a;
  }
  const sums = new Map<number, Vector3>();
  const [a, b, c] = [new Vector3(), new Vector3(), new Vector3()];
  for (let t = 0; t < index.count; t += 3) {
    a.fromBufferAttribute(pos, index.getX(t));
    b.fromBufferAttribute(pos, index.getX(t + 1)).sub(a);
    c.fromBufferAttribute(pos, index.getX(t + 2)).sub(a);
    const root = find(index.getX(t));
    if (!sums.has(root)) sums.set(root, new Vector3());
    sums.get(root)!.add(b.cross(c)); // cross length weights by area
  }
  sums.forEach((n) => n.normalize());
  const normal = geometry.attributes.normal;
  for (let i = 0; i < pos.count; i++) {
    const n = sums.get(find(i));
    if (n) normal.setXYZ(i, n.x, n.y, n.z);
  }
}

/* ------------------------------------------------------------
   Head turn. The model is one static mesh, so the head is posed by moving its
   vertices. The outline nodes form two rings, one at the base of the neck and
   one under the head: everything above the upper ring turns rigidly, everything
   below the lower one stays put, and the neck panels are stretched straight
   between the two. The outline tubes only have vertices at their ends, so the
   panels have to stay straight too or the lines would sink into them.

   All numbers here are measured from crow-room.glb, in its own units.
   ------------------------------------------------------------ */
const NECK = new Vector3(-0.84, 1.9, 0);
const RING_LOW = 1.96; // height of each ring along upNeck()
const RING_HIGH = 2.34;
const upNeck = (x: number, y: number) => -0.52 * x + 0.853 * y;

function headPoser(meshes: Mesh[]) {
  const parts = meshes.map((mesh) => {
    const position = mesh.geometry.attributes.position as BufferAttribute;
    const normal = mesh.geometry.attributes.normal as BufferAttribute;
    const index: number[] = [];
    const weight: number[] = [];
    const low: number[] = []; // where the neck line through the vertex meets each ring
    const high: number[] = [];
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i);
      const y = position.getY(i);
      const z = position.getZ(i);
      const t = clamp01((upNeck(x, y) - RING_LOW) / (RING_HIGH - RING_LOW));
      if (t === 0) continue;
      index.push(i);
      weight.push(t);
      // The neck leans back at the nape and stands upright at the throat, and
      // is half as wide at the top.
      const s = clamp01((x + 1.19) / 0.6);
      const ux = MathUtils.lerp(-0.05, -0.24, s);
      const uy = MathUtils.lerp(0.48, 0.38, s);
      const zLow = z / (1 - 0.5 * t);
      low.push(x - t * ux, y - t * uy, zLow);
      if (t === 1) high.push(x - NECK.x, y - NECK.y, z - NECK.z);
      else high.push(x + (1 - t) * ux - NECK.x, y + (1 - t) * uy - NECK.y, zLow * 0.5 - NECK.z);
    }
    return { position, normal, index, weight, low, high, baseNor: Float32Array.from(normal.array) };
  });

  const turn = new Matrix4();
  const euler = new Euler();
  const v = new Vector3();
  const n = new Vector3();
  return (yaw: number, pitch: number, roll: number) => {
    turn.makeRotationFromEuler(euler.set(roll, yaw, pitch, "YZX"));
    for (const { position, normal, index, weight, low, high, baseNor } of parts) {
      for (let k = 0; k < index.length; k++) {
        const i = index[k];
        const w = weight[k];
        v.fromArray(high, k * 3).applyMatrix4(turn).add(NECK);
        position.setXYZ(
          i,
          low[k * 3] + (v.x - low[k * 3]) * w,
          low[k * 3 + 1] + (v.y - low[k * 3 + 1]) * w,
          low[k * 3 + 2] + (v.z - low[k * 3 + 2]) * w,
        );
        n.fromArray(baseNor, i * 3);
        v.copy(n).applyMatrix4(turn);
        n.lerp(v, w).normalize();
        normal.setXYZ(i, n.x, n.y, n.z);
      }
      position.needsUpdate = true;
      normal.needsUpdate = true;
    }
  };
}

/* ------------------------------------------------------------
   Objects. Each builder returns a group standing on y = 0, about one cell
   tall, plus an optional `open(t)` for its own hover movement.
   ------------------------------------------------------------ */
type Prop = { group: Group; open?: (t: number) => void };
type Paint = { face: MeshLambertMaterial; ink: LineMaterial; accent: LineMaterial; mark: MeshLambertMaterial };

const solid = (geometry: BufferGeometry, paint: Paint) => {
  const group = new Group();
  const mesh = new Mesh(geometry, paint.face);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  group.add(mesh, outline(geometry, paint.ink));
  return group;
};

const BUILD: Record<string, (paint: Paint) => Prop> = {
  // A feasible region with the pivots walked along its edges to the optimum.
  simplex(paint) {
    const c = 0.3;
    const pts = [
      [0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, 0, 1], [0, 1, 1],
      [1, 1, c], [1, c, 1], [c, 1, 1],
    ].filter(([x, y, z]) => x + y + z <= 2 + c + 1e-6);
    const at = (x: number, y: number, z: number) =>
      new Vector3((x - 0.5) * 1.25, y * 1.25, (z - 0.5) * 1.25);
    const group = solid(new ConvexGeometry(pts.map(([x, y, z]) => at(x, y, z))), paint);
    const path = [at(0, 0, 1), at(1, 0, 1), at(1, c, 1), at(c, 1, 1)];
    const out: number[] = [];
    for (let i = 1; i < path.length; i++) out.push(...path[i - 1].toArray(), ...path[i].toArray());
    const route = segments(out, paint.accent);
    route.position.set(0, -0.004, 0.012); // clear of the ink edges it runs along
    group.add(route);
    path.forEach((p, i) => {
      const dot = new Mesh(new SphereGeometry(i === path.length - 1 ? 0.095 : 0.05, 16, 12), paint.mark);
      dot.position.copy(p);
      group.add(dot);
    });
    group.rotation.y = -0.3;
    return { group };
  },

  // An open book leaning toward the visitor.
  blog(paint) {
    const group = new Group();
    const page = new Shape();
    page.moveTo(0, 0);
    page.lineTo(0.78, 0);
    page.lineTo(0.78, 0.08);
    page.lineTo(0.5, 0.19);
    page.lineTo(0.2, 0.2);
    page.lineTo(0, 0.09);
    page.closePath();
    const geometry = new ExtrudeGeometry(page, { depth: 1.05, bevelEnabled: false });
    geometry.translate(0, 0, -0.525);
    const right = solid(geometry, paint);
    const left = solid(geometry.clone().rotateY(Math.PI), paint);
    const text: number[] = [];
    for (let i = 0; i < 5; i++) {
      const z = -0.32 + i * 0.16;
      const end = i === 4 ? 0.36 : 0.5;
      text.push(0.2, 0.206, z, end, 0.206 - ((end - 0.2) / 0.3) * 0.01, z);
      text.push(-0.5, 0.196, z, i === 2 ? -0.34 : -0.2, 0.206, z);
    }
    const lines = segments(text, paint.ink);
    const book = new Group();
    book.add(left, right, lines);
    book.rotation.x = 0.62;
    book.position.y = 0.34;
    group.add(book);
    return {
      group,
      open: (t) => {
        book.rotation.x = 0.62 + t * 0.22;
      },
    };
  },

  // Slabs that spread apart when the stack is pointed at.
  stack(paint) {
    const group = new Group();
    const slabs = [0, 1, 2, 3].map((i) => {
      const slab = solid(new BoxGeometry(1.35, 0.17, 1.05), paint);
      slab.rotation.y = 0.42 + (i % 2 ? 0.09 : -0.05);
      group.add(slab);
      return slab;
    });
    const open = (t: number) =>
      slabs.forEach((s, i) => {
        s.position.y = 0.09 + i * (0.25 + t * 0.12);
      });
    open(0);
    return { group, open };
  },

  // A few taped crates.
  packages(paint) {
    const group = new Group();
    const crate = (s: number, x: number, y: number, z: number, yaw: number) => {
      const box = solid(new BoxGeometry(s, s, s), paint);
      const h = s / 2 + 0.004;
      const t = s * 0.12;
      box.add(
        segments(
          [
            -t, h, -h, -t, h, h, t, h, -h, t, h, h,
            -t, h, h, -t, s * 0.12, h, t, h, h, t, s * 0.12, h,
            -t, s * 0.12, h, t, s * 0.12, h,
          ],
          paint.ink,
        ),
      );
      box.position.set(x, y + s / 2, z);
      box.rotation.y = yaw;
      group.add(box);
      return box;
    };
    crate(0.86, -0.3, 0, 0, 0.3);
    crate(0.56, 0.52, 0, 0.3, -0.35);
    const top = crate(0.5, -0.24, 0.86, 0, -0.2);
    return {
      group,
      open: (t) => {
        top.position.y = 0.86 + 0.25 + t * 0.18;
        top.rotation.y = -0.2 + t * 0.5;
      },
    };
  },

  // A chat bubble with a face: the Showdown bot.
  bot(paint) {
    const s = new Shape();
    const w = 0.74, t = 1.24, b = 0.36, k = 0.14;
    s.moveTo(-w + k, b);
    s.lineTo(-0.36, b);
    s.lineTo(-0.36, 0.06);
    s.lineTo(0.02, b);
    s.lineTo(w - k, b);
    s.lineTo(w, b + k);
    s.lineTo(w, t - k);
    s.lineTo(w - k, t);
    s.lineTo(-w + k, t);
    s.lineTo(-w, t - k);
    s.lineTo(-w, b + k);
    s.closePath();
    const geometry = new ExtrudeGeometry(s, { depth: 0.34, bevelEnabled: false });
    geometry.translate(0, 0, -0.17);
    const group = solid(geometry, paint);
    const eyes = [-0.24, 0.24].map((x) => {
      const eye = new Mesh(new BoxGeometry(0.12, 0.26, 0.05), paint.mark);
      eye.position.set(x, 0.82, 0.18);
      group.add(eye);
      return eye;
    });
    group.rotation.y = -0.45;
    return {
      group,
      open: (v) => eyes.forEach((e) => e.scale.setY(1 - 0.72 * Math.sin(clamp01(v) * Math.PI))),
    };
  },
};

/* ------------------------------------------------------------
   Scene
   ------------------------------------------------------------ */
export type RoomOptions = {
  host: HTMLElement;
  canvas: HTMLCanvasElement;
  /** Label element per item id; the scene positions them over the plinths. */
  tags: Map<string, HTMLElement>;
  /** Element that drifts with the back wall. */
  headline: HTMLElement | null;
  /** Bottom of the headline and top of the copy, in px from the hero's top. */
  freeSpace: () => { top: number; bottom: number };
  /** Space the open card covers, so the camera can frame the object beside it. */
  cardInset: () => { right: number; bottom: number };
  onPick: (id: string) => void;
};

type Item = {
  id: string;
  root: Group;
  base: Mesh;
  grid: Group;
  prop: Group;
  open?: (t: number) => void;
  hit: Mesh;
  paint: Paint | null;
  slot: Slot;
  hover: number;
  rise: number;
  delay: number;
};

export async function createRoom({ host, canvas, tags, headline, freeSpace, cardInset, onPick }: RoomOptions) {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;

  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV, 1, 0.1, 80);

  const ambient = new AmbientLight(0xffffff, Math.PI * 0.8);
  const sun = new DirectionalLight(0xffffff, Math.PI * 0.62);
  sun.position.set(-4.5, 11, 7);
  sun.target.position.set(0, 1, -1);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.radius = 5;
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.02;
  Object.assign(sun.shadow.camera, { left: -9, right: 9, top: 9, bottom: -9, near: 1, far: 30 });
  scene.add(ambient, sun, sun.target);

  /* -- room shell -- */
  const uniforms = {
    uLine: { value: new Color() },
    uDeep: { value: new Color() },
    uGlow: { value: new Color() },
    uGlowPos: { value: new Vector3(0, 0, 0) },
    uGlowAmount: { value: 0 },
    uReveal: { value: reduce ? 60 : 0 },
    uLineAlpha: { value: 0.5 },
    uShade: { value: 0.1 },
    uCells: { value: 0.2 },
    uWidth: { value: 1.2 },
    uMin: { value: new Vector3() },
    uMax: { value: new Vector3() },
  };
  const shell = new Mesh(
    new BoxGeometry(1, 1, 1),
    new ShaderMaterial({
      vertexShader: roomVertex,
      fragmentShader: roomFragment,
      uniforms,
      side: BackSide,
      transparent: true,
      depthWrite: false,
    }),
  );
  shell.renderOrder = -2;
  scene.add(shell);

  const floorShadow = new Mesh(new PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new ShadowMaterial());
  floorShadow.position.y = 0.002;
  floorShadow.receiveShadow = true;
  floorShadow.renderOrder = -1;
  scene.add(floorShadow);

  /* -- shared materials -- */
  const offset = { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 };
  const block = new MeshLambertMaterial(offset);
  const rimLine = new LineMaterial({ linewidth: 1.5 });
  const innerLine = new LineMaterial({ linewidth: 1, transparent: true, opacity: 0.45 });
  const crowSkin = new MeshStandardMaterial({ roughness: 0.55, metalness: 0, side: DoubleSide });
  const crowInk = new MeshLambertMaterial();
  const colors = { object: new Color(), hot: new Color() };

  const readTheme = () => {
    const s = getComputedStyle(document.documentElement);
    const get = (name: string) => s.getPropertyValue(name).trim();
    const num = (name: string, fallback: number) => parseFloat(get(name)) || fallback;
    // The shell writes straight to the sRGB canvas, so its colors skip the
    // linear conversion the lit materials need.
    uniforms.uLine.value.setStyle(`rgb(${get("--sl-canvas-accent-rgb")})`, LinearSRGBColorSpace);
    uniforms.uDeep.value.setStyle(get("--sl-room-shade"), LinearSRGBColorSpace);
    uniforms.uGlow.value.setStyle(get("--sl-room-glow"), LinearSRGBColorSpace);
    uniforms.uLineAlpha.value = num("--sl-room-line-alpha", 0.5);
    uniforms.uShade.value = num("--sl-room-shade-alpha", 0.1);
    uniforms.uCells.value = num("--sl-room-cell-alpha", 0.2);
    ambient.color.setStyle(get("--sl-room-ambient"));
    block.color.setStyle(get("--sl-room-block"));
    rimLine.color.setStyle(get("--sl-room-edge"));
    innerLine.color.setStyle(get("--sl-room-edge"));
    crowSkin.color.setStyle(get("--sl-room-crow"));
    crowInk.color.setStyle(get("--sl-room-crow-line"));
    colors.object.setStyle(get("--sl-room-object"));
    colors.hot.setStyle(get("--sl-room-object-hot"));
    for (const item of items) {
      if (!item.paint) continue;
      item.paint.ink.color.setStyle(get("--sl-room-ink"));
      item.paint.accent.color.setStyle(get("--sl-room-mark"));
      item.paint.mark.color.setStyle(get("--sl-room-mark"));
    }
    (floorShadow.material as ShadowMaterial).color.setStyle(get("--sl-room-shadow"));
    (floorShadow.material as ShadowMaterial).opacity = num("--sl-room-shadow-alpha", 0.2);
  };

  /* -- items -- */
  const items: Item[] = [];
  const addItem = (id: string, prop: Group, paint: Paint | null, open?: (t: number) => void) => {
    const root = new Group();
    const base = new Mesh(new BoxGeometry(1, 1, 1).translate(0, 0.5, 0), block);
    base.castShadow = true;
    base.receiveShadow = true;
    const grid = new Group();
    const hit = new Mesh(new BoxGeometry(1, 1, 1).translate(0, 0.5, 0));
    hit.visible = false; // raycasts still see it
    hit.userData.id = id;
    root.add(base, grid, prop, hit);
    scene.add(root);
    items.push({
      id, root, base, grid, prop, open, hit, paint,
      slot: LAYOUTS.wide.slots[id],
      hover: 0,
      rise: reduce ? 1 : 0,
      delay: 0.25 + items.length * 0.09,
    });
  };

  const gltf = await new GLTFLoader().loadAsync(MODEL_URL);
  const crow = new Group();
  const crowMeshes: Mesh[] = [];
  gltf.scene.traverse((o) => {
    if (!(o instanceof Mesh)) return;
    o.material = /line/i.test(o.name) ? crowInk : crowSkin;
    o.castShadow = true;
    if (o.material === crowSkin) facet(o.geometry);
    crowMeshes.push(o);
  });
  const box = new Box3().setFromObject(gltf.scene);
  // Turn around the feet, not the middle of the bounding box.
  const feet = new Vector3();
  let feetCount = 0;
  const pos = crowMeshes[0].geometry.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    if (pos.getY(i) < 0.2) {
      feet.x += pos.getX(i);
      feetCount++;
    }
  }
  const feetX = feetCount ? feet.x / feetCount : 0;
  gltf.scene.position.set(-feetX, -box.min.y, 0);
  crow.add(gltf.scene);
  const poseHead = headPoser(crowMeshes);
  addItem("crow", crow, null);

  for (const id of tags.keys()) {
    if (!BUILD[id]) continue;
    const paint: Paint = {
      face: new MeshLambertMaterial({ ...offset, side: DoubleSide }),
      ink: new LineMaterial({ linewidth: 1.75 }),
      accent: new LineMaterial({ linewidth: 4 }),
      mark: new MeshLambertMaterial(),
    };
    const { group, open } = BUILD[id](paint);
    addItem(id, group, paint, open);
  }
  const byId = new Map(items.map((i) => [i.id, i]));
  readTheme();

  /* -- layout -- */
  let layout = LAYOUTS.wide;
  let layoutName = "";
  let width = 1;
  let height = 1;
  let dist = 11;
  let restShift = 0; // px the scene is raised to sit between headline and copy
  const wallRest = { x: 0, y: 0 }; // headline anchor on the back wall, at rest
  const basePos = new Vector3();
  const baseLook = new Vector3();

  const tmp = new Vector3();
  const tmp2 = new Vector3();
  const project = (v: Vector3) => {
    v.project(camera);
    return { x: (v.x * 0.5 + 0.5) * width, y: (-v.y * 0.5 + 0.5) * height };
  };

  const place = (item: Item) => {
    const slot = layout.slots[item.id];
    const w = slot.w ?? 2;
    const d = slot.d ?? 2;
    const from = slot.from ?? 0;
    const h = slot.top - from;
    item.slot = slot;
    item.root.position.set(slot.x, from, slot.z);
    item.base.scale.set(w, h, d);
    item.grid.clear();
    const lines = boxGrid(w, h, d);
    item.grid.add(segments(lines.rim, rimLine), segments(lines.inner, innerLine));
    if (item.id === "crow") item.hit.scale.set(3, 3.4, 2.4);
    else item.hit.scale.set(w, h + 1.6, d);
    item.prop.scale.setScalar(slot.scale ?? 1);
  };

  const applyLayout = () => {
    width = Math.max(1, host.clientWidth);
    height = Math.max(1, host.clientHeight);
    const aspect = width / height;
    const name = aspect > 1.35 ? "wide" : aspect > 0.8 ? "mid" : "tall";
    layout = LAYOUTS[name];
    if (name !== layoutName) {
      layoutName = name;
      const depth = 30; // runs well past the camera so no front edge shows
      shell.scale.set(layout.width, layout.height, depth);
      shell.position.set(0, layout.height / 2, layout.back + depth / 2);
      uniforms.uMin.value.set(-layout.width / 2, 0, layout.back);
      uniforms.uMax.value.set(layout.width / 2, layout.height, layout.back + depth);
      floorShadow.scale.set(layout.width, 1, 14);
      floorShadow.position.z = layout.back + 7;
      items.forEach(place);
    }
    dist = Math.max(layout.minDist, layout.need / (TAN * aspect));
    restShift = 0;
    if (layout.fit) {
      const free = freeSpace();
      dist = Math.max(dist, (layout.fit * height) / (2 * TAN * Math.max(120, free.bottom - free.top)));
      restShift = height / 2 - (free.top + free.bottom) / 2;
    }
    basePos.set(0, layout.eye, dist);
    baseLook.set(0, layout.look, 0);
    renderer.setSize(width, height, false);
    uniforms.uWidth.value = 1.15 * renderer.getPixelRatio();
    camera.aspect = aspect;
    camera.position.copy(basePos);
    camera.lookAt(baseLook);
    camera.setViewOffset(width, height, 0, restShift, width, height);
    camera.updateMatrixWorld();
    Object.assign(wallRest, project(tmp.set(0, layout.height - 1.5, layout.back)));
  };

  /* -- state -- */
  const camPos = new Vector3();
  const camLook = new Vector3();
  const goalPos = new Vector3();
  const goalLook = new Vector3();
  const shift = new Vector2(); // screen offset that clears room for the card
  const pointer = new Vector2(); // eased, -1..1
  const pointerGoal = new Vector2();
  const client = { x: 0, y: 0, overScene: false }; // last pointer position, in px
  let pointerInside = false;
  let pointerSeen = -Infinity;
  let hovered: string | null = null;
  let focused: string | null = null;
  let elapsed = 0;

  const head = { yaw: 0, pitch: 0, roll: 0 };
  const headGoal = { yaw: 0, pitch: 0, roll: 0 };
  let nextGlance = 1.5;
  const FACE_LEFT = 0.62;
  const FACE_RIGHT = Math.PI - 0.62;
  let bodyYaw = FACE_LEFT;
  const jump = { from: FACE_LEFT, to: FACE_LEFT, t: 1, height: 0 };

  const raycaster = new Raycaster();
  const roomBox = new Box3();
  const wallPoint = new Vector3();
  const active = () => focused ?? hovered;

  const hop = (to: number, h: number) => {
    if (reduce) {
      bodyYaw = to;
      return;
    }
    jump.from = bodyYaw;
    jump.to = to;
    jump.t = 0;
    jump.height = h;
  };

  /** Head angles that point the beak at a world position. */
  const aim = (target: Vector3) => {
    crow.updateWorldMatrix(true, true);
    const local = gltf.scene.worldToLocal(tmp2.copy(target)).sub(NECK);
    const yaw = Math.atan2(local.z, -local.x);
    return {
      yaw: MathUtils.clamp(yaw, -0.7, 0.7), // past this the beak foreshortens away
      pitch: MathUtils.clamp(-Math.atan2(local.y, Math.hypot(local.x, local.z)), -0.45, 0.5),
    };
  };

  const itemCenter = (item: Item, out: Vector3) =>
    out.set(item.slot.x, item.slot.top + (item.id === "crow" ? 1.4 : 0.6), item.slot.z);

  /** Cast from a client position; returns the item under it and the wall point. */
  const cast = (clientX: number, clientY: number) => {
    const r = canvas.getBoundingClientRect();
    const ndc = new Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObjects(items.map((i) => i.hit), false)[0];
    roomBox.min.copy(uniforms.uMin.value);
    roomBox.max.copy(uniforms.uMax.value);
    raycaster.ray.intersectBox(roomBox, wallPoint);
    return { id: (hit?.object.userData.id as string | undefined) ?? null, ndc };
  };

  const setHover = (id: string | null) => {
    if (id === hovered) return;
    hovered = id;
    tags.forEach((el, key) => el.classList.toggle("is-hot", key === id));
    canvas.style.cursor = id ? "pointer" : "";
    if (id && id !== "crow" && !focused) turnTo(id);
    if (id) nextGlance = 0;
    wake();
  };

  const turnTo = (id: string) => {
    const x = byId.get(id)?.slot.x ?? 0;
    const side = x > 0 ? FACE_RIGHT : FACE_LEFT;
    if (id !== "crow" && Math.abs(jump.to - side) > 0.1) hop(side, 0.32);
  };

  /* -- frame -- */
  const update = (dt: number) => {
    elapsed += dt === Infinity ? 0 : dt;
    let moved = 0;
    const step = (from: number, to: number, k: number) => {
      const next = damp(from, to, k, dt);
      moved += Math.abs(next - from);
      return next;
    };
    const current = active();
    const target = current ? byId.get(current)! : null;

    // Entrance: the grid spreads out from the crow while plinths rise.
    if (uniforms.uReveal.value < 40) {
      uniforms.uReveal.value = reduce ? 60 : easeInOut(clamp01(elapsed / 2.4)) * 40 + 0.001;
      moved += 1;
    }

    // Camera
    const inset = focused ? cardInset() : { right: 0, bottom: restShift * 2 };
    if (focused && target) {
      itemCenter(target, goalLook);
      const close = target.id === "crow" ? 8 : 6;
      goalPos.set(goalLook.x * 0.82, goalLook.y + 1.5, goalLook.z + Math.max(close, (target.id === "crow" ? 2.4 : 1.5) / (TAN * camera.aspect)));
    } else {
      goalPos.copy(basePos);
      goalLook.copy(baseLook);
    }
    pointer.x = step(pointer.x, reduce ? 0 : pointerGoal.x, 4);
    pointer.y = step(pointer.y, reduce ? 0 : pointerGoal.y, 4);
    for (const a of ["x", "y", "z"] as const) {
      camPos[a] = step(camPos[a], goalPos[a], 3.6);
      camLook[a] = step(camLook[a], goalLook[a], 3.6);
    }
    shift.x = step(shift.x, inset.right / 2, 3.6);
    shift.y = step(shift.y, inset.bottom / 2, 3.6);
    camera.position.copy(camPos);
    camera.position.x += pointer.x * (focused ? 0.35 : 0.9);
    camera.position.y += pointer.y * (focused ? 0.15 : 0.4);
    camera.lookAt(camLook);
    camera.setViewOffset(width, height, shift.x, shift.y, width, height);
    camera.updateMatrixWorld();

    // Items
    for (const item of items) {
      const hot = item.id === current ? 1 : 0;
      item.hover = step(item.hover, hot, 9);
      if (item.rise < 1) {
        item.rise = reduce ? 1 : clamp01((elapsed - item.delay) / 1.1);
        moved += 1;
      }
      const r = Math.max(0.001, easeOut(item.rise));
      const h = item.slot.top - (item.slot.from ?? 0);
      item.base.scale.y = h * r;
      item.grid.scale.y = r;
      item.prop.position.y = h * r;
      if (item.paint) {
        item.prop.scale.setScalar((item.slot.scale ?? 1) * r);
        item.prop.position.y += item.hover * 0.16;
        item.paint.face.color.copy(colors.object).lerp(colors.hot, item.hover);
        item.open?.(item.hover);
      }
    }

    // Glow: follows the pointer over the walls, or sits under the active object.
    const lit = target ? true : pointerInside;
    if (target) wallPoint.set(target.slot.x, target.slot.from ?? 0, target.slot.z + 1.5);
    const glow = uniforms.uGlowPos.value;
    for (const a of ["x", "y", "z"] as const) glow[a] = step(glow[a], wallPoint[a], 10);
    uniforms.uGlowAmount.value = step(uniforms.uGlowAmount.value, lit ? 1 : 0, 5);

    // Crow body: hop around to face the side of interest.
    if (jump.t < 1) {
      jump.t = clamp01(jump.t + (dt === Infinity ? 1 : dt / 0.46));
      bodyYaw = MathUtils.lerp(jump.from, jump.to, easeInOut(jump.t));
      crow.position.y += 4 * jump.t * (1 - jump.t) * jump.height;
      nextGlance = Math.min(nextGlance, 0.05);
      moved += 1;
    }
    crow.rotation.y = bodyYaw;

    // Crow head: birds do not track smoothly, they snap between fixations. The
    // goal only changes on a glance, and the glance itself is fast.
    nextGlance -= dt === Infinity ? 0 : dt;
    const watching = target && target.id !== "crow";
    const pointerFresh = pointerInside && elapsed - pointerSeen < 2.5;
    if (nextGlance <= 0) {
      if (watching) {
        Object.assign(headGoal, aim(itemCenter(target, tmp)), { roll: 0.12 });
        nextGlance = 0.5;
      } else if (target || pointerFresh) {
        // Meet the visitor: at the camera for the crow itself, else the pointer.
        const at = target ? camera.position : tmp.copy(wallPoint).lerp(camera.position, 0.35);
        const next = aim(at);
        if (Math.abs(next.yaw - headGoal.yaw) + Math.abs(next.pitch - headGoal.pitch) > 0.16)
          Object.assign(headGoal, next, { roll: target ? 0.32 : (next.yaw > 0 ? 0.1 : -0.1) });
        nextGlance = 0.22;
      } else {
        headGoal.yaw = MathUtils.randFloat(-0.35, 0.6);
        headGoal.pitch = MathUtils.randFloat(-0.12, 0.2);
        headGoal.roll = MathUtils.randFloat(-0.28, 0.28);
        nextGlance = MathUtils.randFloat(1.4, 4);
      }
    }
    const before = moved;
    head.yaw = step(head.yaw, headGoal.yaw, 16);
    head.pitch = step(head.pitch, headGoal.pitch, 16);
    head.roll = step(head.roll, headGoal.roll, 12);
    if (moved - before > 1e-5) poseHead(head.yaw, head.pitch, head.roll);

    return moved;
  };

  const placeLabels = () => {
    for (const item of items) {
      const el = tags.get(item.id);
      if (!el) continue;
      const { x, top, z, d = 2 } = item.slot;
      const p = project(tmp.set(x, top - 0.5, z + d / 2));
      el.style.transform = `translate(-50%, -50%) translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px)`;
      el.classList.toggle("is-in", item.rise > 0.7);
    }
    if (headline) {
      // Drift with the back wall: how far a point on it moved from rest.
      const p = project(tmp.set(0, layout.height - 1.5, layout.back));
      headline.style.setProperty("--drift-x", `${(p.x - wallRest.x).toFixed(1)}px`);
      headline.style.setProperty("--drift-y", `${(p.y - wallRest.y).toFixed(1)}px`);
    }
  };

  let raf = 0;
  let last = 0;
  let visible = false;
  let quiet = 0;
  const draw = () => {
    renderer.render(scene, camera);
    if (!focused) placeLabels();
  };
  const loop = () => {
    raf = requestAnimationFrame(loop);
    const now = performance.now();
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    // Nothing eased this frame: keep the last image and save the GPU.
    quiet = update(dt) > 4e-4 ? 0 : quiet + 1;
    if (quiet >= 3) return;
    draw();
    // The camera drifts under a resting pointer, so check again what it is over.
    if (client.overScene && !focused) setHover(cast(client.x, client.y).id);
  };
  /** Reduced motion has no loop: every change snaps to its end state once. */
  const wake = () => {
    quiet = 0;
    if (reduce) {
      nextGlance = 0;
      update(Infinity);
      draw();
    }
  };

  /* -- input -- */
  host.addEventListener("pointermove", (e) => {
    if (focused) return;
    pointerInside = true;
    pointerSeen = elapsed;
    client.x = e.clientX;
    client.y = e.clientY;
    // Labels report their own hover; touch has none.
    client.overScene = e.pointerType === "mouse" && !(e.target as Element).closest("a, button, dialog");
    const { id, ndc } = cast(client.x, client.y);
    if (e.pointerType === "mouse") pointerGoal.copy(ndc);
    if (client.overScene) setHover(id);
    quiet = 0;
  });
  host.addEventListener("pointerleave", () => {
    pointerInside = false;
    client.overScene = false;
    pointerGoal.set(0, 0);
    if (!focused) setHover(null);
  });
  canvas.addEventListener("click", (e) => {
    const { id } = cast(e.clientX, e.clientY);
    if (id) onPick(id);
  });
  tags.forEach((el, id) => {
    el.addEventListener("pointerenter", () => setHover(id));
    el.addEventListener("pointerleave", () => setHover(null));
    el.addEventListener("focus", () => setHover(id));
    el.addEventListener("blur", () => setHover(null));
  });

  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible && !raf && !reduce) {
      last = performance.now();
      quiet = 0;
      loop();
    } else if (!visible && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }).observe(canvas);
  new ResizeObserver(() => {
    applyLayout();
    if (reduce) wake();
    else {
      quiet = 0;
      update(0);
      draw();
    }
  }).observe(host);
  new MutationObserver(() => {
    readTheme();
    wake();
  }).observe(document.documentElement, { attributeFilter: ["data-theme"] });

  /* -- first frame -- */
  applyLayout();
  camPos.copy(basePos);
  camLook.copy(baseLook);
  shift.y = restShift;
  if (!reduce) camPos.z += 2.5; // settles forward as the room draws itself
  wallPoint.set(0, 0, 1.5);
  update(reduce ? Infinity : 0);
  draw();

  return {
    /** Frame an object for its open card, or null to go back to the room. */
    focus(id: string | null) {
      focused = id;
      hovered = null;
      tags.forEach((el) => el.classList.remove("is-hot"));
      canvas.style.cursor = "";
      nextGlance = 0;
      if (id === "crow") hop(bodyYaw, 0.45);
      else if (id) turnTo(id);
      wake();
    },
    /** The item under a screen position, for clicks that land on the backdrop. */
    pick: (x: number, y: number) => cast(x, y).id,
  };
}
