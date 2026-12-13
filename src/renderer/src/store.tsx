import { createContext, useContext, useEffect, useState, useRef, useCallback, type ReactNode } from 'react'
import type { DeviceInfo, AppSettings, KeymapConfig, SessionOptions } from '@shared/types'
import { playerFor, disposePlayer, disposeAllPlayers } from './audio/player'

export interface SessionInfo {
  sessionId: string
  serial: string
  deviceName: string
  width: number
  height: number
  codec: string
  status: 'connecting' | 'streaming' | 'error'
  error?: string
}

interface Store {
  devices: DeviceInfo[]
  sessions: SessionInfo[]
  settings: AppSettings
  keymaps: KeymapConfig[]
  /** the keymap referenced by settings.activeKeymapId, or null if none */
  activeKeymap: KeymapConfig | null
  refreshDevices: () => void
  startSession: (serial: string, overrides?: Partial<SessionOptions>) => Promise<void>
  stopSession: (sessionId: string) => Promise<void>
  updateSettings: (s: AppSettings) => Promise<void>
  updateKeymaps: (k: KeymapConfig[]) => Promise<void>
  setActiveKeymapId: (id: string | null) => Promise<void>
}

const Ctx = createContext<Store | null>(null)

export function AppProvider({ children }: { children: ReactNode }): JSX.Element {
  const [devices, setDevices] = useState<DeviceInfo[]>([])
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [keymaps, setKeymaps] = useState<KeymapConfig[]>([])
  // 音频播放器缓冲参数要从 onAudioMeta（挂载时注册、闭包为旧 settings）里读最新值，用 ref 中转。
  const settingsRef = useRef<AppSettings | null>(null)
  useEffect(() => {
    settingsRef.current = settings
  }, [settings])

  /**
   * 设备列表的「到达顺序」保护。
   *
   * `devices:changed` 事件与 `listDevices` / `refreshDevices` 的回包可能**交叉到达**：
   * 例如启动时先用 invoke 拉一次列表（回包较慢），期间主进程把设备连上并推送了
   * 变更事件 —— 若随后让那条更旧的回包生效，UI 就停在「离线」，而且之后不会再有
   * 事件纠正（设备状态没变）。所以每次事件都自增序号，回包只在「期间没有新事件」
   * 时生效。
   */
  const devEventSeq = useRef(0)
  const applyDevices = useCallback((list: DeviceInfo[]) => {
    devEventSeq.current += 1
    setDevices(list)
  }, [])
  const applyDevicesReply = useCallback((list: DeviceInfo[], seenSeq: number) => {
    if (devEventSeq.current === seenSeq) setDevices(list)
  }, [])

  useEffect(() => {
    // 先订阅、后拉列表：反过来会漏掉「拉取期间到达」的变更事件
    const seenSeq = devEventSeq.current
    const offDev = window.api.onDevicesChanged(applyDevices)
    void window.api.getSettings().then(setSettings)
    void window.api.getKeymaps().then(setKeymaps)
    void window.api.listDevices().then((list) => applyDevicesReply(list, seenSeq))
    const offState = window.api.onSessionState((e) => {
      if (e.state === 'started') {
        setSessions((prev) => [
          // 按 serial 去重并置为 streaming：连接中占位无论 id 是否已换成真实 id，都统一按 serial 替换
          ...prev.filter((s) => s.serial !== e.serial),
          {
            sessionId: e.sessionId,
            serial: e.serial,
            deviceName: e.deviceName,
            width: e.width,
            height: e.height,
            codec: 'h264',
            status: 'streaming'
          }
        ])
      } else if (e.state === 'error') {
        // 主进程 sessionId(sXXXX) 与占位 id 不同，按 serial 清理（连接失败时避免僵尸占位卡 connecting）。
        setSessions((prev) => prev.filter((s) => s.serial !== e.serial))
        disposePlayer(e.sessionId)
      } else if (e.state === 'stopped') {
        // 与 started/error 保持一致，按 serial 清理：连接中服务器断开时，占位 id 可能与真实 id 不同，
        // 若仍按 sessionId 过滤会漏掉占位，导致卡片永久显示"运行中"却收不到帧。
        setSessions((prev) => prev.filter((s) => s.serial !== e.serial))
        disposePlayer(e.sessionId)
      }
    })
    const offMeta = window.api.onStreamMeta((m) => {
      setSessions((prev) =>
        prev.map((s) => (s.sessionId === m.sessionId ? { ...s, width: m.width, height: m.height, codec: m.codec } : s))
      )
    })
    // ---- 音频 ----
    // 播放器按会话独立：群控时多台设备各自出声，互不干扰。
    const offAudioMeta = window.api.onAudioMeta((m) => {
      const p = playerFor(m.sessionId)
      const s = settingsRef.current?.session
      p.configureBuffering(s?.audioBuffer ?? 0, s?.audioOutputBuffer ?? 0)
      p.configure(m.codec, m.sampleRate, m.channels)
    })
    const offAudioFrame = window.api.onAudioFrame((e) => {
      playerFor(e.sessionId).feed(e.data, e.isConfig, e.pts)
    })
    // 主进程已判定音频不可用（Android < 11 / 采集被占用 / 解析错），只关声音不动视频。
    const offAudioOff = window.api.onAudioDisabled((e) => {
      disposePlayer(e.sessionId)
    })
    return () => {
      offDev()
      offState()
      offMeta()
      offAudioMeta()
      offAudioFrame()
      offAudioOff()
      disposeAllPlayers()
    }
  }, [])

  const refreshDevices = useCallback(() => {
    // 同样防乱序：回包只在期间没有新事件时生效
    const seenSeq = devEventSeq.current
    void window.api.refreshDevices().then((list) => applyDevicesReply(list, seenSeq))
  }, [applyDevicesReply])

  const startSession = useCallback(async (serial: string, overrides?: Partial<SessionOptions>) => {
    const opts: SessionOptions = {
      ...defaultSession(),
      ...(settings?.session ?? {}),
      ...overrides
    }
    // 先用临时 id 占位（立即给用户"连接中"反馈），拿到主进程返回的真实 sessionId 后再替换。
    // 这样后续 started/error/stopped、stopSession、sendControl 都使用同一套真实 id，避免双 id 错配。
    const tempId = `pending-${serial}-${Date.now()}`
    setSessions((prev) => [
      // 按 serial 去重，防止同一设备残留旧占位导致重复建连
      ...prev.filter((s) => s.serial !== serial),
      {
        sessionId: tempId,
        serial,
        deviceName: serial,
        width: 0,
        height: 0,
        codec: opts.codec,
        status: 'connecting'
      }
    ])
    const { sessionId } = await window.api.startSession(serial, opts)
    // 主进程同步失败时返回空 id（此时已通过 error 事件按 serial 清掉占位），无需替换
    if (sessionId) {
      setSessions((prev) => prev.map((s) => (s.sessionId === tempId ? { ...s, sessionId } : s)))
    }
  }, [settings])

  const stopSession = useCallback(async (sessionId: string) => {
    await window.api.stopSession(sessionId)
    disposePlayer(sessionId)
    setSessions((prev) => prev.filter((s) => s.sessionId !== sessionId))
  }, [])

  const updateSettings = useCallback(async (s: AppSettings) => {
    setSettings(s)
    await window.api.setSettings(s)
  }, [])

  const updateKeymaps = useCallback(async (k: KeymapConfig[]) => {
    setKeymaps(k)
    await window.api.setKeymaps(k)
  }, [])

  const setActiveKeymapId = useCallback(
    async (id: string | null) => {
      if (!settings) return
      const next = { ...settings, activeKeymapId: id }
      setSettings(next)
      await window.api.setSettings(next)
    },
    [settings]
  )

  if (!settings) return <></>

  const activeKeymap = settings.activeKeymapId ? keymaps.find((k) => k.id === settings.activeKeymapId) ?? null : null

  return (
    <Ctx.Provider
      value={{
        devices,
        sessions,
        settings,
        keymaps,
        activeKeymap,
        refreshDevices,
        startSession,
        stopSession,
        updateSettings,
        updateKeymaps,
        setActiveKeymapId
      }}
    >
      {children}
    </Ctx.Provider>
  )
}

function defaultSession(): SessionOptions {
  return {
    bitRate: 8000000,
    maxFps: 0,
    maxSize: 1920,
    codec: 'h264',
    videoEncoder: '',
    crop: '',
    angle: 0,
    videoBuffer: 0,
    control: true,
    stayAwake: true,
    showTouches: false,
    powerOffOnClose: false,
    clipboardAutosync: true,
    // 与主进程 DEFAULT_SETTINGS 保持一致：默认开启音频（对齐官方 scrcpy 默认行为）。
    // 这里是渲染层兜底——settings 尚未加载完 / 字段缺失时用它拼 SessionOptions。
    audio: true,
    audioSource: 'output',
    audioCodec: 'opus',
    audioBitRate: 0,
    audioEncoder: '',
    audioDup: false,
    audioBuffer: 80,
    audioOutputBuffer: 20
  }
}

export function useApp(): Store {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useApp must be used within AppProvider')
  return ctx
}
