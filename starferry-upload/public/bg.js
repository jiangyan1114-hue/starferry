// Cinematic three.js backdrop for the relay-station sign-in page.
// Night-side planet with city lights + atmosphere, relay arcs carrying light pulses, nebula, stars,
// bokeh dust, and a film pipeline: HDR bloom -> ACES tone mapping -> grain / aberration / vignette / letterbox.
// Decorative only: the forms stay plain HTML and work without WebGL.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

const canvas = document.getElementById('bg');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
} catch (e) {
  canvas.remove();
  document.documentElement.classList.add('no-webgl');
  throw e;
}
let pixelRatio = Math.min(window.devicePixelRatio, 2);
renderer.setPixelRatio(pixelRatio);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 2000);

const R = 10; // planet radius
const SUN = new THREE.Vector3(-0.9, 0.35, -0.55).normalize();

// ---------- shared GLSL ----------
const NOISE = /* glsl */ `
vec3 mod289(vec3 x){return x-floor(x*(1./289.))*289.;}
vec4 mod289(vec4 x){return x-floor(x*(1./289.))*289.;}
vec4 permute(vec4 x){return mod289(((x*34.)+1.)*x);}
vec4 taylorInvSqrt(vec4 r){return 1.79284291400159-0.85373472095314*r;}
float snoise(vec3 v){
  const vec2 C=vec2(1./6.,1./3.); const vec4 D=vec4(0.,.5,1.,2.);
  vec3 i=floor(v+dot(v,C.yyy)); vec3 x0=v-i+dot(i,C.xxx);
  vec3 g=step(x0.yzx,x0.xyz); vec3 l=1.-g; vec3 i1=min(g.xyz,l.zxy); vec3 i2=max(g.xyz,l.zxy);
  vec3 x1=x0-i1+C.xxx; vec3 x2=x0-i2+C.yyy; vec3 x3=x0-D.yyy;
  i=mod289(i);
  vec4 p=permute(permute(permute(i.z+vec4(0.,i1.z,i2.z,1.))+i.y+vec4(0.,i1.y,i2.y,1.))+i.x+vec4(0.,i1.x,i2.x,1.));
  float n_=.142857142857; vec3 ns=n_*D.wyz-D.xzx;
  vec4 j=p-49.*floor(p*ns.z*ns.z); vec4 x_=floor(j*ns.z); vec4 y_=floor(j-7.*x_);
  vec4 x=x_*ns.x+ns.yyyy; vec4 y=y_*ns.x+ns.yyyy; vec4 h=1.-abs(x)-abs(y);
  vec4 b0=vec4(x.xy,y.xy); vec4 b1=vec4(x.zw,y.zw);
  vec4 s0=floor(b0)*2.+1.; vec4 s1=floor(b1)*2.+1.; vec4 sh=-step(h,vec4(0.));
  vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy; vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
  vec3 p0=vec3(a0.xy,h.x); vec3 p1=vec3(a0.zw,h.y); vec3 p2=vec3(a1.xy,h.z); vec3 p3=vec3(a1.zw,h.w);
  vec4 norm=taylorInvSqrt(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));
  p0*=norm.x; p1*=norm.y; p2*=norm.z; p3*=norm.w;
  vec4 m=max(.6-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.); m=m*m;
  return 42.*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
}
float hash21(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
`;

const world = new THREE.Group(); // everything that spins with the planet
scene.add(world);

