<template>
  <canvas ref="canvasRef" class="heart-canvas"></canvas>
  <button
    v-if="motionState === 'need-permission'"
    class="gyro-btn"
    type="button"
    @click.stop="requestMotionPermission"
  >
    включить гироскоп
  </button>
</template>

<script setup>
import { ref, onMounted, onBeforeUnmount } from 'vue'
import * as THREE from 'three'
import { motionState, requestMotionPermission, createTiltTracker } from '../composables/motion'

// Текст, из которого «сплетено» сердце
const HEART_TEXT = 'i love you'
const PARTICLE_COUNT = 700
const WORD_SIZE = 0.078
const DEPTH = 0.9 // толщина половины сердца: больше — сильнее 3D

const canvasRef = ref(null)

let renderer = null
let scene = null
let camera = null
let heartGroup = null
let starsPoints = null
let animationFrameId = null
let texture = null
let wordsMaterial = null
let wordsGeometry = null
let sortWords = null
let tilt = null
let sharedGeometry = null

// --- состояние вращения (драг пальцем/мышью) ---
let dragging = false
let lastX = 0
let lastY = 0
let velocityX = 0
let velocityY = 0
let userRotX = 0
let userRotY = 0

// --- наклон телефона ---
const tiltVec = new THREE.Vector3()
const tiltSmooth = new THREE.Vector3()

// --- приближение двумя пальцами / колесом ---
const pointers = new Map()
let pinchDist = 0
let zoom = 1
let zoomTarget = 1
let fitDistance = 8

function createTextTexture(text) {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  const fontSize = 64
  const font = `600 ${fontSize}px "Fira Code", monospace`
  ctx.font = font
  const width = Math.ceil(ctx.measureText(text).width) + 36
  const height = Math.ceil(fontSize * 1.5)
  canvas.width = width
  canvas.height = height
  // после ресайза канваса контекст сбрасывается — настраиваем заново
  ctx.font = font
  ctx.textBaseline = 'middle'
  // тёмная обводка отделяет ближнее слово от тех, что за ним
  ctx.lineWidth = 7
  ctx.lineJoin = 'round'
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.65)'
  ctx.strokeText(text, 18, height / 2)
  ctx.fillStyle = '#fff' // цвет задаёт шейдер по глубине
  ctx.fillText(text, 18, height / 2)

  const tex = new THREE.CanvasTexture(canvas)
  tex.needsUpdate = true
  return { texture: tex, aspect: width / height }
}

// Контур — по той же формуле сердца, что и была. Изменён только объём:
// раньше контур вращался вокруг оси, и боковые слова закрывали выемку сверху.
// Теперь это «подушка»: внутри толще, к краю сходит на нет.
// r: 0 — середина, 1 — самый край; side: передняя или задняя сторона
function heartPoint(t, r, side) {
  const scale = 0.09
  const x = 16 * Math.pow(Math.sin(t), 3)
  const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)
  return new THREE.Vector3(x * scale * r, y * scale * r, side * DEPTH * Math.sqrt(1 - r * r))
}

// Сначала слова встают по контуру — он и делает форму сердца заметной.
// Остальные берутся из случайных точек той же формулы: каждое следующее —
// самое удалённое от уже поставленных, чтобы не было комков и дыр
function evenPoints(count) {
  // надпись широкая и низкая, поэтому по высоте расстояние «растянуто»
  const gap = (a, b) => (a.x - b.x) ** 2 + ((a.y - b.y) * 2.8) ** 2 + 0.35 * (a.z - b.z) ** 2

  const chosen = []
  for (let i = 0; i < 720; i++) {
    // сначала выемка (0) и кончик (360)
    const k = i === 0 ? 0 : i === 1 ? 360 : i
    const p = heartPoint((k / 720) * Math.PI * 2, 1, 1)
    if (chosen.every((c) => gap(p, c) > 0.028)) {
      p.rim = 1
      chosen.push(p)
    }
  }

  const all = []
  for (let i = 0; i < 9000; i++) {
    const r = Math.sqrt(Math.random()) * 0.96
    const p = heartPoint(Math.random() * Math.PI * 2, r, Math.random() < 0.5 ? -1 : 1)
    if (i % 10 === 0) p.z *= Math.random() // часть слов — внутри, а не на поверхности
    all.push(p)
  }
  const dist = new Float32Array(all.length)
  all.forEach((p, i) => (dist[i] = Math.min(...chosen.map((c) => gap(p, c)))))
  while (chosen.length < count) {
    let next = 0
    for (let i = 1; i < all.length; i++) if (dist[i] > dist[next]) next = i
    const c = all[next]
    chosen.push(c)
    for (let i = 0; i < all.length; i++) dist[i] = Math.min(dist[i], gap(all[i], c))
  }
  return chosen
}

