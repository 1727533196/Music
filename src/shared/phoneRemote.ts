export interface RemoteTrack {
  id: string
  title: string
  artist: string
  artwork: string
  duration: number
}

export interface RemotePlaylist {
  id: string
  title: string
  artwork: string
  count: number
}

export interface RemoteClock {
  currentId: string | null
  playing: boolean
  position: number
  duration: number
}

export interface RemoteState extends RemoteClock {
  current: RemoteTrack | null
  queueId: string
  queueTitle: string
  queue: RemoteTrack[]
  canPlay: boolean
}

export type RemoteCommand =
  | { action: 'play' | 'pause' | 'previous' | 'next' | 'listPlaylists' }
  | { action: 'seek'; trackId: string; position: number }
  | { action: 'playTrack'; queueId: string; trackId: string }
  | { action: 'getPlaylist'; playlistId: string }
  | { action: 'playPlaylist'; playlistId: string; trackId?: string }

export type RemoteResult =
  | {
      ok: true
      playlists?: RemotePlaylist[]
      playlist?: RemotePlaylist & { tracks: RemoteTrack[] }
    }
  | { ok: false; message: string }

export type RemoteClientMessage =
  | { type: 'auth'; token: string }
  | { type: 'command'; id: string; command: RemoteCommand }

export type RemoteServerMessage =
  | { type: 'state'; state: RemoteState | null }
  | { type: 'clock'; clock: RemoteClock }
  | { type: 'result'; id: string; result: RemoteResult }

export interface RemoteNetwork {
  name: string
  address: string
}

export type RemoteStartIssue =
  | 'port-in-use'
  | 'network-unavailable'
  | 'port-permission'
  | 'assets-unavailable'
  | 'settings-unwritable'
  | 'start-failed'

export interface RemoteServiceStatus {
  enabled: boolean
  running: boolean
  url: string
  inviteUrl: string
  inviteCode: string
  inviteExpiresAt: number
  connected: number
  remembered: number
  startError?: RemoteStartIssue
}

export interface RemoteApproval {
  id: string
  expiresAt: number
}

export interface PhoneRemoteAPI {
  status: () => Promise<RemoteServiceStatus>
  networks: () => Promise<RemoteNetwork[]>
  start: (address: string) => Promise<RemoteServiceStatus>
  stop: () => Promise<RemoteServiceStatus>
  regenerate: () => Promise<RemoteServiceStatus>
  disconnect: () => Promise<RemoteServiceStatus>
  getApproval: () => Promise<RemoteApproval | null>
  answerApproval: (id: string, allow: boolean) => Promise<boolean>
  onApproval: (callback: (request: RemoteApproval | null) => void) => () => void
  publish: (
    message: { type: 'state'; state: RemoteState } | { type: 'clock'; clock: RemoteClock }
  ) => void
  complete: (id: string, result: RemoteResult) => void
  onCommand: (callback: (request: { id: string; command: RemoteCommand }) => void) => () => void
  onStatus: (callback: (status: RemoteServiceStatus) => void) => () => void
}
