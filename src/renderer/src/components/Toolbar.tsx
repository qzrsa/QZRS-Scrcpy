import type { ControlCommand } from '@shared/types'
import type { SessionInfo } from '../store'
import {
  IconHome,
  IconBack,
  IconRecent,
  IconPower,
  IconVolume,
  IconRotate,
  IconFullscreen,
  IconCamera,
  IconRecord,
  IconStop,
  IconClipboard,
  IconKeyboard,
  IconTerminal,
  IconScript,
  IconSettings,
  IconLayers,
  IconGamepad,
  IconInfo,
  IconGrid
} from './icons'
import { KEYCODE } from '../keycodes'

interface Props {
  session: SessionInfo | null
  groupControl: boolean
  /** 手柄模拟（UHID）是否开启 */
  gamepad: boolean
  recording: boolean
  fullscreen: boolean
  infoActive: boolean
  keymapEditing: boolean
  /** 多设备宫格是否开启 */
  gridView: boolean
  /** 当前投屏会话数（宫格按钮仅在 >1 台时可用） */
  sessionCount: number
  send: (cmd: ControlCommand) => void
  onToggleGroupControl: () => void
  /** 宫格视图开关 */
  onToggleGrid: () => void
  /** 手柄模拟（UHID）开关 */
  onToggleGamepad: () => void
  onToggleFullscreen: () => void
  onToggleInfo: () => void
  onScreenshot: () => void
  onToggleRecord: () => void
  onOpenClipboard: () => void
  onOpenKeymap: () => void
  onToggleKeymapEdit: () => void
  onOpenTools: () => void
  onOpenScript: () => void
  onOpenSettings: () => void
  onStop: () => void
}

export function Toolbar(p: Props): JSX.Element {
  const key = (code: number, meta = 0): (() => void) => (): void => {
    p.send({ type: 'keycode', action: 0, keycode: code, repeat: 0, metastate: meta })
    p.send({ type: 'keycode', action: 1, keycode: code, repeat: 0, metastate: meta })
  }

  const disabled = !p.session

  return (
    <div className="toolbar">
      <div className="toolbar-title">
        {p.session ? (
          <>
            <span className="live-badge">● LIVE</span>
            <span className="device-label">{p.session.deviceName || p.session.serial}</span>
          </>
        ) : (
          <span className="device-label">未连接</span>
        )}
      </div>

      <div className="toolbar-divider" />

      <button className="icon-btn" disabled={disabled} title="电源键" onClick={key(KEYCODE.POWER)}>
        <IconPower width={19} height={19} />
      </button>
      <button className="icon-btn" disabled={disabled} title="返回" onClick={key(KEYCODE.BACK)}>
        <IconBack width={19} height={19} />
      </button>
      <button className="icon-btn" disabled={disabled} title="主页" onClick={key(KEYCODE.HOME)}>
        <IconHome width={19} height={19} />
      </button>
      <button className="icon-btn" disabled={disabled} title="最近任务" onClick={key(KEYCODE.APP_SWITCH)}>
        <IconRecent width={19} height={19} />
      </button>
      <button className="icon-btn" disabled={disabled} title="音量减" onClick={key(KEYCODE.VOLUME_DOWN)}>
        <IconVolume width={19} height={19} />
      </button>
      <button className="icon-btn" disabled={disabled} title="音量加" onClick={key(KEYCODE.VOLUME_UP)}>
        <IconVolume width={19} height={19} />
      </button>

      <div className="toolbar-divider" />

      <button
        className="icon-btn"
        disabled={disabled}
        title="旋转屏幕"
        onClick={() => p.send({ type: 'rotateDevice' })}
      >
        <IconRotate width={19} height={19} />
      </button>
      <button className="icon-btn" disabled={disabled} title="截屏" onClick={p.onScreenshot}>
        <IconCamera width={19} height={19} />
      </button>
      <button className={`icon-btn ${p.recording ? 'stop' : ''}`} disabled={disabled} title="录屏" onClick={p.onToggleRecord}>
        {p.recording ? <IconStop width={17} height={17} /> : <IconRecord width={19} height={19} />}
      </button>
      <button className="icon-btn" disabled={disabled} title="剪贴板" onClick={p.onOpenClipboard}>
        <IconClipboard width={19} height={19} />
      </button>

      <div className="toolbar-divider" />

      <button
        className={`icon-btn ${p.groupControl ? 'start' : ''}`}
        disabled={disabled}
        title={p.groupControl ? '群控已开启' : '群控'}
        onClick={p.onToggleGroupControl}
      >
        <IconLayers width={19} height={19} />
      </button>

      <button
        className={`icon-btn ${p.gridView ? 'start' : ''}`}
        disabled={disabled || p.sessionCount < 2}
        title={
          p.sessionCount < 2
            ? '宫格视图（需要至少 2 台设备在投屏）'
            : p.gridView
              ? '退出宫格视图'
              : '宫格视图：所有投屏设备并排'
        }
        onClick={p.onToggleGrid}
      >
        <IconGrid width={19} height={19} />
      </button>

      <button
        className={`icon-btn ${p.gamepad ? 'start' : ''}`}
        disabled={disabled}
        title={p.gamepad ? '手柄模拟已开启（PC 手柄 → 虚拟 Xbox 手柄）' : '手柄模拟：把手柄投给手机'}
        onClick={p.onToggleGamepad}
      >
        <IconGamepad width={19} height={19} />
      </button>

      <button
        className={`icon-btn ${p.infoActive ? 'start' : ''}`}
        disabled={disabled}
        title={p.infoActive ? '关闭实时信息' : '显示实时信息（帧率/网速/解码方式）'}
        onClick={p.onToggleInfo}
      >
        <IconInfo width={19} height={19} />
      </button>

      <div className="spacer" />

      <button className="icon-btn" title="按键映射" onClick={p.onOpenKeymap}>
        <IconKeyboard width={19} height={19} />
      </button>
      <button
        className={`icon-btn ${p.keymapEditing ? 'start' : ''}`}
        title={p.keymapEditing ? '关闭可视化按键编辑' : '可视化编辑按键映射'}
        onClick={p.onToggleKeymapEdit}
      >
        <IconKeyboard width={19} height={19} />
        <span style={{ fontSize: 9, position: 'absolute', bottom: 2, right: 2 }}>✎</span>
      </button>
      <button className="icon-btn" title="终端 / 文件" onClick={p.onOpenTools}>
        <IconTerminal width={19} height={19} />
      </button>
      <button className="icon-btn" title="脚本自动化" onClick={p.onOpenScript}>
        <IconScript width={19} height={19} />
      </button>
      <button className="icon-btn" title="设置" onClick={p.onOpenSettings}>
        <IconSettings width={19} height={19} />
      </button>
      <button className="icon-btn" title="全屏" onClick={p.onToggleFullscreen}>
        <IconFullscreen width={19} height={19} />
      </button>

      <div className="toolbar-divider" />

      <button className="btn btn-danger btn-sm" disabled={disabled} onClick={p.onStop}>
        断开
      </button>
    </div>
  )
}