// все слова рисуются за один вызов (instancing) — иначе телефон не потянет
const vertexShader = /* glsl */ `
  attribute vec3 aHome;
  attribute vec3 aFrom;
  attribute vec3 aData; // задержка, размер, контур
  uniform float uTime;
  uniform float uAspect;
  uniform float uScale;
  uniform float uDist; // расстояние от камеры до центра сердца
  varying vec2 vUv;
  varying float vNear;
  varying float vAlpha;

  void main() {
    vUv = uv;
    float t = clamp((uTime - aData.x) / 1.5, 0.0, 1.0);
    float e = 1.0 - pow(1.0 - t, 3.0);
    vec3 p = mix(aFrom, aHome, e);
    // каждое слово чуть «дышит» в глубину
    p.z += sin(uTime * 1.3 + aData.x * 7.0) * 0.025 * e;

    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    // 0 — дальнее слово, 1 — ближнее
    vNear = smoothstep(-1.0, 0.9, mv.z + uDist);
    vAlpha = e * mix(0.28, 1.0, max(pow(vNear, 1.5), aData.z * 0.7));
    // ближние крупнее дальних сильнее, чем даёт одна перспектива
    float size = aData.y * uScale * mix(0.7, 1.22, vNear);
    mv.xy += position.xy * vec2(size * uAspect, size);
    gl_Position = projectionMatrix * mv;
  }
`

const fragmentShader = /* glsl */ `
  uniform sampler2D uMap;
  varying vec2 vUv;
  varying float vNear;
  varying float vAlpha;

  void main() {
    vec4 tex = texture2D(uMap, vUv);
    // вдали — тёмно-красные, посередине — розовые, впереди — почти белые
    vec3 col = mix(vec3(0.85, 0.08, 0.32), vec3(1.0, 0.36, 0.55), smoothstep(0.0, 0.55, vNear));
    col = mix(col, vec3(1.0, 0.72, 0.81), smoothstep(0.55, 1.0, vNear));
    float a = tex.a * vAlpha;
    if (a < 0.01) discard;
    gl_FragColor = vec4(col * tex.r, a);
  }
`

function buildHeart() {
  const { texture: tex, aspect } = createTextTexture(HEART_TEXT)
  texture = tex
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy()

  const points = evenPoints(PARTICLE_COUNT)
  const home = []
  const from = []
  const data = []
  for (const p of points) {
    home.push(p.x, p.y, p.z)
    const k = 2 + Math.random() * 1.8
    from.push(
      p.x * k + (Math.random() - 0.5) * 2,
      p.y * k + (Math.random() - 0.5) * 2,
      p.z * k + (Math.random() - 0.5) * 3
    )
    data.push(
      (p.y + 1.6) * 0.6 + Math.random() * 0.6, // собирается снизу вверх
      WORD_SIZE * (0.88 + Math.random() * 0.24),
      p.rim || 0
    )
  }

  const plane = new THREE.PlaneGeometry(1, 1)
  wordsGeometry = new THREE.InstancedBufferGeometry()
  wordsGeometry.index = plane.index
  wordsGeometry.setAttribute('position', plane.attributes.position)
  wordsGeometry.setAttribute('uv', plane.attributes.uv)
  wordsGeometry.setAttribute('aHome', new THREE.InstancedBufferAttribute(new Float32Array(home), 3))
  wordsGeometry.setAttribute('aFrom', new THREE.InstancedBufferAttribute(new Float32Array(from), 3))
  wordsGeometry.setAttribute('aData', new THREE.InstancedBufferAttribute(new Float32Array(data), 3))
  wordsGeometry.instanceCount = points.length

  wordsMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uMap: { value: texture },
      uTime: { value: 0 },
      uAspect: { value: aspect },
      uScale: { value: 1 },
      uDist: { value: 7 },
    },
    vertexShader,
    fragmentShader,
    transparent: true,
    depthWrite: false,
    depthTest: false,
  })

  // дальние слова рисуются первыми, ближние — поверх них
  const names = ['aHome', 'aFrom', 'aData']
  const source = names.map((n) => wordsGeometry.attributes[n].array.slice())
  const order = points.map((_, i) => i)
  const depth = new Float32Array(points.length)
  sortWords = (matrix) => {
    const m = matrix.elements
    const h = source[0]
    for (let i = 0; i < depth.length; i++) {
      depth[i] = m[2] * h[i * 3] + m[6] * h[i * 3 + 1] + m[10] * h[i * 3 + 2]
    }
    order.sort((a, b) => depth[a] - depth[b])
    names.forEach((n, k) => {
      const attr = wordsGeometry.attributes[n]
      order.forEach((from, to) => {
        for (let c = 0; c < 3; c++) attr.array[to * 3 + c] = source[k][from * 3 + c]
      })
      attr.needsUpdate = true
    })
  }

  const mesh = new THREE.Mesh(wordsGeometry, wordsMaterial)
  mesh.frustumCulled = false
  heartGroup = new THREE.Group()
  heartGroup.add(mesh)
  scene.add(heartGroup)
}

