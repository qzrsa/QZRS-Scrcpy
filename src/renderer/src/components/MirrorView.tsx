import { useEffect, useRef, useCallback, useState } from 'react'
import type { ControlCommand, KeymapBinding, KeymapConfig, MotionEventAction } from '@shared/types'
import { H264Player } from '../decoder/h264'
import type { DecoderAcceleration } from '../decoder/h264'
import { KEYCODE, META, BUTTON, keycodeFromEventCode, normalizeKeyCode } from '../keycodes'
import { MIRROR_PADDING, fitContain, hasRealVideoSize, relativeRect } from '../videoFit'
import { recordGestureLine } from '../recordgesture'
import { recordKeyLine, stickLine, keyLine } from '../recordkey'
import type { SessionInfo } from '../store'
import { KeymapEditor, Crosshair } from './KeymapEditor'
import {
  UHID_GAMEPAD_ID,
  UHID_GAMEPAD_NAME,
  UHID_GAMEPAD_NEUTRAL_REPORT,
  UHID_GAMEPAD_PRODUCT_ID,
  UHID_GAMEPAD_REPORT_DESC,
  UHID_GAMEPAD_VENDOR_ID,
  buildGamepadReport,
  sameReport
} from '@shared/uhid'

/**
 * 取帧用的 JPEG 质量。0.85 是画质/速度的分水岭：1920×1080 一帧编码约 18ms、
 * 体积约 180KB（PNG 是 ~42ms / 1.7MB）；再降到 0.7 只省几毫秒，但小字 OCR 开始糊。
 */
const FRAME_JPEG_QUALITY = 0.85

/** 只用来改 metastate 的按键：单独按下不录，折进下一个键的第三个参数 */
const MODIFIER_CODES = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight'
])

interface Props {
  session: SessionInfo | null
  send: (cmd: ControlCommand) => void
  onError: (message: string) => void
  decoderAcceleration: DecoderAcceleration
  onStats?: (s: { renderFps: number; hardware: boolean }) => void
  /** active keymap; null = no keymap (fallback to raw Android keycode mapping) */
  keymap: KeymapConfig | null
  /** whether the visual keymap editor is open over the video */
  editing?: boolean
  /** show the rolling input debug log overlay (off by default) */
  debug?: boolean
  /** 调试日志写入文件（设置「调试时写入日志文件」；仍需 debug 打开才生效） */
  fileLog?: boolean
  /** called when the editor requests to close (save or cancel) */
  onEditClose?: () => void
  onKeymapChange?: (k: KeymapConfig) => void
  /** 脚本录制模式：true 时把用户的指针手势转成脚本代码行回传 */
  recording?: boolean
  onRecordGesture?: (codeLine: string) => void
  /** 脚本录制模式：键盘（含按键映射动作）也会转成脚本代码行回传 */
  onRecordKey?: (codeLine: string) => void
  /**
   * 手柄模拟（UHID）：true 时轮询 Web Gamepad API，把手柄状态当虚拟 Xbox 手柄投给设备。
   * 状态变化会经 onGamepadState 回调（手柄插拔提示用）。
   */
  gamepad?: boolean
  /** 手柄插拔变化（null = 当前没有手柄） */
  onGamepadState?: (state: { id: string } | null) => void
  /**
   * 画面是否随窗口大小自适应缩放（设置项 `mirrorAutoFit`，默认开）。
   * 开启时按「等比缩放 + 完整可见」算出显示尺寸写成显式像素，窗口模式与全屏都生效，
   * **画面永远不会被拉长或拉宽**（全屏原来那条 `width/height:100%` 会把竖屏流横向拉宽
   * 约 2.6 倍，实测正圆变椭圆）。关闭时回到原来的静态布局。
   */
  autoFit?: boolean
  /**
   * 视频显示缓冲 ms（设置项 `session.videoBuffer`，默认 0 = 不缓冲）。
   * 建会话时定死，改设置需重新连接才生效（与 decoderAcceleration 同一套语义）。
   */
  videoBuffer?: number
  /**
   * 宫格模式：多设备宫格里的一格。为 true 时不显示按键调试浮层、不处理键盘事件
   * （键盘动作由外层按「聚焦格」路由），只保留鼠标/触摸手势与手柄；容器改用
   * `.mirror-wrap--cell` 让父级宫格决定尺寸，而不是自己铺满 stage。
   */
  compact?: boolean
  /**
   * 键盘是否归本实例处理。宫格模式下多个 MirrorView 会各自注册 window 级 keydown，
   * 只有「聚焦的那一格」应该放行键盘，其余格子的键盘监听必须停掉，否则按一下键
   * 会广播到所有格子。单屏恒为 true；宫格由外层按 activeSerial 决定。
   */
  keyboardEnabled?: boolean
}

/**
 * Renders the scrcpy video stream and maps local input (mouse / touch / wheel /
 * keyboard) to scrcpy control messages.
 *
 * When a `keymap` is provided, keyboard events are dispatched through the
 * matching binding. Unbound keys fall back to the default Android keycode mapping.
 */
