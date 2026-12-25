import { sameAudioSource } from './playbackPosition'

// 拿到 URL、设置了 src 并不代表已经能播，尤其是自定义协议在等首包时。
export function playable(element: HTMLAudioElement, url: string) {
  if (
    !url ||
    element.getAttribute('src') !== url ||
    element.error ||
    element.seeking ||
    element.readyState < HTMLMediaElement.HAVE_FUTURE_DATA ||
    !sameAudioSource(element.currentSrc, url)
  )
    return false
  const ranges = element.buffered
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= element.currentTime + 0.01 && ranges.end(i) > element.currentTime) {
      return true
    }
  }
  return !ranges.length && element.readyState === HTMLMediaElement.HAVE_ENOUGH_DATA
}

export function waitForPlayable(element: HTMLAudioElement, url: string, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const listeners = new AbortController()
    const options = { signal: listeners.signal }
    function finish(ok: boolean) {
      clearTimeout(timer)
      listeners.abort()
      resolve(ok)
    }
    function check() {
      if (signal.aborted || element.getAttribute('src') !== url || element.error) finish(false)
      else if (playable(element, url)) finish(true)
    }
    const timer = setTimeout(() => finish(false), 12_000)
    signal.addEventListener('abort', check, options)
    for (const event of ['canplay', 'canplaythrough', 'seeked', 'error', 'emptied', 'abort']) {
      element.addEventListener(event, check, options)
    }
    check()
  })
}