function buildStars() {
  const count = 800
  const positions = new Float32Array(count * 3)
  for (let i = 0; i < count; i++) {
    positions[i * 3] = (Math.random() - 0.5) * 30
    positions[i * 3 + 1] = (Math.random() - 0.5) * 30
    positions[i * 3 + 2] = (Math.random() - 0.5) * 30 - 5
  }
  sharedGeometry = new THREE.BufferGeometry()
  sharedGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  const material = new THREE.PointsMaterial({
    color: 0xffffff,
    size: 0.03,
    transparent: true,
    opacity: 0.5,
    sizeAttenuation: true,
  })
  starsPoints = new THREE.Points(sharedGeometry, material)
  scene.add(starsPoints)
}

const clamp = THREE.MathUtils.clamp
const pinchLength = () => {
  const [a, b] = [...pointers.values()]
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function onPointerDown(e) {
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
  dragging = true
  lastX = e.clientX
  lastY = e.clientY
  velocityX = 0
  velocityY = 0
  if (pointers.size === 2) pinchDist = pinchLength()
}

function onPointerMove(e) {
  const p = pointers.get(e.pointerId)
  if (!p) return
  p.x = e.clientX
  p.y = e.clientY

  if (pointers.size >= 2) {
    const d = pinchLength()
    if (pinchDist > 0) zoomTarget = clamp(zoomTarget * (d / pinchDist), 0.7, 4)
    pinchDist = d
    return
  }
  const dx = e.clientX - lastX
  const dy = e.clientY - lastY
  lastX = e.clientX
  lastY = e.clientY
  velocityX = dx * 0.007
  velocityY = dy * 0.007
  userRotY += velocityX
  userRotX = clamp(userRotX + velocityY, -0.9, 0.9)
}

function onPointerUp(e) {
  if (!pointers.delete(e.pointerId)) return
  pinchDist = 0
  if (pointers.size) velocityX = velocityY = 0
  dragging = pointers.size > 0
  // после щипка продолжаем вращать оставшимся пальцем без скачка
  const [rest] = pointers.values()
  if (rest) {
    lastX = rest.x
    lastY = rest.y
  }
}

function onWheel(e) {
  e.preventDefault()
  zoomTarget = clamp(zoomTarget * Math.exp(-e.deltaY * 0.0015), 0.7, 4)
}

// iOS Safari иначе масштабирует всю страницу вместо сердца
const block = (e) => e.preventDefault()

function resize() {
  const canvas = canvasRef.value
  if (!canvas || !renderer || !camera) return
  const w = window.innerWidth
  const h = window.innerHeight
  renderer.setSize(w, h, false)
  camera.aspect = w / h
  camera.updateProjectionMatrix()
  // камера отодвигается так, чтобы сердце целиком помещалось на экране
  const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))
  fitDistance = Math.max(1.7 / tan / camera.aspect, 1.65 / tan)
}

let prev = 0
let elapsed = 0
const world = new THREE.Vector3()

