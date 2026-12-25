// 只旁路读取当前播放端，不额外解码，也不改变输出设备或预加载音轨。
type OutputReader = () => AudioNode | undefined
let currentOutput: OutputReader | undefined

export function bindFluidOutput(read: OutputReader) {
  currentOutput = read
  return () => {
    if (currentOutput === read) currentOutput = undefined
  }
}

const edges = [30, 90, 230, 630, 1700, 4800, 14000]

export function createFluidBeat() {
  const energy = new Float32Array(6)
  const peak = new Float32Array(6)
  const average = new Float32Array(6)
  const bins = new Float32Array(1024)
  let input: AudioNode | undefined
  let analyser: AnalyserNode | undefined

  function detach() {
    if (input && analyser) {
      try {
        input.disconnect(analyser)
      } catch {
        // 切歌时播放时钟可能已经断开了旧的延迟线。
      }
    }
    input = analyser = undefined
    peak.fill(0.006)
    average.fill(0)
  }

  function reset() {
    detach()
    energy.fill(0)
  }

  function update(dt: number, strength: number) {
    const node = currentOutput?.()
    if (node !== input) {
      detach()
      input = node
      if (node) {
        try {
          const tap = node.context.createAnalyser()
          tap.fftSize = bins.length * 2
          tap.smoothingTimeConstant = 0.42
          node.connect(tap)
          analyser = tap
        } catch {
          // 无法分析时保留原有流动，不重试连接同一个节点。
        }
      }
    }

    const hz = analyser ? analyser.context.sampleRate / analyser.fftSize : 0
    if (analyser) analyser.getFloatFrequencyData(bins)
    const decay = Math.exp(-dt / 2)
    const follow = 1 - Math.exp(-dt / 0.38)
    for (let i = 0; i < energy.length; i++) {
      let target = 0
      if (hz) {
        const start = Math.ceil(edges[i] / hz)
        const end = Math.min(bins.length, Math.ceil(edges[i + 1] / hz))
        let power = 0
        for (let j = start; j < end; j++) power += 10 ** (bins[j] / 10)
        // 分频段归一化，突出瞬态，避免持续音把色块一直撑满。
        const level = Math.sqrt(power / Math.max(1, end - start))
        peak[i] = Math.max(0.0008, peak[i] * decay, level)
        average[i] += (level - average[i]) * follow
        const attack = Math.max(0, level - average[i] * 0.85)
        target = strength * Math.min(1, (0.32 * level + 1.2 * attack) / peak[i])
      }
      const duration = target > energy[i] ? 0.042 : 0.205
      energy[i] += (target - energy[i]) * (1 - Math.exp(-dt / duration))
    }
  }
  return { energy, update, reset }
}
