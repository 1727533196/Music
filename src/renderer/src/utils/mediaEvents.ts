import { watch } from 'vue'

// 只有当前播放的元素能驱动时钟与界面。切换时同步解绑旧元素，不重连桌面歌词或手机遥控。
export function watchMediaEvents(
  current: () => HTMLAudioElement | undefined,
  handlers: Partial<Record<keyof HTMLMediaElementEventMap, (event: Event) => void>>
) {
  return watch(
    current,
    (element, _, onCleanup) => {
      if (!element) return
      const controller = new AbortController()
      for (const [name, listener] of Object.entries(handlers)) {
        if (listener) element.addEventListener(name, listener, { signal: controller.signal })
      }
      onCleanup(() => controller.abort())
    },
    { immediate: true, flush: 'sync' }
  )
}