export function MirrorView({
  session,
  send,
  onError,
  decoderAcceleration,
  onStats,
  keymap,
  editing,
  debug,
  fileLog,
  onEditClose,
  onKeymapChange,
  recording,
  onRecordGesture,
  onRecordKey,
  autoFit = true,
  videoBuffer = 0,
  gamepad = false,
  onGamepadState,
  compact = false,
  keyboardEnabled = true
}: Props): JSX.Element {
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const playerRef = useRef<H264Player | null>(null)
  const mouseDownRef = useRef(false)
  /** 录制用：主键按下时的位置与时间（onPointerUp 时算手势） */
  const recordDownRef = useRef<{ x: number; y: number; time: number } | null>(null)
  /** 上一次录制动作的结束时刻：用来把两次操作之间的停顿也录成 `await wait(...)` */
  const recordLastAtRef = useRef(0)
  /** 键盘录制：按下的键 → 按下时刻/命中的映射/metastate（抬手时才知道按了多久） */
  const keyRecRef = useRef(new Map<string, { downAt: number; binding: KeymapBinding | null; metastate: number }>())
  /**
   * 摇杆录制：一个 group 共享一根手指，等最后一个方向松开才落成一条动作。
   * vectors 记这一轮按下过的**所有**方向（先松开的不能被删掉，否则 W+A 会丢一半），
   * pressed 只记当前还按着的，用来判断"是不是最后一个松开"。
   */
  const stickRecRef = useRef(
    new Map<
      string,
      {
        startAt: number
        centerX: number
        centerY: number
        radius: number
        vectors: Map<string, { dx: number; dy: number }>
        pressed: Set<string>
      }
    >()
  )
  /**
   * 键盘监听那段 effect 的依赖只有 sessionId/send（避免每次改设置都重挂监听），
   * 里面的 recording / onRecordKey 会是**首次渲染的旧闭包** → 用 ref 中转。
   */
  const recordingRef = useRef(!!recording)
  const onRecordKeyRef = useRef(onRecordKey)
  useEffect(() => {
    recordingRef.current = !!recording
    onRecordKeyRef.current = onRecordKey
  }, [recording, onRecordKey])
  const metaRef = useRef(0)
  /** per-binding runtime state for `hold` / `repeat` / `view` */
  const bindingStateRef = useRef<Map<string, BindingState>>(new Map())
  /**
   * Per-group runtime state for stick bindings (WASD).
   *
   * The whole stick is ONE finger: a single pointerId, a single interval, and a target
   * position derived from the sum of all currently-pressed direction vectors. Running one
   * interval per binding made W+A fight each other (pointer ping-ponging between the two
   * direction points) instead of combining into a 45° diagonal.
   */
  const groupStateRef = useRef<Map<string, GroupStickState>>(new Map())
  /**
   * synthetic pointer id allocator。
   * 必须避开协议保留值：mouse = -1、finger = -4（见 protocol.ts 的 pointerIdToBigInt），
   * 以及脚本引擎给用户的 0~63 正数 id。之前从 -1 开始递减 → 第一个键位绑定
   * （通常就是 WASD 摇杆）和鼠标点击撞同一个 pointerId，scrcpy 会复用同一根指针，
   * 按住 WASD 时点鼠标就失效/串手；第 4 个绑定又和触屏 'finger'(-4) 撞。
   * 从 -100 起递减，留足空间给同时按下的多个键位，且不与任何保留值重叠。
   */
  const nextPointerIdRef = useRef(-100)
  /** mirror of the active keymap, kept in a ref so the keydown handler always reads the latest */
  const keymapRef = useRef<KeymapConfig | null>(keymap)
  keymapRef.current = keymap
  /** debug state: rolling log of the last key events / touch commands sent (only when `debug`) */
  const [debugLines, setDebugLines] = useState<string[]>([])
  // 调试日志落盘：debug && 设置「调试时写入日志文件」同时开时，缓冲调试行，~1s 批量发主进程写文件
  const fileLogBufRef = useRef<string[]>([])
  const fileLogActiveRef = useRef(false)
  fileLogActiveRef.current = !!(debug && fileLog && session)
  const serialRef = useRef('')
  serialRef.current = session?.serial ?? ''
  const pushDebug = useCallback(
    (line: string): void => {
      if (!debug) return
      if (fileLogActiveRef.current) {
        // 每行带 serial 前缀：多设备日志写进同一份按天文件时仍可区分来源
        fileLogBufRef.current.push(`[${serialRef.current}] ${line}`)
        // 上限保护：IPC 通道万一阻塞也不至于无限膨胀
        if (fileLogBufRef.current.length > 2000) {
          fileLogBufRef.current.splice(0, fileLogBufRef.current.length - 2000)
        }
      }
      setDebugLines((prev) => [...prev, line].slice(-6))
    },
    [debug]
  )
  // 定时批量落盘；开关关闭/视图卸载时把缓冲里剩余的行立即发走
  useEffect(() => {
    if (!(debug && fileLog)) return
    const flush = (): void => {
      if (fileLogBufRef.current.length === 0) return
      window.api.debugLog(fileLogBufRef.current.splice(0))
    }
    const t = window.setInterval(flush, 1000)
    return () => {
      window.clearInterval(t)
      flush()
    }
  }, [debug, fileLog])

  /**
   * 按「等比缩放 + 完整可见」把画布显示尺寸写成显式像素（原理见 videoFit.ts）。
   * 画面永不被拉长/拉宽；全屏也走这里，避免竖屏流被横向拉宽。
   * 关掉「随窗口自适应」时必须清掉行内宽高，让 CSS 重新接管。
   */
  const fitCanvas = useCallback((): void => {
    const canvas = canvasRef.current
    if (!canvas) return
    if (!autoFit) {
      if (canvas.style.width || canvas.style.height) {
        canvas.style.width = ''
        canvas.style.height = ''
      }
      return
    }
    const wrap = wrapRef.current
    if (!wrap) return
    // 首帧到达前画布还是 300x150，按它铺开会先闪一个巨大的黑框
    if (!hasRealVideoSize(canvas.width, canvas.height)) return
    const box = wrap.getBoundingClientRect()
    const size = fitContain(box.width, box.height, canvas.width, canvas.height, MIRROR_PADDING)
    if (size.width <= 0 || size.height <= 0) return
    canvas.style.width = `${size.width}px`
    canvas.style.height = `${size.height}px`
  }, [autoFit])

  // fitCanvas 的依赖里有 autoFit，但下面重建解码器的 effect 依赖只有 sessionId
  // （不希望切开关就重建解码器）。若把 fitCanvas 直接交给 player.onVideoSize，切开关后会留下
  // **旧闭包** → 例如关掉设置后再旋转设备，旧闭包仍按 autoFit=true 写回行内像素，开关形同失效。
  // 用 ref 中转，保证 onVideoSize 拿到的永远是最新那一份。
  const fitCanvasRef = useRef(fitCanvas)
  useEffect(() => {
    fitCanvasRef.current = fitCanvas
  }, [fitCanvas])

  // 录制开始时清掉"上一次动作时刻"：第一下操作不该凭空多出一段 wait
  useEffect(() => {
    if (!recording) return
    recordLastAtRef.current = 0
    keyRecRef.current.clear()
    stickRecRef.current.clear()
  }, [recording])

  // stage 尺寸变化（拖窗口 / 进出全屏 / 侧栏开合）与开关切换都要重算画布显示尺寸。
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const ro = new ResizeObserver(() => fitCanvas())
    ro.observe(wrap)
    fitCanvas()
    return () => ro.disconnect()
  }, [fitCanvas])

  // (Re)create the decoder whenever the active session changes.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const player = new H264Player(canvas, { acceleration: decoderAcceleration, videoBufferMs: videoBuffer })
    player.onError = (m) => onError(m)
    player.onStats = onStats
    // 首帧 / 设备旋转 / 切会话换分辨率都会走到这里，拿到真实尺寸后立刻重算显示尺寸。
    // 走 ref 取最新实现，避免切「随窗口自适应」开关后这里还握着旧闭包（见 fitCanvasRef）。
    player.onVideoSize = () => fitCanvasRef.current()
    playerRef.current = player

    const offFrame = window.api.onFrame((e) => {
      if (session && e.sessionId === session.sessionId) {
        player.feed(e.data, e.isConfig, e.isKey)
      }
    })

    // Python 桥 / 脚本识别取帧：canvas 始终持有最后一帧（原生解码缓冲尺寸），主进程经
    // executeJavaScript 调这里的提供器拿帧（比 adb screencap 快一个量级）。
    // 语义注意：这是「投屏视频分辨率」，与 screencap 的设备原始分辨率不同源。
    //
    // 用 JPEG(q=0.85) 而不是 PNG：1920×1080 一帧 PNG 约 42ms、1.7MB base64，
    // JPEG 约 18ms、240KB。下游只做 OCR/模板匹配，不要无损画质。
    //
    // ★ 必须用同步的 toDataURL，不能用 toBlob：toBlob 的回调走任务队列，窗口被遮挡/
    //   最小化时会被 Chromium 节流到 ~1000ms（PNG/JPEG 一样慢，与编码本身无关），
    //   实测同一帧 toBlob 1038ms vs toDataURL 18ms。挂机脚本常把窗口最小化，这个差别致命。
    if (session) {
      const w = window as unknown as {
        __qzrsFrameProviders?: Record<
          string,
          () => Promise<{ width: number; height: number; data: string; mime: string }>
        >
      }
      w.__qzrsFrameProviders ??= {}
      w.__qzrsFrameProviders[session.sessionId] = async () => {
        // data:image/jpeg;base64,xxxx
        const url = canvas.toDataURL('image/jpeg', FRAME_JPEG_QUALITY)
        const comma = url.indexOf(',')
        if (comma < 0) throw new Error('canvas.toDataURL 返回空')
        const semi = url.indexOf(';')
        const mime = semi > 5 ? url.slice(5, semi) : 'image/jpeg'
        return { width: canvas.width, height: canvas.height, data: url.slice(comma + 1), mime }
      }
    }

    // 切回一个已在推流的会话（或初次连接由 connecting→streaming 重建解码器）时，
    // 设备只在流启动时发一次 SPS/PPS config，新建的解码器收不到 config 会一直黑屏。
    // 主动 resetVideo 让设备立即重发 config + 关键帧（官方为"新增播放器"设计的机制）。
    // 直接 sendControl 而非走 send()，避免群控开启时被广播到所有会话。
    if (session && session.status === 'streaming') {
      window.api.sendControl(session.sessionId, { type: 'resetVideo' })
    }

    return () => {
      offFrame()
      player.dispose()
      playerRef.current = null
      if (session) {
        const w = window as unknown as { __qzrsFrameProviders?: Record<string, unknown> }
        if (w.__qzrsFrameProviders) delete w.__qzrsFrameProviders[session.sessionId]
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.sessionId])

  // ---- 手柄模拟（UHID）----
  // 用 Web Gamepad API 轮询手柄，把手柄状态编码成 15 字节 HID 报告，经 scrcpy 的
  // UHID_INPUT 发给设备端内核注册的虚拟 Xbox 手柄。设备端看到的是真手柄：
  // 摇杆是 axis 事件（按键注入做不到）、多按钮同时按、支持游戏内震动识别。
  //
  // 只在「状态真的变了」时发控制消息（sameReport），静止时零流量；
  // 会话结束/关开关时补一条 UHID_DESTROY，否则设备端会一直挂着一只假手柄。
  useEffect(() => {
    if (!gamepad || !session) return
    let raf = 0
    let created = false
    let lastReport: number[] | null = null
    let lastPadId: string | null = null

    const destroy = (): void => {
      if (!created) return
      created = false
      send({ type: 'uhidDestroy', id: UHID_GAMEPAD_ID })
    }

    const create = (): void => {
      if (created) return
      created = true
      lastReport = null
      send({
        type: 'uhidCreate',
        id: UHID_GAMEPAD_ID,
        vendorId: UHID_GAMEPAD_VENDOR_ID,
        productId: UHID_GAMEPAD_PRODUCT_ID,
        name: UHID_GAMEPAD_NAME,
        reportDesc: [...UHID_GAMEPAD_REPORT_DESC]
      })
    }

    const tick = (): void => {
      raf = requestAnimationFrame(tick)
      const list = typeof navigator.getGamepads === 'function' ? navigator.getGamepads() : []
      let pad: Gamepad | null = null
      for (const p of list) {
        if (p && p.connected) {
          pad = p
          break
        }
      }
      if (!pad) {
        destroy()
        if (lastPadId !== null) {
          lastPadId = null
          onGamepadState?.(null)
        }
        return
      }
      create()
      if (pad.id !== lastPadId) {
        lastPadId = pad.id
        onGamepadState?.({ id: pad.id })
      }
      const report = buildGamepadReport(pad)
      if (sameReport(lastReport, report)) return
      lastReport = report
      send({ type: 'uhidInput', id: UHID_GAMEPAD_ID, data: report })
    }

    // 窗口被隐藏时 requestAnimationFrame 会停摆（不管游戏在不在前台），
    // 这时若用户还按着某个键，设备端就会卡在那个状态上 —— 立刻补一份中性报告清场。
    const onVisibility = (): void => {
      if (document.visibilityState !== 'hidden' || !created) return
      lastReport = [...UHID_GAMEPAD_NEUTRAL_REPORT]
      send({ type: 'uhidInput', id: UHID_GAMEPAD_ID, data: [...UHID_GAMEPAD_NEUTRAL_REPORT] })
    }
    document.addEventListener('visibilitychange', onVisibility)

    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('visibilitychange', onVisibility)
      destroy()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gamepad, session?.sessionId, send])

  const toVideo = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current
    if (!canvas || !canvas.width || !canvas.height) return { x: 0, y: 0, w: 1, h: 1 }
    const rect = canvas.getBoundingClientRect()
    const x = ((clientX - rect.left) / rect.width) * canvas.width
    const y = ((clientY - rect.top) / rect.height) * canvas.height
    return { x, y, w: canvas.width, h: canvas.height }
  }, [])

  /**
   * Convert normalized [0..1] coordinates to absolute pixel coords of the underlying video.
   */
  const normToVideo = useCallback((nx: number, ny: number) => {
    const canvas = canvasRef.current
    if (!canvas || !canvas.width || !canvas.height) return { x: 0, y: 0, w: 1, h: 1 }
    return { x: nx * canvas.width, y: ny * canvas.height, w: canvas.width, h: canvas.height }
  }, [])

  const pointerId = (type: string): 'mouse' | 'finger' => (type === 'mouse' ? 'mouse' : 'finger')

  /** Build a touch command using the canvas (video) coordinate space. */
  const touch = (action: MotionEventAction, x: number, y: number, w: number, h: number, pid: 'mouse' | 'finger' | number, buttons = 0, pressure = 1): void => {
    send({ type: 'touch', action, pointerId: pid, x, y, width: w, height: h, pressure, buttons })
    // debug surface
    const actionName = ['DOWN', 'UP', 'MOVE', 'CANCEL', 'OUTSIDE', 'POINTER_DOWN', 'POINTER_UP', 'HOVER_MOVE'][action] ?? String(action)
    pushDebug(`touch ${actionName} (${x.toFixed(0)},${y.toFixed(0)}) pid=${pid}`)
  }

  /** Send an Android keycode event. */
  const keycode = (action: 0 | 1, kc: number, meta = 0): void => {
    send({ type: 'keycode', action, keycode: kc, repeat: 0, metastate: meta })
  }

  /**
   * Cancel any in-flight timers for a binding (called on keyup, or before starting a new binding).
   */
  const cancelBindingTimers = (bindingKey: string): void => {
    const st = bindingStateRef.current.get(bindingKey)
    if (!st) return
    if (st.tickTimer !== undefined) clearInterval(st.tickTimer)
    if (st.autoTimer !== undefined) clearTimeout(st.autoTimer)
    bindingStateRef.current.delete(bindingKey)
  }

  /** All cleanup of binding + stick timers when the active session changes. */
  useEffect(() => {
    const m = bindingStateRef.current
    for (const st of m.values()) {
      if (st.tickTimer !== undefined) clearInterval(st.tickTimer)
      if (st.autoTimer !== undefined) clearTimeout(st.autoTimer)
    }
    m.clear()

    const g = groupStateRef.current
    for (const gs of g.values()) {
      if (gs.tickTimer !== undefined) clearInterval(gs.tickTimer)
    }
    g.clear()
  }, [session?.sessionId])

  /**
   * 激活方案被切换 / 取消激活时，把所有还按着的虚拟手指抬起（UP）并清掉定时器。
   * 否则取消激活后 hold/repeat/view 与 WASD 摇杆会永久卡在「按住」状态——
   * keyup 走的是按旧映射匹配，映射没了（或换了）就匹配不到任何 binding，手指永不抬起。
   * 用 ref 持有最新释放函数，effect 只依赖方案 id（编辑保存不触发，切换/取消才触发）。
   */
  const releaseKeymapStateRef = useRef<() => void>(() => {})
  releaseKeymapStateRef.current = () => {
    const canvas = canvasRef.current
    const dims = canvas && canvas.width ? { w: canvas.width, h: canvas.height } : { w: 1, h: 1 }
    const m = bindingStateRef.current
    for (const st of m.values()) {
      if (st.tickTimer !== undefined) clearInterval(st.tickTimer)
      if (st.autoTimer !== undefined) clearTimeout(st.autoTimer)
      // 手指抬到它当前所在的位置（view/repeat 的 curX/curY 会随 tick 移动）
      touch(1, st.curX, st.curY, dims.w, dims.h, st.pointerId, 0, 0)
    }
    m.clear()
    const g = groupStateRef.current
    for (const gs of g.values()) {
      if (gs.tickTimer !== undefined) clearInterval(gs.tickTimer)
      touch(1, gs.curX, gs.curY, dims.w, dims.h, gs.pointerId, 0, 0)
    }
    g.clear()
  }
  const activeKeymapId = keymap?.id ?? null
  useEffect(() => {
    // cleanup 在方案 id 变化 / 视图卸载时执行（含卸载：关投屏窗口时也把按住的手指放掉）
    return () => releaseKeymapStateRef.current()
  }, [activeKeymapId])

  /**
   * Compute the stick center (normalized) from a group of bindings.
   * For a classic WASD pad, this is the geometric center of the 4 keys.
   */
  const computeGroupCenter = useCallback((groupId: string): { x: number; y: number } => {
    const km = keymapRef.current
    const groupBindings = km ? km.bindings.filter((b) => b.groupId === groupId) : []
    if (groupBindings.length === 0) return { x: 0.5, y: 0.5 }
    const x = groupBindings.reduce((s, b) => s + b.x, 0) / groupBindings.length
    const y = groupBindings.reduce((s, b) => s + b.y, 0) / groupBindings.length
    return { x, y }
  }, [])

  /**
   * Stick radius for a group: max distance from the group center to any of its bindings.
   * Combined directions are clamped to this so W+A lands on the rim at 45°, not outside.
   */
  const computeGroupRadius = useCallback((groupId: string): number => {
    const km = keymapRef.current
    const groupBindings = km ? km.bindings.filter((b) => b.groupId === groupId) : []
    if (groupBindings.length === 0) return 0.06
    const cx = groupBindings.reduce((s, b) => s + b.x, 0) / groupBindings.length
    const cy = groupBindings.reduce((s, b) => s + b.y, 0) / groupBindings.length
    const r = Math.max(...groupBindings.map((b) => Math.hypot(b.x - cx, b.y - cy)))
    return Math.max(0.01, r)
  }, [])

  /** Recompute the combined direction vector from all currently pressed directions. */
  const updateStickVector = useCallback((gs: GroupStickState): void => {
    let vx = 0
    let vy = 0
    for (const v of gs.vectors.values()) {
      vx += v.dx
      vy += v.dy
    }
    // Clamp to the rim: W+A sums to (-R,-R) with length R·√2; normalize back to R
    // so the result is a true 45° direction that stays inside the stick circle.
    const len = Math.hypot(vx, vy)
    if (len > gs.maxRadius) {
      vx = (vx / len) * gs.maxRadius
      vy = (vy / len) * gs.maxRadius
    }
    gs.vx = vx
    gs.vy = vy
  }, [])

  /**
   * One tick for the whole stick: ease the single pointer toward the combined target
   * and emit a MOVE. Running this once per group (instead of once per binding) is what
   * stops W+A from ping-ponging between two direction points.
   */
  const tickStick = (gid: string): void => {
    const gs = groupStateRef.current.get(gid)
    if (!gs) return
    const target = normToVideo(clamp01(gs.centerX + gs.vx), clamp01(gs.centerY + gs.vy))
    gs.curX += (target.x - gs.curX) * 0.35
    gs.curY += (target.y - gs.curY) * 0.35
    touch(2, gs.curX, gs.curY, target.w, target.h, gs.pointerId, 0, 1)
  }

  /**
   * Dispatch a keydown through the active keymap.
   * Returns true if the key was handled by a binding.
   */
  const dispatchKeymapDown = (binding: KeymapBinding): boolean => {
    const stateKey = `${binding.key}|${binding.action}|${binding.x}|${binding.y}`
    const st = bindingStateRef.current.get(stateKey)
    if (st) return true // already active

    const px = normToVideo(binding.x, binding.y)

    // Group bindings (WASD stick): ONE finger for the whole pad.
    //   - First pressed direction: DOWN at the stick center, then a single interval eases
    //     the pointer out to that direction.
    //   - Additional directions: add their vector to the group; the same interval retargets
    //     to the combined (diagonal) point. W+A therefore moves up-left at 45°.
    if (binding.groupId) {
      const gid = binding.groupId
      let gs = groupStateRef.current.get(gid)

      if (!gs) {
        const center = computeGroupCenter(gid)
        const centerPx = normToVideo(center.x, center.y)
        const pid = nextPointerIdRef.current
        nextPointerIdRef.current -= 1
        gs = {
          pointerId: pid,
          centerX: center.x,
          centerY: center.y,
          maxRadius: computeGroupRadius(gid),
          vx: 0,
          vy: 0,
          curX: centerPx.x,
          curY: centerPx.y,
          vectors: new Map()
        }
        groupStateRef.current.set(gid, gs)
        // 手指在摇杆中心按下
        touch(0, centerPx.x, centerPx.y, centerPx.w, centerPx.h, pid, 0, 1)
        // 单一 interval 负责所有后续移动（每 33ms，约 30fps）
        gs.tickTimer = window.setInterval(() => tickStick(gid), 33)
      }

      gs.vectors.set(stateKey, { dx: binding.x - gs.centerX, dy: binding.y - gs.centerY })
      updateStickVector(gs)
      return true
    }

    // Non-group bindings use an independent pointerId.
    const pid = nextPointerIdRef.current
    nextPointerIdRef.current -= 1
    const newSt: BindingState = { pointerId: pid, curX: px.x, curY: px.y }

    switch (binding.action) {
      case 'tap': {
        touch(0, px.x, px.y, px.w, px.h, pid, 0, 1)
        const dur = Math.max(0, binding.duration)
        if (dur > 0) {
          newSt.autoTimer = window.setTimeout(() => {
            touch(1, px.x, px.y, px.w, px.h, pid, 0, 0)
            bindingStateRef.current.delete(stateKey)
          }, dur)
          bindingStateRef.current.set(stateKey, newSt)
        } else {
          touch(1, px.x, px.y, px.w, px.h, pid, 0, 0)
          return true // fire-and-forget
        }
        break
      }
      case 'hold': {
        touch(0, px.x, px.y, px.w, px.h, pid, 0, 1)
        bindingStateRef.current.set(stateKey, newSt)
        break
      }
      case 'repeat': {
        touch(0, px.x, px.y, px.w, px.h, pid, 0, 1)
        const interval = Math.max(20, binding.repeatMs || 100)
        newSt.tickTimer = window.setInterval(() => {
          const cur = bindingStateRef.current.get(stateKey)
          if (!cur) return
          touch(1, cur.curX, cur.curY, px.w, px.h, pid, 0, 0)
          window.setTimeout(() => {
            const cur2 = bindingStateRef.current.get(stateKey)
            if (cur2) touch(0, cur2.curX, cur2.curY, px.w, px.h, pid, 0, 1)
          }, 30)
        }, interval)
        bindingStateRef.current.set(stateKey, newSt)
        break
      }
      case 'view': {
        touch(0, px.x, px.y, px.w, px.h, pid, 0, 1)
        const interval = Math.max(16, binding.repeatMs || 50)
        newSt.tickN = 0
        newSt.tickTimer = window.setInterval(() => {
          const cur = bindingStateRef.current.get(stateKey)
          if (!cur) return
          // advance position by (dx, dy) per tick; dx,dy are normalized per tick
          cur.tickN = (cur.tickN ?? 0) + 1
          const nx = Math.min(1, Math.max(0, binding.x + binding.viewDx * cur.tickN))
          const ny = Math.min(1, Math.max(0, binding.y + binding.viewDy * cur.tickN))
          const next = normToVideo(nx, ny)
          cur.curX = next.x
          cur.curY = next.y
          touch(2, next.x, next.y, px.w, px.h, pid, 0, 1)
        }, interval)
        bindingStateRef.current.set(stateKey, newSt)
        break
      }
      case 'swipe': {
        touch(0, px.x, px.y, px.w, px.h, pid, 0, 1)
        const dur = Math.max(20, binding.duration || 200)
        const ex = binding.x2 * px.w
        const ey = binding.y2 * px.h
        const start = performance.now()
        const step = (): void => {
          const t = (performance.now() - start) / dur
          if (t >= 1) {
            touch(1, ex, ey, px.w, px.h, pid, 0, 0)
            bindingStateRef.current.delete(stateKey)
            return
          }
          const cx = px.x + (ex - px.x) * t
          const cy = px.y + (ey - px.y) * t
          touch(2, cx, cy, px.w, px.h, pid, 0, 1)
          requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
        return true // one-shot
      }
      case 'keycode': {
        keycode(0, binding.keycode)
        return true
      }
    }
    return true
  }

  /** Dispatch a keyup through the active keymap. */
  const dispatchKeymapUp = (binding: KeymapBinding): void => {
    if (binding.action === 'keycode') {
      keycode(1, binding.keycode)
      return
    }
    if (binding.action === 'tap') return // already self-released
    if (binding.action === 'swipe') return // already self-released
    const stateKey = `${binding.key}|${binding.action}|${binding.x}|${binding.y}`

    // Group stick: drop this direction's vector; if others remain, retarget; else lift at center.
    // MUST run before the bindingStateRef guard below — group state lives only in
    // groupStateRef (keydown never writes bindingStateRef for group bindings), so checking
    // bindingStateRef first would swallow every WASD keyup and the stick would never release.
    if (binding.groupId) {
      const gid = binding.groupId
      const gs = groupStateRef.current.get(gid)
      if (!gs) return
      gs.vectors.delete(stateKey)
      if (gs.vectors.size === 0) {
        // 所有方向都松开 → 手指在中心点抬起
        if (gs.tickTimer !== undefined) window.clearInterval(gs.tickTimer)
        const center = normToVideo(gs.centerX, gs.centerY)
        touch(1, center.x, center.y, center.w, center.h, gs.pointerId, 0, 0)
        groupStateRef.current.delete(gid)
      } else {
        updateStickVector(gs)
      }
      return
    }

    const st = bindingStateRef.current.get(stateKey)
    if (!st) return
    cancelBindingTimers(stateKey)

    const px = normToVideo(binding.x, binding.y)
    touch(1, st.curX, st.curY, px.w, px.h, st.pointerId, 0, 0)
  }

  /**
   * 键盘录制：一次 keydown/keyup → 一行（或几行）脚本。
   *
   * 规则本身全在 recordkey.ts 的纯函数里（可单测），这里只负责
   * 「什么时候录、按了多久、摇杆怎么攒」这些必须贴着运行时状态的判断。
   *
   * 注意：这个函数被上面的键盘 effect 以**首次渲染的闭包**持有，所以
   * 它只能用 ref，不许直接读 props/state（recording、onRecordKey 都走 ref）。
   */
  const recordKey = (phase: 'down' | 'up', e: KeyboardEvent, binding: KeymapBinding | null): void => {
    if (!recordingRef.current) return
    const emit = onRecordKeyRef.current
    if (!emit) return
    // 没命中映射的修饰键不单独录：它们的作用已经折进下一个键的 metastate
    //（Ctrl+E → key('E', 0, 4096)），再录一条 CTRL_LEFT 反而会让脚本多按一个键。
    // 但如果修饰键**有映射**（比如把 Ctrl 映射成游戏里的技能键），那是用户特意配的
    // 动作，必须照录——所以这里要用 binding 判断，不能只看键名。
    if (!binding && MODIFIER_CODES.has(e.code)) return
    if (phase === 'down' && e.repeat) return

    const canvas = canvasRef.current
    const videoW = canvas?.width ?? 0
    const videoH = canvas?.height ?? 0
    const now = Date.now()

    // ---- 摇杆（groupId）：按住期间各方向只是往同一根手指上叠向量 ----
    if (binding?.groupId) {
      const gid = binding.groupId
      if (phase === 'down') {
        let g = stickRecRef.current.get(gid)
        if (!g) {
          // 中心与半径跟 dispatchKeymapDown 用同一套算法，否则录出来的落点会偏
          const km = keymapRef.current
          const group = km ? km.bindings.filter((b) => b.groupId === gid) : []
          const cx = group.length ? group.reduce((s, b) => s + b.x, 0) / group.length : 0.5
          const cy = group.length ? group.reduce((s, b) => s + b.y, 0) / group.length : 0.5
          const radius = Math.max(
            0.01,
            group.length ? Math.max(...group.map((b) => Math.hypot(b.x - cx, b.y - cy))) : 0.06
          )
          g = { startAt: now, centerX: cx, centerY: cy, radius, vectors: new Map(), pressed: new Set() }
          stickRecRef.current.set(gid, g)
        }
        g.vectors.set(binding.id, { dx: binding.x - g.centerX, dy: binding.y - g.centerY })
        g.pressed.add(binding.id)
        return
      }
      const g = stickRecRef.current.get(gid)
      if (!g) return
      g.pressed.delete(binding.id)
      if (g.pressed.size > 0) return // 还有别的方向按着 → 这一下不算完整动作
      stickRecRef.current.delete(gid)
      let vx = 0
      let vy = 0
      for (const v of g.vectors.values()) {
        vx += v.dx
        vy += v.dy
      }
      // 和 updateStickVector 一样把合力夹到摇杆边缘（W+A 落在 45° 而不是圆外）
      const len = Math.hypot(vx, vy)
      if (len > g.radius) {
        vx = (vx / len) * g.radius
        vy = (vy / len) * g.radius
      }
      const line = stickLine({
        downAt: g.startAt,
        lastAt: recordLastAtRef.current,
        now,
        centerX: g.centerX,
        centerY: g.centerY,
        dx: vx,
        dy: vy,
        videoW,
        videoH
      })
      recordLastAtRef.current = line.at
      emit(line.code)
      return
    }

    const keycode = keycodeFromEventCode(e.code)

    if (phase === 'down') {
      // 按下时先记着：按住多久要等抬手才知道（tap/swipe 这类自带时长的一按就录完）
      keyRecRef.current.set(e.code, { downAt: now, binding, metastate: metaRef.current })
      const line = recordKeyLine({
        phase: 'down',
        keycode,
        binding,
        downAt: now,
        lastAt: recordLastAtRef.current,
        now,
        metastate: metaRef.current,
        videoW,
        videoH
      })
      if (!line) return
      keyRecRef.current.delete(e.code)
      recordLastAtRef.current = line.at
      emit(line.code)
      return
    }

    const rec = keyRecRef.current.get(e.code)
    keyRecRef.current.delete(e.code)
    if (!rec) return
    const line = recordKeyLine({
      phase: 'up',
      keycode,
      binding: rec.binding,
      downAt: rec.downAt,
      lastAt: recordLastAtRef.current,
      now,
      metastate: rec.metastate,
      videoW,
      videoH
    })
    if (!line) return
    recordLastAtRef.current = line.at
    emit(line.code)
  }

  /** 录制：右键 BACK / 中键 HOME 这种「一次点击 = 一个按键」的操作 */
  const recordSimpleKey = (keycode: number): void => {
    if (!recordingRef.current) return
    const emit = onRecordKeyRef.current
    if (!emit) return
    const now = Date.now()
    const line = keyLine({ keycode, holdMs: 0, metastate: 0, downAt: now, lastAt: recordLastAtRef.current, now })
    recordLastAtRef.current = line.at
    emit(line.code)
  }

  // Keyboard listeners on the window (input works even when canvas not hovered).
  useEffect(() => {
    // 宫格里非聚焦的格子不放行键盘：每个实例都会注册 window 级 keydown，
    // 不挡掉的话按一下键 N 个格子各发一遍。
    if (!keyboardEnabled) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!session) return
      // Skip if focus is on an input/textarea — let native handlers deal with it
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement)?.contentEditable === 'true') return
      // track modifiers for metastate
      if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') metaRef.current |= META.SHIFT_ON
      else if (e.code === 'ControlLeft' || e.code === 'ControlRight') metaRef.current |= META.CTRL_ON
      else if (e.code === 'AltLeft' || e.code === 'AltRight') metaRef.current |= META.ALT_ON

      const km = keymapRef.current
      if (km) {
        const matches = km.bindings.filter((b) => normalizeKeyCode(b.key) === e.code)
        const canvas = canvasRef.current
        const csize = canvas ? `${canvas.width}x${canvas.height}` : 'no-canvas'
        if (matches.length > 0) {
          e.preventDefault()
          const b0 = matches[0]
          const gid = b0.groupId ? ` group=${b0.groupId.slice(-4)}` : ''
          pushDebug(`HIT ${e.code} → ${b0.action}${gid} @ (${b0.x.toFixed(2)},${b0.y.toFixed(2)}) canvas=${csize}`)
          recordKey('down', e, b0)
          for (const b of matches) dispatchKeymapDown(b)
          return
        } else {
          pushDebug(`keydown ${e.code} | no match | ${km.name}(${km.bindings.length}) keys=${km.bindings.map((b) => normalizeKeyCode(b.key)).join(',')}`)
        }
      } else {
        pushDebug(`keydown ${e.code} | NO ACTIVE KEYMAP (勾选「激活」并保存映射)`)
      }

      // No keymap or no matching binding → fall back to raw Android keycode mapping.
      const kc = keycodeFromEventCode(e.code)
      if (kc == null) return
      e.preventDefault()
      recordKey('down', e, null)
      send({ type: 'keycode', action: 0, keycode: kc, repeat: e.repeat ? 1 : 0, metastate: metaRef.current })
    }
    const onKeyUp = (e: KeyboardEvent): void => {
      if (!session) return
      if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') metaRef.current &= ~META.SHIFT_ON
      else if (e.code === 'ControlLeft' || e.code === 'ControlRight') metaRef.current &= ~META.CTRL_ON
      else if (e.code === 'AltLeft' || e.code === 'AltRight') metaRef.current &= ~META.ALT_ON

      const km = keymapRef.current
      if (km) {
        const matches = km.bindings.filter((b) => normalizeKeyCode(b.key) === e.code)
        if (matches.length > 0) {
          e.preventDefault()
          recordKey('up', e, matches[0])
          for (const b of matches) dispatchKeymapUp(b)
          return
        }
      }

      const kc = keycodeFromEventCode(e.code)
      if (kc == null) return
      e.preventDefault()
      recordKey('up', e, null)
      send({ type: 'keycode', action: 1, keycode: kc, repeat: 0, metastate: metaRef.current })
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.sessionId, send, keyboardEnabled])

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!session) return
    if (e.pointerType === 'mouse') {
      if (e.button === 2) {
        // right click → BACK（录制时落成 key('BACK')，回放不需要鼠标）
        recordSimpleKey(KEYCODE.BACK)
        send({ type: 'keycode', action: 0, keycode: KEYCODE.BACK, repeat: 0, metastate: 0 })
        send({ type: 'keycode', action: 1, keycode: KEYCODE.BACK, repeat: 0, metastate: 0 })
        return
      }
      if (e.button === 1) {
        // middle click → HOME
        recordSimpleKey(KEYCODE.HOME)
        send({ type: 'keycode', action: 0, keycode: KEYCODE.HOME, repeat: 0, metastate: 0 })
        send({ type: 'keycode', action: 1, keycode: KEYCODE.HOME, repeat: 0, metastate: 0 })
        return
      }
    }
    const p = toVideo(e.clientX, e.clientY)
    mouseDownRef.current = true
    ;(e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId)
    // 录制：记录主键按下的起点（右键/中键的 BACK/HOME 不录——脚本里用 key('BACK') 更清晰）
    if (recording && e.button === 0) {
      recordDownRef.current = { x: p.x, y: p.y, time: Date.now() }
    }
    send({ type: 'touch', action: 0, pointerId: pointerId(e.pointerType), x: p.x, y: p.y, width: p.w, height: p.h, pressure: 1, buttons: BUTTON.PRIMARY })
  }

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!session) return
    const p = toVideo(e.clientX, e.clientY)
    if (e.pointerType === 'mouse' && !mouseDownRef.current) {
      // hover move
      send({ type: 'touch', action: 7, pointerId: 'mouse', x: p.x, y: p.y, width: p.w, height: p.h, pressure: 0, buttons: 0 })
      return
    }
    send({ type: 'touch', action: 2, pointerId: pointerId(e.pointerType), x: p.x, y: p.y, width: p.w, height: p.h, pressure: 1, buttons: BUTTON.PRIMARY })
  }

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!session) return
    if (e.pointerType === 'mouse' && (e.button === 2 || e.button === 1)) return
    const p = toVideo(e.clientX, e.clientY)
    mouseDownRef.current = false
    // 录制：按下手势分类（点击 / 长按 / 滑动）→ 转成一行脚本代码
    const down = recordDownRef.current
    recordDownRef.current = null
    if (recording && down && onRecordGesture) {
      // 间隔/点击/长按/滑动的判定都在 recordGestureLine 里（纯函数，可单测）
      const g = recordGestureLine({ down, up: p, now: Date.now(), lastAt: recordLastAtRef.current })
      recordLastAtRef.current = g.at
      // 一次手势 = 一条记录（有停顿时是两行代码），别让"已录 N 个动作"把 wait 也算成动作
      onRecordGesture(g.code)
    }
    send({ type: 'touch', action: 1, pointerId: pointerId(e.pointerType), x: p.x, y: p.y, width: p.w, height: p.h, pressure: 0, buttons: 0 })
  }

  const onWheel = (e: React.WheelEvent<HTMLCanvasElement>): void => {
    if (!session) return
    e.preventDefault()
    let dx = e.deltaX
    let dy = e.deltaY
    if (e.deltaMode === 0) {
      dx /= 100
      dy /= 100
    } else if (e.deltaMode === 2) {
      dx *= 16
      dy *= 16
    }
    const p = toVideo(e.clientX, e.clientY)
    send({
      type: 'scroll',
      x: p.x,
      y: p.y,
      width: p.w,
      height: p.h,
      hScroll: dx,
      vScroll: -dy,
      buttons: mouseDownRef.current ? BUTTON.PRIMARY : 0
    })
  }

  const onContextMenu = (e: React.MouseEvent): void => e.preventDefault()

  return (
    // ⚠️ 全屏也要带 --fit：wrap 必须有确定的宽高，否则它是内容尺寸、跟着画布变，
    //    fitCanvas 量它再写画布就成了循环引用（画布变→wrap 变→RO 再触发→再量…）。
    <div className={`mirror-wrap${compact ? ' mirror-wrap--cell' : ''}${autoFit ? ' mirror-wrap--fit' : ''}`} ref={wrapRef}>
      <canvas
        ref={canvasRef}
        className="mirror-canvas"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={() => (mouseDownRef.current = false)}
        onWheel={onWheel}
        onContextMenu={onContextMenu}
      />
      {keymap && keymap.overlays.length > 0 && (
        <KeymapOverlayLayer keymap={keymap} videoRef={canvasRef} />
      )}
      {editing && keymap && onKeymapChange && (
        <KeymapEditor
          keymap={keymap}
          containerRef={wrapRef}
          videoRef={canvasRef}
          onChange={onKeymapChange}
          onClose={onEditClose ?? (() => { /* noop */ })}
        />
      )}
      {debug && !compact && debugLines.length > 0 && (
        <div className="mirror-debug-overlay">
          {debugLines.map((l, i) => (
            <div key={i}>{l}</div>
          ))}
        </div>
      )}
    </div>
  )
}

