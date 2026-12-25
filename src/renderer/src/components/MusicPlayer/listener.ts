export type ListenerName = 'changeSong' | 'handleFirstLoad' | 'cutSong'

export const useListener = () => {
  const listeners: Record<ListenerName, (() => void)[]> = {
    changeSong: [],
    handleFirstLoad: [],
    cutSong: []
  }
  const addListener = (listener: ListenerName, cb: () => void) => {
    listeners[listener].push(cb)
  }
  const executeListener = (listener: ListenerName) => {
    for (const cb of listeners[listener]) cb()
  }

  return { addListener, executeListener }
}