// ---------- nebula backdrop ----------
{
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    vertexShader: `varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: NOISE + /* glsl */ `
      varying vec3 vDir;
      float fbm3(vec3 p){ float s=0., a=.5; for(int i=0;i<3;i++){ s+=a*snoise(p); p*=2.03; a*=.5; } return s; }
      void main(){
        vec3 d = normalize(vDir);
        float n1 = fbm3(d*2.1);
        float n2 = fbm3(d*4.3 + 7.1);
        float band = exp(-pow(dot(d, normalize(vec3(.35,1.,.15)))*3.4, 2.));
        vec3 col = vec3(.003,.004,.012);
        col += vec3(.16,.08,.42) * smoothstep(-.1,.9,n1) * .12;
        col += vec3(.02,.20,.30) * smoothstep(.1,1.,n2) * .08;
        col += vec3(.30,.26,.55) * band * smoothstep(-.4,.9,n2) * .06;
        gl_FragColor = vec4(col,1.);
      }`,
  });
  scene.add(new THREE.Mesh(new THREE.SphereGeometry(900, 48, 32), mat));
}

// ---------- star field ----------
const pointUniforms = { uTime: { value: 0 }, uPixel: { value: pixelRatio } };
{
  const N = 7000;
  const pos = new Float32Array(N * 3);
  const size = new Float32Array(N);
  const seed = new Float32Array(N);
  const tint = new Float32Array(N * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < N; i++) {
    v.randomDirection().multiplyScalar(320 + Math.random() * 480);
    pos.set([v.x, v.y, v.z], i * 3);
    const big = Math.random() < 0.03;
    size[i] = big ? 2.6 + Math.random() * 2.2 : 0.7 + Math.pow(Math.random(), 3) * 1.8;
    seed[i] = Math.random();
    const t = Math.random();
    const c = t < 0.25 ? [1.0, 0.82, 0.68] : t < 0.55 ? [0.72, 0.8, 1.0] : [1, 1, 1];
    const b = big ? 3.0 : 0.6 + Math.random() * 1.2; // HDR so bright stars bloom
    tint.set([c[0] * b, c[1] * b, c[2] * b], i * 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('size', new THREE.BufferAttribute(size, 1));
  g.setAttribute('seed', new THREE.BufferAttribute(seed, 1));
  g.setAttribute('tint', new THREE.BufferAttribute(tint, 3));
  scene.add(new THREE.Points(g, new THREE.ShaderMaterial({
    uniforms: pointUniforms,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute float size; attribute float seed; attribute vec3 tint;
      uniform float uTime; uniform float uPixel; varying vec3 vCol;
      void main(){
        float tw = .65 + .35*sin(uTime*(.6+seed*2.4) + seed*60.);
        vCol = tint * tw;
        gl_PointSize = size * uPixel;
        gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.);
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vCol;
      void main(){ float d = length(gl_PointCoord-.5); float a = smoothstep(.5,0.,d); gl_FragColor = vec4(vCol*a*a, a); }`,
  })));
}

// ---------- planet ----------
const planetUniforms = { uSun: { value: SUN }, uTime: { value: 0 } };
const planet = new THREE.Mesh(
  new THREE.SphereGeometry(R, 160, 120),
  new THREE.ShaderMaterial({
    uniforms: planetUniforms,
    vertexShader: /* glsl */ `
      varying vec3 vObj; varying vec3 vN; varying vec3 vView;
      void main(){
        vObj = position;
        vec4 wp = modelMatrix*vec4(position,1.);
        vN = normalize(mat3(modelMatrix)*normal);
        vView = normalize(cameraPosition - wp.xyz);
        gl_Position = projectionMatrix*viewMatrix*wp;
      }`,
    fragmentShader: NOISE + /* glsl */ `
      uniform vec3 uSun; varying vec3 vObj; varying vec3 vN; varying vec3 vView;
      float fbm(vec3 p){ float s=0., a=.5; for(int i=0;i<5;i++){ s+=a*snoise(p); p*=2.02; a*=.5; } return s; }
      void main(){
        vec3 n = normalize(vN);
        vec3 p = normalize(vObj);
        float land = fbm(p*1.7);
        float landMask = smoothstep(.0, .14, land);
        float lat = asin(clamp(p.y,-1.,1.)); float lon = atan(p.z, p.x);
        vec2 uv = vec2(lon/6.2831853+.5, lat/3.1415927+.5);

        // city lights: sparse cells on land, denser in "metro" noise blobs
        vec2 grid = uv*vec2(420.,210.);
        vec2 cell = floor(grid); vec2 f = fract(grid)-.5;
        float metro = smoothstep(.05,.55, fbm(p*5.5+3.)+.25);
        float dens = landMask * (.03 + .28*metro);
        float lit = step(1.-dens, hash21(cell));
        float city = lit * smoothstep(.32,.0,length(f)) * (.35 + hash21(cell+7.));

        float sunD = dot(n, uSun);
        float night = smoothstep(.12, -.3, sunD);

        vec3 ocean = vec3(.006,.010,.024);
        vec3 ground = vec3(.016,.020,.034);
        vec3 col = mix(ocean, ground, landMask);
        // daylight crescent with cool scattering
        float day = max(sunD, 0.);
        col += mix(vec3(.02,.05,.12), vec3(.05,.07,.10), landMask) * day * 2.2;
        // warm sodium city lights, HDR for bloom
        col += vec3(1.0,.58,.26) * city * night * 1.9;
        // faint lat/long survey grid
        vec2 gs = uv*vec2(36.,18.);
        vec2 gw = fwidth(gs);
        vec2 gl = abs(fract(gs-.5)-.5)/max(gw, vec2(1e-4));
        float line = 1. - min(min(gl.x,gl.y), 1.);
        col += vec3(.25,.35,1.) * line * .05 * (1.-day);
        // rim light (atmosphere seen through the limb)
        float rim = pow(1. - max(dot(n, vView), 0.), 3.2);
        col += vec3(.20,.36,1.) * rim * (.06 + .9*pow(smoothstep(-.4,.8,sunD), 1.5));
        gl_FragColor = vec4(col, 1.);
      }`,
  })
);
world.add(planet);

