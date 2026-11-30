import { useCallback, useEffect, useRef, useState } from 'react'
import type { ControlCommand, KeymapConfig, SessionStats, AppSettings, UpdateSnapshot } from '@shared/types'
import { useApp } from './store'
import { DeviceSidebar } from './components/DeviceSidebar'
import { MirrorView } from './components/MirrorView'
import { Toolbar } from './components/Toolbar'
import { SettingsPanel } from './components/SettingsPanel'
import { ConnectDialog } from './components/ConnectDialog'
import { KeymapPanel } from './components/KeymapPanel'
import { ToolsPanel } from './components/ToolsPanel'
import { ScriptPanel } from './components/ScriptPanel'
import { ClipboardDialog } from './components/ClipboardDialog'
import { StatsOverlay } from './components/StatsOverlay'
import { IconPhone, IconFullscreen, IconGrid } from './components/icons'
import { useStageFileDrop, pushFilesToDevice, DROP_TARGET } from './filedrop'

type Panel = 'settings' | 'keymap' | 'tools' | 'script'

interface Toast {
  msg: string
  type: 'info' | 'error' | 'success'
}

export default function App(): JSX.Element {
  const { devices, sessions, settings, activeKeymap, keymaps, startSession, stopSession, updateSettings, updateKeymaps, setActiveKeymapId } = useApp()
  const [activeSerial, setActiveSerial] = useState<string | null>(null)
  const [panel, setPanel] = useState<Panel | null>(null)
  /** 设置页要滚到的分区 id：侧栏「发现新版本」直接定位到「软件更新」 */
  const [settingsFocus, setSettingsFocus] = useState<string | null>(null)
  const [keymapEditing, setKeymapEditing] = useState(false)
  const [connectOpen, setConnectOpen] = useState(false)
  const [clipboardOpen, setClipboardOpen] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  /** 多设备宫格：把全部投屏会话并排铺开，点某格聚焦回单屏 */
  const [gridView, setGridView] = useState(false)
  const [recording, setRecording] = useState(false)
  const [screenshot, setScreenshot] = useState<string | null>(null)
  const [toast, setToast] = useState<Toast | null>(null)
  const [statsOpen, setStatsOpen] = useState(false)
  // 脚本录制：录制中把 MirrorView 的手势转成代码行累积，停止后回传 ScriptPanel
  const [scriptRecording, setScriptRecording] = useState(false)
  const [recordLines, setRecordLines] = useState<string[]>([])
  const [recordedCode, setRecordedCode] = useState<string | null>(null)
  /**
   * 正在跑的脚本（App 级）：脚本面板是个抽屉，关掉之后面板里的运行状态就没了，
   * 用户会「找不到停止按钮」——所以运行状态必须由常驻的 App 持有，
   * 投屏区顶部常驻一条「脚本运行中 · 停止」。
   */
  const [scriptRuns, setScriptRuns] = useState<{ runId: string; scriptId: string; name: string }[]>([])
  /**
   * 最近一条脚本日志（只用于投屏区那条常驻提示）。
   * 循环间隔几十秒到一小时时，面板关掉就只剩这条条了 —— 带它用户才能判断
   * "还在等"还是"已经死了"（引擎每 5 分钟打一行倒计时）。
   */
  const [scriptLog, setScriptLog] = useState('')
  /** Python 脚本同理：面板关掉后也要能停（它们是独立进程，更需要这个入口） */
  const [pyRuns, setPyRuns] = useState<{ runId: string; name: string }[]>([])
  const [netStats, setNetStats] = useState<SessionStats | null>(null)
  const [renderStats, setRenderStats] = useState<{ renderFps: number; hardware: boolean } | null>(null)
  // ---- 自更新：主进程推快照，渲染层只读（不自己拼状态）----
  const [updateSnap, setUpdateSnap] = useState<UpdateSnapshot | null>(null)

  useEffect(() => {
    void window.api.getUpdateState().then(setUpdateSnap).catch(() => undefined)
    return window.api.onUpdateState(setUpdateSnap)
  }, [])

  // ---- 脚本运行状态：App 常驻订阅，面板开关不影响 ----
  useEffect(() => {
    const off = window.api.onScriptEvent((e) => {
      if (e.state === 'log') setScriptLog(e.line)
      else if (e.state === 'started') setScriptLog('')
      else if (e.state === 'done' || e.state === 'stopped' || e.state === 'error') setScriptLog('')
      setScriptRuns((prev) => {
        if (e.state === 'started') {
          return prev.some((r) => r.runId === e.runId) ? prev : [...prev, { runId: e.runId, scriptId: e.scriptId, name: e.name }]
        }
        if (e.state === 'done' || e.state === 'stopped' || e.state === 'error') {
          return prev.filter((r) => r.runId !== e.runId)
        }
        return prev
      })
    })
    // 窗口重载 / 脚本在别处启动过 → 以主进程为准补一次
    void window.api
      .runningScripts()
      .then((list) => setScriptRuns(list.map((r) => ({ runId: r.runId, scriptId: r.scriptId, name: r.name }))))
      .catch(() => undefined)
    return off
  }, [])

  // ---- Python 脚本运行状态：同样常驻订阅 ----
  useEffect(() => {
    const off = window.api.onPyScriptEvent((e) => {
      setPyRuns((prev) => {
        if (e.state === 'started') {
          return prev.some((r) => r.runId === e.runId) ? prev : [...prev, { runId: e.runId, name: e.name }]
        }
        if (e.state === 'done' || e.state === 'stopped' || e.state === 'error') {
          return prev.filter((r) => r.runId !== e.runId)
        }
        return prev
      })
    })
    void window.api
      .runningPyScripts()
      .then((list) => setPyRuns(list.map((r) => ({ runId: r.runId, name: r.name }))))
      .catch(() => undefined)
    return off
  }, [])

  /** 一键停掉所有在跑的脚本：以主进程列表为准，不依赖渲染层可能过期的状态 */
  const stopAllScripts = useCallback((): void => {
    void window.api
      .runningScripts()
      .then((list) => {
        for (const r of list) void window.api.stopScript(r.runId)
      })
      .catch(() => undefined)
    void window.api
      .runningPyScripts()
      .then((list) => {
        for (const r of list) void window.api.stopPyScript(r.runId)
      })
      .catch(() => undefined)
  }, [])

  // 上次更新结果只报一次：主进程用 settings.lastUpdateNotice 去重，跨重启也不会重复弹
  const noticeKeyRef = useRef('')
  useEffect(() => {
    const n = updateSnap?.notice
    if (!n || noticeKeyRef.current === n.key) return
    noticeKeyRef.current = n.key
    setToast({ msg: `${n.title}：${n.text}`, type: n.kind === 'applied' ? 'success' : 'error' })
  }, [updateSnap])

  const activeSession = sessions.find((s) => s.serial === activeSerial) ?? null
  const activeTransport = devices.find((d) => d.serial === activeSession?.serial)?.transport ?? null
  /** 宫格视图铺的是「所有正在推流的会话」（connecting/error 不进格） */
  const streamingSessions = sessions.filter((s) => s.status === 'streaming')

  // 侧栏更新提示：只在"有新版本" / "已下好待重启"时出现，其余状态不打扰
  const updateHint =
    updateSnap?.status === 'available'
      ? `发现新版本 v${updateSnap.latest}`
      : updateSnap?.status === 'staged'
        ? `v${updateSnap.latest} 已就绪，重启更新`
        : null

  const showToast = useCallback((msg: string, type: Toast['type'] = 'info') => setToast({ msg, type }), [])

  /** 打开设置页；带 focus 时滚到指定分区（软件更新排在最后，不滚会看不到） */
  const openSettings = useCallback((focus: string | null = null): void => {
    setSettingsFocus(focus)
    setPanel('settings')
  }, [])

  // 拖文件到投屏区 → adb push 到设备（官方 scrcpy 也是这个交互）
  const drop = useStageFileDrop({ serial: activeSession?.serial ?? null, onToast: showToast })

  // theme
  useEffect(() => {
    const apply = (t: 'dark' | 'light'): void => document.documentElement.setAttribute('data-theme', t)
    if (settings.theme === 'system') {
      const mq = window.matchMedia('(prefers-color-scheme: light)')
      const fn = (e: MediaQueryListEvent): void => apply(e.matches ? 'light' : 'dark')
      apply(mq.matches ? 'light' : 'dark')
      mq.addEventListener('change', fn)
      return () => mq.removeEventListener('change', fn)
    }
    apply(settings.theme)
  }, [settings.theme])

  // toast auto-dismiss
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 3200)
    return () => clearTimeout(t)
  }, [toast])

  // session event toasts (error / clipboard)
  useEffect(() => {
    const off = window.api.onSessionState((e) => {
      if (e.state === 'error') showToast(e.message, 'error')
      else if (e.state === 'clipboard') showToast('设备剪贴板已复制到本机', 'success')
    })
    return off
  }, [showToast])

  // realtime network stats from main process (bitrate / fps)
  useEffect(() => {
    const off = window.api.onSessionStats((e) => {
      if (e.sessionId === activeSession?.sessionId) setNetStats(e)
    })
    return off
  }, [activeSession?.sessionId])

  // F11 enters fullscreen; F12 exits fullscreen.
  // Uses system-level fullscreen when settings.fullscreenMode === 'window'.
  const settingsRef = useRef<AppSettings>(settings)
  settingsRef.current = settings

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // F11: enter fullscreen
      if (e.key === 'F11') {
        e.preventDefault()
        if (!fullscreen) {
          setFullscreen(true)
          if (settingsRef.current.fullscreenMode === 'window') {
            window.api.enterFullscreen().catch(() => { /* ignore */ })
          }
        }
        return
      }
      // F12: exit fullscreen
      if (e.key === 'F12') {
        e.preventDefault()
        if (fullscreen) {
          setFullscreen(false)
          if (settingsRef.current.fullscreenMode === 'window') {
            window.api.exitFullscreen().catch(() => { /* ignore */ })
          }
        }
        return
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [fullscreen])

  const handleRenderStats = useCallback((s: { renderFps: number; hardware: boolean }) => setRenderStats(s), [])
  const toggleInfo = useCallback(() => setStatsOpen((v) => !v), [])

  const handleStart = useCallback(
    (serial: string): void => {
      setActiveSerial(serial)
      void startSession(serial)
    },
    [startSession]
  )

  // 点击设备卡片：切换到该设备；若尚未连接则顺带建立连接。
  // connecting/streaming 都算"已有会话"（避免重复建立连接）；error 会被 store 按 serial 清掉，故不在此列。
  const handleSelect = useCallback(
    (serial: string): void => {
      setActiveSerial(serial)
      const exists = sessions.some(
        (s) => s.serial === serial && (s.status === 'streaming' || s.status === 'connecting')
      )
      if (!exists) void startSession(serial)
    },
    [sessions, startSession]
  )

  const handleStop = useCallback(async (): Promise<void> => {
    if (activeSession) {
      await stopSession(activeSession.sessionId)
      setActiveSerial(null)
      setRecording(false)
      setNetStats(null)
      setRenderStats(null)
    }
  }, [activeSession, stopSession])

  const send = useCallback(
    (cmd: ControlCommand): void => {
      const s = activeSession
      if (!s) return
      if (settings.groupControl) {
        const ids = sessions.filter((x) => x.status === 'streaming').map((x) => x.sessionId)
        if (ids.length > 1) {
          void window.api.broadcastControl(ids, cmd)
          return
        }
      }
      window.api.sendControl(s.sessionId, cmd)
    },
    [activeSession, sessions, settings.groupControl]
  )

  /**
   * 宫格视图里每个格子的输入要定向到**它自己那台设备**（点 A 格不该碰到 B 格）。
   * 群控开启时仍广播（语义与单屏一致）；否则只发给该 session。
   */
  const sendTo = useCallback(
    (serial: string): ((cmd: ControlCommand) => void) => {
      return (cmd: ControlCommand): void => {
        const s = sessions.find((x) => x.serial === serial && x.status === 'streaming')
        if (!s) return
        if (settings.groupControl) {
          const ids = sessions.filter((x) => x.status === 'streaming').map((x) => x.sessionId)
          if (ids.length > 1) {
            void window.api.broadcastControl(ids, cmd)
            return
          }
        }
        window.api.sendControl(s.sessionId, cmd)
      }
    },
    [sessions, settings.groupControl]
  )

  const handleScreenshot = async (): Promise<void> => {
    if (!activeSession) return
    const r = await window.api.screenshot(activeSession.serial)
    if (r.ok && r.data) setScreenshot(r.data)
    else showToast(r.message || '截图失败', 'error')
  }

  const saveScreenshot = async (): Promise<void> => {
    if (!screenshot) return
    const r = await window.api.saveFile(`screenshot_${Date.now()}.png`, screenshot)
    if (r.ok) showToast(`已保存：${r.path}`, 'success')
    else showToast(r.message || '保存失败', 'error')
  }

  const handleToggleRecord = async (): Promise<void> => {
    if (!activeSession) return
    if (recording) {
      const r = await window.api.stopRecord(activeSession.serial)
      setRecording(false)
      if (r.ok) showToast(`录屏已保存：${r.path || ''}`, 'success')
      else showToast(r.message || '停止录制失败', 'error')
    } else {
      const r = await window.api.startRecord(activeSession.serial, settings.session.bitRate)
      if (r.ok) {
        setRecording(true)
        showToast('开始录屏', 'success')
      } else showToast(r.message || '开始录制失败', 'error')
    }
  }

  const handleKeymapChange = useCallback(
    (k: KeymapConfig) => {
      const next = keymaps.map((c) => (c.id === k.id ? k : c))
      void updateKeymaps(next)
      // If no active keymap, auto-activate the edited one.
      if (!settings.activeKeymapId && k.bindings.length > 0) {
        void setActiveKeymapId(k.id)
      }
    },
    [keymaps, settings.activeKeymapId, updateKeymaps, setActiveKeymapId]
  )

  const handleToggleKeymapEdit = useCallback(() => {
    setKeymapEditing((v) => {
      if (v) return false
      // If no active keymap, auto create one so the visual editor has something to edit.
      if (!activeKeymap) {
        const newMap: KeymapConfig = { id: `km${Date.now().toString(36)}`, name: '默认方案', bindings: [], overlays: [] }
        void updateKeymaps([...keymaps, newMap])
        void setActiveKeymapId(newMap.id)
      }
      return true
    })
  }, [activeKeymap, keymaps, updateKeymaps, setActiveKeymapId])

  const toggleGroupControl = (): void => {
    const next = !settings.groupControl
    void updateSettings({ ...settings, groupControl: next })
    showToast(next ? '群控已开启（输入将广播到所有会话）' : '群控已关闭', 'success')
  }

  /**
   * 宫格视图：多台设备并排。进入时确保有一个「聚焦设备」（activeSerial），
   * 键盘事件只路由给它；退出时恢复单屏（activeSerial 仍是聚焦的那台）。
   */
  const toggleGrid = (): void => {
    if (streamingSessions.length < 2) {
      showToast('宫格视图需要至少 2 台设备在投屏', 'info')
      return
    }
    setGridView((v) => {
      const next = !v
      // 进入宫格时若当前聚焦设备不在推流列表里，把焦点落到第一台，保证键盘有明确归属。
      if (next && !streamingSessions.some((s) => s.serial === activeSerial)) {
        setActiveSerial(streamingSessions[0].serial)
      }
      return next
    })
  }

  // 投屏会话掉到 1 台以下时，宫格没有意义，自动退回单屏。
  useEffect(() => {
    if (gridView && streamingSessions.length < 2) setGridView(false)
  }, [gridView, streamingSessions.length])

  /**
   * 手柄模拟开关。
   * 打开后 MirrorView 开始轮询 Web Gamepad API，把手柄状态当虚拟 Xbox 手柄（UHID）投给设备；
   * 关掉时发送 UHID_DESTROY，设备端那只「假手柄」立刻消失。
   */
  const toggleGamepad = (): void => {
    const next = !settings.gamepadUhid
    void updateSettings({ ...settings, gamepadUhid: next })
    showToast(
      next
        ? '手柄模拟已开启：连接手柄后即可在手机上使用（游戏里看到的是 Xbox 360 手柄）'
        : '手柄模拟已关闭',
      next ? 'success' : 'info'
    )
  }

  /** 手柄插拔提示（只在状态真的变化时触发，不会刷屏） */
  const handleGamepadState = useCallback(
    (state: { id: string } | null): void => {
      if (state) {
        const name = state.id.replace(/\s*\(.*?\)\s*/g, '').trim() || state.id
        showToast(`已识别手柄：${name}（已同步给设备）`, 'success')
      } else {
        showToast('手柄已断开', 'info')
      }
    },
    [showToast]
  )

  // ---- 脚本录制 ----
  const startScriptRecord = useCallback((): void => {
    setRecordLines([])
    setRecordedCode(null)
    setScriptRecording(true)
    setPanel(null) // 面板遮罩会挡投屏操作，录制时收起
    showToast('录制中：在投屏窗口里操作，点击/滑动/按键（含按键映射）都会转成脚本', 'info')
  }, [showToast])

  /** 手势与键盘共用同一个追加函数：录制顺序就是代码顺序 */
  const handleRecordLine = useCallback((line: string): void => {
    setRecordLines((l) => [...l, line])
  }, [])

  const stopScriptRecord = useCallback((): void => {
    setScriptRecording(false)
    setRecordLines((lines) => {
      if (lines.length === 0) {
        showToast('没有录到任何操作', 'error')
        return lines
      }
      setRecordedCode(lines.join('\n'))
      setPanel('script')
      showToast(`已录制 ${lines.length} 个动作，回填到脚本编辑器`, 'success')
      return lines
    })
  }, [showToast])

  return (
    <div className={`app ${fullscreen ? 'fullscreen' : ''}`}>
      {/* Custom frameless title bar with macOS-style traffic lights */}
      <div className="window-titlebar">
        <div className="titlebar-drag-region" />
        <div className="titlebar-buttons">
          <button className="titlebar-btn minimize" title="最小化" onClick={() => void window.api.minimizeWindow()} />
          <button className="titlebar-btn maximize" title="最大化" onClick={() => void window.api.maximizeWindow()} />
          <button className="titlebar-btn close" title="关闭 (Alt+F4)" onClick={() => void window.api.closeWindow()} />
        </div>
      </div>
      <DeviceSidebar
        activeSessionSerial={activeSerial}
        onStart={handleStart}
        onSelect={handleSelect}
        onOpenConnect={() => setConnectOpen(true)}
        onOpenSettings={() => openSettings()}
        onOpenUpdate={() => openSettings('update')}
        updateHint={updateHint}
        onDropFiles={(serial, files) => void pushFilesToDevice(serial, files, showToast)}
      />

      <main className="main">
        <Toolbar
          session={activeSession}
          groupControl={settings.groupControl}
          recording={recording}
          fullscreen={fullscreen}
          infoActive={statsOpen}
          keymapEditing={keymapEditing}
          gridView={gridView}
          sessionCount={streamingSessions.length}
          send={send}
          onToggleGroupControl={toggleGroupControl}
          onToggleGrid={toggleGrid}
          gamepad={settings.gamepadUhid === true}
          onToggleGamepad={toggleGamepad}
          onToggleFullscreen={() => setFullscreen((f) => !f)}
          onToggleInfo={toggleInfo}
          onScreenshot={() => void handleScreenshot()}
          onToggleRecord={() => void handleToggleRecord()}
          onOpenClipboard={() => setClipboardOpen(true)}
          onOpenKeymap={() => setPanel('keymap')}
          onToggleKeymapEdit={handleToggleKeymapEdit}
          onOpenTools={() => setPanel('tools')}
          onOpenScript={() => setPanel('script')}
          onOpenSettings={() => openSettings()}
          onStop={() => void handleStop()}
        />

        <div className={`stage ${drop.dragging ? 'drop-active' : ''}`} {...drop.handlers}>
          {gridView && streamingSessions.length > 0 ? (
            <div className="grid-stage">
              {streamingSessions.map((s) => (
                <div
                  key={s.sessionId}
                  className={`grid-cell ${s.serial === activeSerial ? 'grid-cell--active' : ''}`}
                  onClick={() => setActiveSerial(s.serial)}
                  title={`点击聚焦 ${s.deviceName || s.serial}`}
                >
                  <div className="grid-cell-head">
                    <span className="live-badge">●</span>
                    <span className="grid-cell-name">{s.deviceName || s.serial}</span>
                    <span className="grid-cell-serial">{s.serial}</span>
                  </div>
                  <div className="grid-cell-body">
                    <MirrorView
                      session={s}
                      send={sendTo(s.serial)}
                      onError={(m) => showToast(m, 'error')}
                      decoderAcceleration={settings.decoderAcceleration}
                      autoFit
                      videoBuffer={settings.session.videoBuffer ?? 0}
                      keymap={activeKeymap}
                      compact
                      keyboardEnabled={s.serial === activeSerial}
                      gamepad={settings.gamepadUhid === true && s.serial === activeSerial}
                      onGamepadState={handleGamepadState}
                    />
                  </div>
                </div>
              ))}
            </div>
          ) : activeSession ? (
            <MirrorView
              session={activeSession}
              send={send}
              onError={(m) => showToast(m, 'error')}
              decoderAcceleration={settings.decoderAcceleration}
              onStats={handleRenderStats}
              autoFit={settings.mirrorAutoFit !== false}
              videoBuffer={settings.session.videoBuffer ?? 0}
              keymap={activeKeymap}
              editing={keymapEditing}
              // 按键调试日志：设置项（原先工具栏的「D」按钮），保存后生效
              debug={settings.debugLog === true}
              fileLog={settings.debugLogToFile}
              recording={scriptRecording}
              onRecordGesture={handleRecordLine}
              onRecordKey={handleRecordLine}
              onEditClose={() => setKeymapEditing(false)}
              onKeymapChange={handleKeymapChange}
              gamepad={settings.gamepadUhid === true}
              onGamepadState={handleGamepadState}
            />
          ) : (
            <div className="empty-state">
              <div className="big-phone">
                <IconPhone width={44} height={44} />
              </div>
              <h2>开始远程控制你的手机</h2>
              <p>在左侧选择一台已连接的设备并点击开始，即可投屏并实时操控；支持无线连接、群控、按键映射、录屏、文件传输。</p>
            </div>
          )}

          {activeSession && statsOpen && !gridView && (
            <StatsOverlay session={activeSession} transport={activeTransport} net={netStats} render={renderStats} />
          )}

          {/* 脚本运行中：面板关掉也能停（关抽屉后原来没有任何停止入口） */}
          {(scriptRuns.length > 0 || pyRuns.length > 0) && (
            <div className={`run-bar ${scriptRecording ? 'lower' : ''}`}>
              <span className="run-dot" />
              <span className="run-bar-text">
                {scriptRuns.length > 0 && (
                  <>
                    脚本运行中
                    {scriptRuns.length > 1 ? `（${scriptRuns.length} 个）` : `：${scriptRuns[0].name}`}
                  </>
                )}
                {scriptRuns.length > 0 && pyRuns.length > 0 && ' · '}
                {pyRuns.length > 0 && (
                  <>
                    Python 运行中
                    {pyRuns.length > 1 ? `（${pyRuns.length} 个）` : `：${pyRuns[0].name}`}
                  </>
                )}
              </span>
              {scriptRuns.length > 0 && scriptLog && (
                <span className="run-bar-log" title={scriptLog}>
                  {scriptLog}
                </span>
              )}
              <button className="btn btn-danger btn-sm" onClick={stopAllScripts} title="停止所有正在运行的脚本">
                停止
              </button>
            </div>
          )}

          {scriptRecording && (
            <div className="record-bar">
              <span className="record-dot" />
              <span>录制脚本中 · 已录 {recordLines.length} 个动作（手势 + 键盘）</span>
              <button className="btn btn-danger btn-sm" onClick={stopScriptRecord}>
                停止并生成
              </button>
            </div>
          )}

          {/* 拖文件进来的落点提示。pointer-events:none 让它不挡住真正的 drop 事件 */}
          {drop.dragging && (
            <div className="stage-drop">
              <div className="stage-drop-card">
                <div className="stage-drop-title">{activeSession ? '松手传到手机' : '当前没有连接的设备'}</div>
                <div className="stage-drop-sub">
                  {activeSession ? `文件会放进设备的 ${DROP_TARGET}` : '先开始投屏，再拖文件进来'}
                </div>
              </div>
            </div>
          )}
        </div>
      </main>

      {fullscreen && (
        <button className="icon-btn float-exit" title="退出全屏 (F12)" onClick={() => setFullscreen(false)}>
          <IconFullscreen width={20} height={20} />
        </button>
      )}

      {panel === 'settings' && (
        <SettingsPanel
          focusSection={settingsFocus}
          onClose={() => {
            setPanel(null)
            setSettingsFocus(null)
          }}
        />
      )}
      {panel === 'keymap' && (
        <KeymapPanel
          onClose={() => setPanel(null)}
          onOpenVisualEditor={handleToggleKeymapEdit}
          onToast={showToast}
        />
      )}
      {panel === 'tools' && <ToolsPanel serial={activeSession?.serial ?? null} onClose={() => setPanel(null)} />}
      {panel === 'script' && (
        <ScriptPanel
          sessionId={activeSession?.sessionId ?? null}
          sessionLabel={activeSession ? activeSession.deviceName || activeSession.serial : null}
          serial={activeSession?.serial ?? null}
          onClose={() => setPanel(null)}
          onToast={showToast}
          onStartRecord={startScriptRecord}
          recordedCode={recordedCode}
          onRecordedConsumed={() => setRecordedCode(null)}
        />
      )}
      {connectOpen && <ConnectDialog onClose={() => setConnectOpen(false)} />}
      {clipboardOpen && activeSession && <ClipboardDialog send={send} onClose={() => setClipboardOpen(false)} />}

      {screenshot && (
        <div className="modal-backdrop" onClick={() => setScreenshot(null)}>
          <div className="modal" style={{ width: 'min(70vw, 520px)' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>截屏预览</h2>
              <button className="icon-btn" onClick={() => setScreenshot(null)}>
                <IconPhone width={18} height={18} />
              </button>
            </div>
            <div className="modal-body">
              <img className="screenshot-preview" src={`data:image/png;base64,${screenshot}`} alt="截图" />
            </div>
            <div className="modal-footer">
              <button className="btn btn-ghost" onClick={() => setScreenshot(null)}>
                关闭
              </button>
              <button className="btn btn-primary" onClick={() => void saveScreenshot()}>
                保存图片
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className={`toast ${toast.type}`}>{toast.msg}</div>}
    </div>
  )
}