interface BindingState {
  pointerId: 'mouse' | 'finger' | number
  tickTimer?: number
  autoTimer?: number
  curX: number
  curY: number
  /** view action: tick counter for accumulating viewDx/viewDy offset */
  tickN?: number
}

/**
 * Runtime state for one compound stick (WASD group).
 * The whole group behaves as a single finger: one pointerId, one interval, one target
 * derived from the vector sum of all currently pressed directions.
 */
interface GroupStickState {
  pointerId: number
  /** stick center in normalized coords */
  centerX: number
  centerY: number
  /** max deflection from center, in normalized units (clamps diagonals to the rim) */
  maxRadius: number
  /** combined direction offset from center, normalized coords */
  vx: number
  vy: number
  /** current pointer position in video pixels (eased toward the target) */
  curX: number
  curY: number
  /** per-binding (stateKey) offset vector relative to center */
  vectors: Map<string, { dx: number; dy: number }>
  tickTimer?: number
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v))

/**
 * Draws the passive overlay buttons (准星 etc.) on top of the video canvas.
 * Pure visual; does not consume pointer events.
 *
 * 覆盖层用百分比定位，百分比基准必须是**画布**（= 画面），不能是整个 `.mirror-wrap`：
 * wrap 现在铺满 stage（见 videoFit.ts），若按父级尺寸铺开，准星会以 stage 为基准整体偏移。
 */
