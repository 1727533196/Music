/**
 * 只把本地协议和同源媒体接到 Web Audio。第三方直链（例如试听）可能
 * 不允许跨域采样，必须保留原生输出，否则浏览器会把它静音。
 */
export function supportsPlaybackClock(url: string) {
  if (!url) return false
  if (/^tinglan-(audio|local):\/\/track\//.test(url)) return true
  try {
    return location.origin !== 'null' && new URL(url, location.href).origin === location.origin
  } catch {
    return false
  }
}

type Output = {
  source: MediaElementAudioSourceNode
  delay?: DelayNode
  latency: number
}

// 仅缓存切换点附近的几十毫秒 PCM；不下载第二份音频，也不整首解码到内存。
const lookAhead = 0.045
const maxDelay = 0.12

export function createPlaybackClock() {
  let context: AudioContext | undefined
  const outputs = new Map<HTMLAudioElement, Output>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let primed: HTMLAudioElement | undefined
  let boundary = 0

  function connect(element: HTMLAudioElement) {
    if (!supportsPlaybackClock(element.src) || typeof AudioContext === 'undefined') return
    try {
      context ??= new AudioContext({ latencyHint: 'interactive' })
      const known = outputs.get(element)
      if (context.state !== 'running') {
        // 自动播放被限制时，先保留原生输出；后续播放时再试。
        void context.resume().catch(() => {})
        return known
      }
      if (known) return known
      const source = context.createMediaElementSource(element)
      source.connect(context.destination)
      const output: Output = { source, latency: 0 }
      outputs.set(element, output)
      return output
    } catch {
      // 不支持 Web Audio 的环境仍使用 HTMLAudioElement。
      return
    }
  }

  function direct(element: HTMLAudioElement) {
    const output = outputs.get(element)
    if (!output?.delay) return
    output.delay.disconnect()
    output.source.disconnect()
    output.source.connect(output.source.context.destination)
    output.delay = undefined
    output.latency = 0
  }

  function align(next: HTMLAudioElement, when: number) {
    const ctx = context
    if (!ctx || ctx.state !== 'running') return false
    const incoming = connect(next)
    if (!incoming) return false
    direct(next)
    const now = ctx.currentTime
    const delay = when - now
    if (delay > maxDelay) return false
    if (delay > 0) {
      const line = ctx.createDelay(maxDelay)
      line.delayTime.setValueAtTime(delay, now)
      incoming.source.disconnect()
      incoming.source.connect(line).connect(ctx.destination)
      incoming.delay = line
      incoming.latency = delay
    }
    return true
  }

  function cancel() {
    boundary = 0
    clearTimeout(timer)
    timer = undefined
    if (!primed) return
    const next = primed
    primed = undefined
    next.pause()
    direct(next)
    if (next.readyState && !next.error) next.currentTime = 0
  }

  function arm(current: HTMLAudioElement, next: HTMLAudioElement, valid: () => boolean) {
    if (primed || timer || !context || context.state !== 'running') return
    const ctx = context
    const output = outputs.get(current)
    if (!output || current.duration - current.currentTime > 3 || !supportsPlaybackClock(next.src))
      return
    const prepare = () => {
      timer = undefined
      if (
        !valid() ||
        current.paused ||
        current.seeking ||
        current.ended ||
        next.seeking ||
        current.readyState < 3 ||
        next.readyState < 3 ||
        !Number.isFinite(current.duration) ||
        current.playbackRate !== 1 ||
        ctx.state !== 'running'
      )
        return
      const remaining = current.duration - current.currentTime
      if (remaining <= 0 || remaining > 3) return
      // 定时器只唤醒准备流程。按音频时钟重新计算边界，不能以定时器触发时刻切断前一首。
      boundary = ctx.currentTime + remaining + output.latency
      const wait = boundary - ctx.currentTime - lookAhead
      if (wait > 0.003) {
        timer = setTimeout(prepare, Math.min(wait, remaining) * 1000)
        return
      }
      const buffered = current.buffered
      if (!buffered.length || buffered.end(buffered.length - 1) < current.duration - 0.01) return
      if (!align(next, boundary)) return
      next.volume = current.volume
      next.muted = current.muted
      next.playbackRate = current.playbackRate
      primed = next
      // 提前送入延迟线，首帧排在上一首尾帧之后。曲名、歌词、队列仍由 ended 提交。
      void next.play().catch(() => {
        if (primed === next) cancel()
      })
    }
    prepare()
  }

  return {
    connect,
    direct,
    arm,
    cancel,
    analysisOutput(element: HTMLAudioElement) {
      const output = outputs.get(element)
      return output?.delay ?? output?.source
    },
    tailMs(element: HTMLAudioElement, next: HTMLAudioElement) {
      const latency = outputs.get(element)?.latency
      if (primed || !latency || context?.state !== 'running') return 0
      // 直链和单曲重播不能接入新的延迟线。等尾帧排空再让它们播放，不截掉或叠上尾音。
      const now = context.currentTime
      if (!boundary) boundary = now + latency
      return supportsPlaybackClock(next.src)
        ? 0
        : Math.max(0, Math.min(latency, boundary - now) * 1000)
    },
    routed: (element: HTMLAudioElement) => outputs.has(element),
    time: (element: HTMLAudioElement) =>
      element.paused
        ? element.currentTime
        : Math.max(0, element.currentTime - (outputs.get(element)?.latency ?? 0)),
    promote(previous: HTMLAudioElement, next: HTMLAudioElement) {
      // 旧元素可能先发出 ended，输出线上却仍有尾帧。不能让第三首抢在第二首尾音前响起。
      if (primed === next && previous.ended) primed = undefined
      else if (previous.ended && boundary && outputs.get(previous)?.latency) align(next, boundary)
      cancel()
      if (!previous.ended) direct(previous)
    },
    dispose() {
      cancel()
      for (const output of outputs.values()) {
        output.source.disconnect()
        output.delay?.disconnect()
      }
      outputs.clear()
      if (context && context.state !== 'closed') void context.close()
    }
  }
}