function animate(time) {
  const dt = Math.min(0.05, prev ? (time - prev) / 1000 : 0.016)
  prev = time
  elapsed += dt
  const step = dt * 60
  const damp = (rate) => 1 - Math.exp(-rate * dt)

  if (!dragging) {
    // плавное затухание инерции после отпускания
    userRotY += velocityX * step
    userRotX = clamp(userRotX + velocityY * step, -0.9, 0.9)
    const friction = Math.pow(0.94, step)
    velocityX *= friction
    velocityY *= friction
    // и медленное автовращение, когда почти остановились
    // боком сердце узкое — это положение проходим быстрее
    if (elapsed > 4.5 && Math.abs(velocityX) < 0.0005) userRotY += 0.0042 * (1 + 1.5 * Math.sin(userRotY) ** 2) * step
    userRotX += (0 - userRotX) * damp(0.5)
  }

  // наклон телефона поворачивает сердце относительно того, как телефон держат
  tilt.read(dt, tiltVec)
  tiltSmooth.lerp(tiltVec, damp(9))

  // удар сердца
  const beatPhase = elapsed % 1.5
  const beat =
    Math.exp(-(((beatPhase - 0.18) / 0.07) ** 2)) + 0.6 * Math.exp(-(((beatPhase - 0.45) / 0.09) ** 2))
  const assembled = clamp((elapsed - 3) / 1.5, 0, 1)

  heartGroup.rotation.y = userRotY + clamp(-tiltSmooth.y * 1.1, -0.9, 0.9)
  heartGroup.rotation.x = userRotX + clamp(-tiltSmooth.x * 1.1, -0.7, 0.7)
  heartGroup.rotation.z = clamp(-tiltSmooth.z * 0.6, -0.4, 0.4)
  heartGroup.scale.setScalar(1 + beat * assembled * 0.035)
  heartGroup.position.y = 0.2 + Math.sin(elapsed * 1.1) * 0.06
  heartGroup.updateMatrixWorld()

  starsPoints.rotation.y = elapsed * 0.01

  zoom += (zoomTarget - zoom) * damp(10)
  camera.position.set(0, 0, fitDistance / zoom)

  wordsMaterial.uniforms.uTime.value = elapsed
  wordsMaterial.uniforms.uScale.value = heartGroup.scale.x
  wordsMaterial.uniforms.uDist.value = camera.position.z
  sortWords(heartGroup.matrixWorld)

  renderer.render(scene, camera)
  animationFrameId = requestAnimationFrame(animate)
}

let disposed = false
onMounted(async () => {
  const canvas = canvasRef.value
  if (!canvas) return
  tilt = createTiltTracker()

  // ждём шрифт, иначе слова нарисуются запасным (но не дольше 1.5 с)
  await Promise.race([
    document.fonts?.load('500 54px "Fira Code"', HEART_TEXT),
    new Promise((r) => setTimeout(r, 1500)),
  ]).catch(() => {})
  if (disposed) return

  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setSize(window.innerWidth, window.innerHeight, false)

    scene = new THREE.Scene()
    camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.1, 100)

    buildStars()
    buildHeart()
    resize()

    canvas.style.touchAction = 'none'
    canvas.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerUp)
    window.addEventListener('resize', resize)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('touchmove', block, { passive: false })
    document.addEventListener('gesturestart', block)

    animationFrameId = requestAnimationFrame(animate)
  } catch (e) {
    // WebGL недоступен — тихо оставляем пустой канвас,
    // остальная страница (текст, терминал) продолжает работать
    console.info('3D-сцена недоступна на этом устройстве:', e)
  }
})

onBeforeUnmount(() => {
  disposed = true
  tilt?.dispose()
  document.removeEventListener('gesturestart', block)
  if (animationFrameId) cancelAnimationFrame(animationFrameId)
  const canvas = canvasRef.value
  if (canvas) canvas.removeEventListener('pointerdown', onPointerDown)
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', onPointerUp)
  window.removeEventListener('pointercancel', onPointerUp)
  window.removeEventListener('resize', resize)

  wordsGeometry?.dispose()
  wordsMaterial?.dispose()
  if (texture) texture.dispose()
  if (sharedGeometry) sharedGeometry.dispose()
  if (renderer) renderer.dispose()
})
</script>

<style scoped>
.heart-canvas {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  touch-action: none;
}
.gyro-btn {
  position: fixed;
  left: max(16px, env(safe-area-inset-left));
  bottom: max(16px, env(safe-area-inset-bottom));
  height: 40px;
  padding: 0 16px;
  border-radius: 20px;
  background: rgba(255, 77, 109, 0.12);
  border: 1px solid rgba(255, 77, 109, 0.35);
  color: #ff8fb1;
  font-size: 12px;
  z-index: 30;
}
</style>