function KeymapOverlayLayer({
  keymap,
  videoRef
}: {
  keymap: KeymapConfig
  videoRef: React.RefObject<HTMLCanvasElement | null>
}): JSX.Element {
  const layerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const layer = layerRef.current
    if (!layer) return
    const parent = layer.parentElement
    if (!parent) return
    const update = (): void => {
      const video = videoRef.current
      if (!video) return
      const r = relativeRect(parent.getBoundingClientRect(), video.getBoundingClientRect())
      layer.style.left = `${r.left}px`
      layer.style.top = `${r.top}px`
      layer.style.width = `${r.width}px`
      layer.style.height = `${r.height}px`
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(parent)
    if (videoRef.current) ro.observe(videoRef.current)
    return () => ro.disconnect()
  }, [videoRef])

  return (
    <div ref={layerRef} className="keymap-overlay-layer" aria-hidden="true">
      {keymap.overlays.map((o) => (
        <div
          key={o.id}
          className="keymap-overlay"
          style={{
            left: `${o.x * 100}%`,
            top: `${o.y * 100}%`,
            width: `${o.radius * 200}%`,
            height: `${o.radius * 200}%`,
            transform: 'translate(-50%, -50%)'
          }}
        >
          <Crosshair />
        </div>
      ))}
    </div>
  )
}