// ---------- atmosphere halo ----------
const ATM = 1.2;
scene.add(new THREE.Mesh(
  new THREE.SphereGeometry(R * ATM, 96, 64),
  new THREE.ShaderMaterial({
    uniforms: { uSun: { value: SUN }, uLimb: { value: Math.sqrt(1 - 1 / (ATM * ATM)) } },
    side: THREE.BackSide, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      varying vec3 vN; varying vec3 vView;
      void main(){
        vec4 wp = modelMatrix*vec4(position,1.);
        vN = normalize(mat3(modelMatrix)*normal);
        vView = normalize(cameraPosition - wp.xyz);
        gl_Position = projectionMatrix*viewMatrix*wp;
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uSun; uniform float uLimb; varying vec3 vN; varying vec3 vView;
      void main(){
        float s = -dot(normalize(vN), vView);           // 0 at halo edge, ~uLimb at planet limb
        float g = pow(clamp(s/uLimb, 0., 1.), 3.);
        float lit = .12 + 1.1*pow(smoothstep(-.5, .9, dot(normalize(vN), uSun)), 1.5);
        vec3 col = mix(vec3(.12,.24,.9), vec3(.45,.65,1.), smoothstep(.6,1.,g)) * g * lit * .55;
        gl_FragColor = vec4(col, 1.);
      }`,
  })
));

// ---------- relay network: nodes + great-circle arcs ----------
const NODE_COUNT = 170;
const dirs = [];
for (let i = 0; i < NODE_COUNT; i++) {
  const y = 1 - (i / (NODE_COUNT - 1)) * 2;
  const r = Math.sqrt(1 - y * y);
  const th = Math.PI * (3 - Math.sqrt(5)) * i + (Math.random() - 0.5) * 0.25;
  dirs.push(new THREE.Vector3(Math.cos(th) * r, y + (Math.random() - 0.5) * 0.04, Math.sin(th) * r).normalize());
}

const arcs = [];
const seen = new Set();
function addArc(i, j) {
  const key = i < j ? i + '-' + j : j + '-' + i;
  if (i === j || seen.has(key)) return;
  seen.add(key);
  const angle = dirs[i].angleTo(dirs[j]);
  arcs.push({
    i, j, angle,
    lift: 0.025 + angle * 0.2,
    seed: Math.random(),
    rate: 1 / (2.5 + Math.random() * 5.5),
    live: Math.random() < 0.6 || angle > 0.8 ? 1 : 0,
    last: 0,
  });
}
dirs.forEach((a, i) => {
  dirs.map((b, j) => ({ j, d: a.angleTo(b) })).sort((p, q) => p.d - q.d).slice(1, 3).forEach(({ j }) => addArc(i, j));
});
for (let k = 0; k < 28; k++) {
  const i = Math.floor(Math.random() * NODE_COUNT);
  const j = Math.floor(Math.random() * NODE_COUNT);
  if (dirs[i].angleTo(dirs[j]) > 0.9) addArc(i, j);
}

const tmpA = new THREE.Vector3();
function arcPoint(arc, t, out) {
  const a = dirs[arc.i];
  const b = dirs[arc.j];
  const s = Math.sin(arc.angle) || 1e-4;
  out.copy(a).multiplyScalar(Math.sin((1 - t) * arc.angle) / s).addScaledVector(b, Math.sin(t * arc.angle) / s);
  return out.multiplyScalar(R * (1.006 + arc.lift * Math.sin(Math.PI * t)));
}

const SEG = 48;
{
  const n = arcs.length * SEG * 2;
  const pos = new Float32Array(n * 3);
  const prog = new Float32Array(n);
  const seed = new Float32Array(n);
  const rate = new Float32Array(n);
  const live = new Float32Array(n);
  let k = 0;
  for (const arc of arcs) {
    for (let s = 0; s < SEG; s++) {
      for (const t of [s / SEG, (s + 1) / SEG]) {
        arcPoint(arc, t, tmpA);
        pos.set([tmpA.x, tmpA.y, tmpA.z], k * 3);
        prog[k] = t; seed[k] = arc.seed; rate[k] = arc.rate; live[k] = arc.live;
        k++;
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('prog', new THREE.BufferAttribute(prog, 1));
  g.setAttribute('seed', new THREE.BufferAttribute(seed, 1));
  g.setAttribute('rate', new THREE.BufferAttribute(rate, 1));
  g.setAttribute('live', new THREE.BufferAttribute(live, 1));
  world.add(new THREE.LineSegments(g, new THREE.ShaderMaterial({
    uniforms: { uSim: { value: 0 }, uBoost: { value: 0 } },
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute float prog; attribute float seed; attribute float rate; attribute float live;
      varying float vProg; varying float vSeed; varying float vRate; varying float vLive;
      void main(){ vProg=prog; vSeed=seed; vRate=rate; vLive=live; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: /* glsl */ `
      uniform float uSim; uniform float uBoost;
      varying float vProg; varying float vSeed; varying float vRate; varying float vLive;
      void main(){
        float head = fract(uSim*vRate + vSeed);
        float x = fract(head - vProg);              // distance behind the pulse head
        float trail = vLive * exp(-x*9.) * step(x, .6);
        float ends = smoothstep(0.,.04,vProg) * smoothstep(1.,.96,vProg);
        vec3 base = vec3(.20,.32,.95) * (.10 + .25*uBoost);
        vec3 pulse = mix(vec3(.35,.55,1.), vec3(.85,.95,1.), exp(-x*30.)) * trail * (1.8 + 2.*uBoost);
        gl_FragColor = vec4((base + pulse) * ends, 1.);
      }`,
  })));
}

// Nodes (relay stations) + packet heads share one point shader.
const nodeHeat = new Float32Array(NODE_COUNT);
const pointMat = (opts) => new THREE.ShaderMaterial({
  uniforms: pointUniforms,
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  vertexShader: /* glsl */ `
    attribute float size; attribute float heat; uniform float uPixel; varying float vHeat;
    void main(){
      vHeat = heat;
      vec4 mv = modelViewMatrix*vec4(position,1.);
      gl_PointSize = size * (1. + heat*1.6) * uPixel * (34. / -mv.z);
      gl_Position = projectionMatrix*mv;
    }`,
  fragmentShader: /* glsl */ `
    varying float vHeat;
    void main(){
      float d = length(gl_PointCoord-.5);
      float halo = smoothstep(.5,0.,d);
      float core = smoothstep(.14,0.,d);
      vec3 col = vec3(${opts.color}) * halo*halo * .8 + vec3(1.,.97,.92) * core * (${opts.core} + vHeat*3.);
      gl_FragColor = vec4(col * (1. + vHeat*2.), 1.);
    }`,
});

const nodeGeo = new THREE.BufferGeometry();
{
  const pos = new Float32Array(NODE_COUNT * 3);
  const size = new Float32Array(NODE_COUNT);
  dirs.forEach((d, i) => {
    pos.set([d.x * R * 1.006, d.y * R * 1.006, d.z * R * 1.006], i * 3);
    size[i] = 3.5 + Math.random() * 3;
  });
  nodeGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  nodeGeo.setAttribute('size', new THREE.BufferAttribute(size, 1));
  nodeGeo.setAttribute('heat', new THREE.BufferAttribute(nodeHeat, 1));
}
world.add(new THREE.Points(nodeGeo, pointMat({ color: '.35,.55,1.', core: '1.2' })));

const liveArcs = arcs.filter((a) => a.live);
const packetPos = new Float32Array(liveArcs.length * 3);
const packetGeo = new THREE.BufferGeometry();
packetGeo.setAttribute('position', new THREE.BufferAttribute(packetPos, 3));
packetGeo.setAttribute('size', new THREE.BufferAttribute(new Float32Array(liveArcs.length).fill(5.5), 1));
packetGeo.setAttribute('heat', new THREE.BufferAttribute(new Float32Array(liveArcs.length).fill(0.3), 1));
world.add(new THREE.Points(packetGeo, pointMat({ color: '.5,.7,1.', core: '2.2' })));

// ---------- orbital rings ----------
function orbitRing(radius, tiltX, tiltZ, dashes, speed, strength) {
  const N = 720;
  const pos = new Float32Array(N * 3);
  const prog = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2;
    pos.set([Math.cos(a) * radius, 0, Math.sin(a) * radius], i * 3);
    prog[i] = i / N;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('prog', new THREE.BufferAttribute(prog, 1));
  const line = new THREE.LineLoop(g, new THREE.ShaderMaterial({
    uniforms: { uTime: pointUniforms.uTime },
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `attribute float prog; varying float vP; void main(){ vP=prog; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: /* glsl */ `
      uniform float uTime; varying float vP;
      void main(){
        float dash = step(.55, fract(vP*${dashes.toFixed(1)} - uTime*${speed.toFixed(3)}));
        float comet = exp(-fract(vP - uTime*${(speed / 30).toFixed(4)})*14.);
        vec3 col = vec3(.35,.5,1.) * (dash*.10 + comet*1.6) * ${strength.toFixed(2)};
        gl_FragColor = vec4(col,1.);
      }`,
  }));
  line.rotation.set(tiltX, 0, tiltZ);
  scene.add(line);
  return line;
}
const rings = [orbitRing(R * 1.55, 1.25, 0.32, 180, 0.6, 1.0), orbitRing(R * 2.05, 1.38, -0.22, 260, -0.35, 0.6)];

// ---------- shockwave (sign-in pulse) ----------
const shockUniforms = { uP: { value: 1 } };
const shock = new THREE.Mesh(
  new THREE.SphereGeometry(R, 96, 64),
  new THREE.ShaderMaterial({
    uniforms: shockUniforms,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      varying vec3 vN; varying vec3 vView;
      void main(){ vec4 wp = modelMatrix*vec4(position,1.); vN = normalize(mat3(modelMatrix)*normal); vView = normalize(cameraPosition-wp.xyz); gl_Position = projectionMatrix*viewMatrix*wp; }`,
    fragmentShader: /* glsl */ `
      uniform float uP; varying vec3 vN; varying vec3 vView;
      void main(){
        float f = pow(1. - abs(dot(normalize(vN), vView)), 4.);
        float a = (1.-uP)*(1.-uP);
        gl_FragColor = vec4(vec3(.45,.65,1.) * f * a * 3., 1.);
      }`,
  })
);
shock.visible = false;
scene.add(shock);

// ---------- bokeh dust (fake depth of field) ----------
const dustUniforms = { uTime: pointUniforms.uTime, uPixel: pointUniforms.uPixel };
{
  const N = 90;
  const pos = new Float32Array(N * 3);
  const size = new Float32Array(N);
  const seed = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    pos.set([(Math.random() - 0.5) * 110, (Math.random() - 0.5) * 60, -4 + Math.random() * 20], i * 3);
    size[i] = 25 + Math.random() * 70;
    seed[i] = Math.random();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('size', new THREE.BufferAttribute(size, 1));
  g.setAttribute('seed', new THREE.BufferAttribute(seed, 1));
  scene.add(new THREE.Points(g, new THREE.ShaderMaterial({
    uniforms: dustUniforms,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute float size; attribute float seed; uniform float uTime; uniform float uPixel; varying float vSeed;
      void main(){
        vSeed = seed;
        vec3 p = position;
        p.x += sin(uTime*.05 + seed*20.)*3.;
        p.y += cos(uTime*.04 + seed*13.)*2.;
        vec4 mv = modelViewMatrix*vec4(p,1.);
        gl_PointSize = min(size * uPixel * (14. / -mv.z), 90. * uPixel);
        gl_Position = projectionMatrix*mv;
      }`,
    fragmentShader: /* glsl */ `
      varying float vSeed;
      void main(){
        float d = length(gl_PointCoord-.5)*2.;
        float disk = smoothstep(1., .9, d);
        float edge = smoothstep(.6, .95, d) * disk;
        float a = (disk*.35 + edge*.5) * (.025 + vSeed*.05);
        vec3 col = mix(vec3(.45,.55,1.), vec3(1.,.75,.55), step(.7, vSeed));
        gl_FragColor = vec4(col*a, 1.);
      }`,
  })));
}

