/*
 * Гироскоп. Углы alpha/beta/gamma нельзя использовать напрямую: когда телефон
 * держат вертикально, gamma «перескакивает». Поэтому переводим их в кватернион
 * и считаем поворот относительно того положения, в котором телефон держат.
 */
import { ref } from 'vue'
import * as THREE from 'three'

// 'unknown' | 'need-permission' | 'granted' | 'denied' | 'unsupported'
export const motionState = ref(
  typeof window === 'undefined' || !window.DeviceOrientationEvent
    ? 'unsupported'
    : typeof DeviceOrientationEvent.requestPermission === 'function'
      ? 'need-permission'
      : 'unknown'
)

// ВАЖНО: на iPhone вызывать прямо из обработчика клика
export function requestMotionPermission() {
  if (motionState.value !== 'need-permission' && motionState.value !== 'denied') return
  DeviceOrientationEvent.requestPermission()
    .then((r) => {
      motionState.value = r === 'granted' ? 'granted' : 'denied'
    })
    .catch(() => {
      motionState.value = 'need-permission'
    })
}

export function createTiltTracker() {
  const euler = new THREE.Euler()
  const current = new THREE.Quaternion()
  const base = new THREE.Quaternion()
  const delta = new THREE.Quaternion()
  const screenQ = new THREE.Quaternion()
  const toCamera = new THREE.Quaternion(-Math.SQRT1_2, 0, 0, Math.SQRT1_2)
  const Z = new THREE.Vector3(0, 0, 1)
  const rad = THREE.MathUtils.degToRad
  let hasBase = false
  let hasData = false

  function onOrientation(e) {
    if (e.alpha === null && e.beta === null && e.gamma === null) return
    const screenAngle = window.screen?.orientation?.angle ?? window.orientation ?? 0
    euler.set(rad(e.beta || 0), rad(e.alpha || 0), -rad(e.gamma || 0), 'YXZ')
    current.setFromEuler(euler).multiply(toCamera)
    current.multiply(screenQ.setFromAxisAngle(Z, -rad(screenAngle)))
    if (!hasBase) {
      base.copy(current)
      hasBase = true
    }
    hasData = true
    motionState.value = 'granted'
  }

  const recalibrate = () => {
    hasBase = false
  }

  window.addEventListener('deviceorientation', onOrientation)
  window.addEventListener('orientationchange', recalibrate)

  return {
    recalibrate,
    // поворот телефона (радианы) по осям экрана
    read(dt, out) {
      if (!hasData || !hasBase) return out.set(0, 0, 0)
      // нейтраль медленно «подтягивается» к тому, как телефон держат сейчас
      base.slerp(current, 1 - Math.exp(-dt / 10))
      delta.copy(base).invert().multiply(current)
      if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w)
      const s = Math.hypot(delta.x, delta.y, delta.z)
      const k = s > 1e-6 ? (2 * Math.atan2(s, delta.w)) / s : 2
      return out.set(delta.x * k, delta.y * k, delta.z * k)
    },
    dispose() {
      window.removeEventListener('deviceorientation', onOrientation)
      window.removeEventListener('orientationchange', recalibrate)
    },
  }
}
