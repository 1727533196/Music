import { readonly, ref } from 'vue'

export const sleepTimerPresets = [10, 20, 30, 60] as const
const remaining = ref(0)
export const sleepTimerRemaining = readonly(remaining)
const track = ref<number | string | null>(null)
export const sleepTimerTrack = readonly(track)

let deadline = 0
let generation = 0
let alarm: ReturnType<typeof setTimeout> | undefined
let countdown: ReturnType<typeof setInterval> | undefined
let connection: { onExpire: () => void; detach: () => void } | undefined

export function cancelSleepTimer(): void {
  generation++
  deadline = 0
  clearTimeout(alarm)
  clearInterval(countdown)
  alarm = undefined
  countdown = undefined
  remaining.value = 0
  track.value = null
}

function expireSleepTimer(): void {
  const onExpire = connection?.onExpire
  cancelSleepTimer()
  onExpire?.()
}

function syncDeadline(): number {
  if (!deadline) return 0
  const delay = deadline - Date.now()
  if (delay <= 0) {
    expireSleepTimer()
    return 0
  }
  remaining.value = Math.ceil(delay / 1000)
  return delay
}

function armAlarm(current: number, delay: number): void {
  alarm = setTimeout(() => {
    if (current !== generation) return
    const left = syncDeadline()
    // 系统时间向后调时，重新等待余下的真实时间。
    if (current === generation && left > 0) armAlarm(current, left)
  }, delay)
}

export function scheduleSleepTimer(minutes: number): void {
  if (!sleepTimerPresets.some((preset) => preset === minutes)) return
  cancelSleepTimer()
  const current = generation
  const delay = minutes * 60_000
  deadline = Date.now() + delay
  armAlarm(current, delay)
  countdown = setInterval(() => {
    if (current === generation) syncDeadline()
  }, 1000)
  remaining.value = minutes * 60
}

export function scheduleSleepTimerForTrack(trackId: unknown): boolean {
  if (
    !(
      (typeof trackId === 'number' && Number.isSafeInteger(trackId) && trackId > 0) ||
      (typeof trackId === 'string' && trackId.startsWith('local:') && trackId.slice(6).trim())
    )
  )
    return false

  cancelSleepTimer()
  track.value = trackId
  return true
}

export function cancelSleepTimerOnTrackChange(trackId: unknown): void {
  if (track.value !== null && track.value !== trackId) cancelSleepTimer()
}

export function finishSleepTimerOnTrackEnd(trackId: unknown): boolean {
  if (track.value === null || track.value !== trackId) return false
  expireSleepTimer()
  return true
}

export function connectSleepTimer(onExpire: () => void): () => void {
  connection?.detach()
  const catchUp = () => {
    syncDeadline()
  }
  const binding = {
    onExpire,
    detach: () => {
      window.removeEventListener('focus', catchUp)
      document.removeEventListener('visibilitychange', catchUp)
    }
  }
  connection = binding
  window.addEventListener('focus', catchUp)
  document.addEventListener('visibilitychange', catchUp)
  syncDeadline()
  return () => {
    if (connection !== binding) return
    binding.detach()
    connection = undefined
    cancelSleepTimer()
  }
}