// ---------- post-processing ----------
const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
const composer = new EffectComposer(renderer, rt);
composer.addPass(new RenderPass(scene, camera));
const BLOOM = 0.7;
const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), BLOOM, 0.45, 0.4);
composer.addPass(bloom);
composer.addPass(new OutputPass());
const film = new ShaderPass({
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uRes: { value: new THREE.Vector2(1, 1) },
    uAberr: { value: 0.006 },
    uFade: { value: 0 },
    uBars: { value: 0 },
  },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse; uniform float uTime; uniform vec2 uRes; uniform float uAberr; uniform float uFade; uniform float uBars;
    varying vec2 vUv;
    float h(vec2 p){ p = fract(p*vec2(443.897,441.423)); p += dot(p, p.yx+19.19); return fract((p.x+p.y)*p.x); }
    void main(){
      vec2 c = vUv - .5;
      float r2 = dot(c,c);
      vec2 off = c * r2 * uAberr * 4.;
      vec3 col;
      col.r = texture2D(tDiffuse, vUv + off).r;
      col.g = texture2D(tDiffuse, vUv).g;
      col.b = texture2D(tDiffuse, vUv - off).b;
      float vig = smoothstep(1.05, .25, length(c*vec2(uRes.x/uRes.y*.75, 1.)));
      col *= mix(.28, 1., vig);
      float g = h(floor(vUv*uRes) + floor(uTime*24.)*17.) - .5;
      col += g * .035 * (1.2 - dot(col, vec3(.333)));
      col *= uFade;
      float bar = step(vUv.y, uBars) + step(1. - uBars, vUv.y);
      col = mix(col, vec3(0.), clamp(bar, 0., 1.));
      gl_FragColor = vec4(col, 1.);
    }`,
});
composer.addPass(film);

// ---------- layout + camera ----------
const view = { wide: true, target: new THREE.Vector3(), dist: 40, height: 3 };
function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setSize(w, h, false);
  composer.setPixelRatio(pixelRatio);
  composer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  film.uniforms.uRes.value.set(w * pixelRatio, h * pixelRatio);
  pointUniforms.uPixel.value = pixelRatio;
  view.wide = w > 900;
  // Wide: planet sits right of the card. Narrow: planet low and behind the card.
  if (view.wide) { view.target.set(-R * 1.05, 1.2, 0); view.dist = 40; view.height = 3; }
  else { view.target.set(0, R * 0.55, 0); view.dist = 58; view.height = 6; }
}
window.addEventListener('resize', resize);
resize();

const pointer = { x: 0, y: 0, sx: 0, sy: 0 };
window.addEventListener('pointermove', (e) => {
  pointer.x = e.clientX / window.innerWidth - 0.5;
  pointer.y = e.clientY / window.innerHeight - 0.5;
});

const INTRO = reduceMotion ? 0 : 5.5;
const easeOut = (t) => 1 - Math.pow(1 - Math.min(Math.max(t, 0), 1), 4);
// ?t=8 starts the timeline at 8s (for screenshots / previews).
let time = Math.max(0, parseFloat(new URLSearchParams(location.search).get('t')) || 0);
let sim = time;
let boost = 0;
let shockT = 1;
let frames = 0;
let slowFrames = 0;
const clock = new THREE.Clock();
const tmpB = new THREE.Vector3();

function frame() {
  const dt = Math.min(clock.getDelta(), 0.05);
  time += dt;
  boost = Math.max(0, boost - dt * 0.45);
  sim += dt * (1 + boost * 2.5);

  const intro = INTRO ? easeOut(time / INTRO) : 1;
  pointUniforms.uTime.value = time;
  planetUniforms.uTime.value = time;

  world.rotation.y += dt * (0.035 + boost * 0.25);
  rings[0].rotation.y += dt * 0.02;
  rings[1].rotation.y -= dt * 0.012;

  // Pulses: move packet heads, heat up the node they arrive at.
  for (let k = 0; k < liveArcs.length; k++) {
    const arc = liveArcs[k];
    const head = (sim * arc.rate + arc.seed) % 1;
    if (head < arc.last) nodeHeat[arc.j] = 1;
    arc.last = head;
    arcPoint(arc, head, tmpB);
    packetPos[k * 3] = tmpB.x; packetPos[k * 3 + 1] = tmpB.y; packetPos[k * 3 + 2] = tmpB.z;
  }
  for (let i = 0; i < NODE_COUNT; i++) nodeHeat[i] *= Math.exp(-dt * 2.2);
  packetGeo.attributes.position.needsUpdate = true;
  nodeGeo.attributes.heat.needsUpdate = true;
  arcsMaterial().uniforms.uSim.value = sim;
  arcsMaterial().uniforms.uBoost.value = boost;

  // Shockwave
  if (shockT < 1) {
    shockT = Math.min(1, shockT + dt / 1.8);
    shock.visible = true;
    shock.scale.setScalar(1 + easeOut(shockT) * 1.9);
    shockUniforms.uP.value = shockT;
  } else shock.visible = false;

  // Camera: dolly-in opening shot, slow drift, pointer parallax, push-in on pulse.
  pointer.sx += (pointer.x - pointer.sx) * 0.035;
  pointer.sy += (pointer.y - pointer.sy) * 0.035;
  const dist = view.dist + (1 - intro) * 150 - boost * 5;
  camera.position.set(
    view.target.x + pointer.sx * 4 + Math.sin(time * 0.07) * 1.2,
    view.target.y + view.height + (1 - intro) * 30 - pointer.sy * 3 + Math.sin(time * 0.05) * 0.8,
    dist
  );
  camera.lookAt(view.target);
  camera.rotateZ(Math.sin(time * 0.04) * 0.012 + (1 - intro) * 0.08); // subtle Dutch roll settling in

  bloom.strength = BLOOM + boost * 0.9;
  film.uniforms.uTime.value = time;
  film.uniforms.uAberr.value = 0.006 + boost * 0.05;
  film.uniforms.uFade.value = INTRO ? Math.min(1, time / 2.2) : 1;
  const barsTarget = view.wide && camera.aspect > 1.3 ? 0.065 : 0;
  film.uniforms.uBars.value += (barsTarget * easeOut((time - 0.6) / 2.5) - film.uniforms.uBars.value) * 0.08;

  composer.render(dt);

  // Adaptive quality: drop resolution once if the GPU can't keep up.
  frames++;
  if (frames > 30 && frames < 240 && dt > 1 / 40) slowFrames++;
  if (frames === 240 && slowFrames > 90 && pixelRatio > 1) {
    pixelRatio = 1;
    renderer.setPixelRatio(1);
    resize();
  }

  if (!reduceMotion) requestAnimationFrame(frame);
}

let arcsMat;
function arcsMaterial() {
  if (!arcsMat) world.traverse((o) => { if (o.isLineSegments) arcsMat = o.material; });
  return arcsMat;
}

frame();
document.documentElement.classList.add('bg-ready');

// Called from app.js after sign-in / sign-up.
window.relayBg = {
  pulse() {
    boost = 1;
    shockT = 0;
    if (reduceMotion) frame();
  },
};
