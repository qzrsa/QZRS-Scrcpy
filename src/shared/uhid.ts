// 虚拟手柄（UHID）：协议常量 + 输入报告构造。
//
// 与 scrcpy 5.0.1 的 `app/src/hid/hid_gamepad.c` 严格对齐：
//   · 报告描述符 80 字节（4 根摇杆 4×16bit、2 个扳机 2×16bit、16 个按钮位、4bit hat）
//   · 输入报告固定 15 字节，多字节字段一律小端
//
// 为什么不用「按键注入」做手柄：Android 的摇杆/扳机是 axis 事件，keycode 注入表达不出来；
// 而 UHID 是内核级虚拟设备，游戏看到的就是一只真 Xbox 手柄（支持震动、多指同时按）。
//
// 服务端不加任何启动参数就能用：scrcpy 的 Controller 对 UHID_* 消息不做模式判断，
// 收到就转给 UhidManager.open/writeInput/close。需要 Android 内核打开 /dev/uhid。

/** UHID 设备 id。服务端只是拿它当 Map 的 key（唯一即可），键盘习惯用 1、鼠标 2，手柄取 3 */
export const UHID_GAMEPAD_ID = 3

/** Xbox 360 手柄的 USB 标识（与 scrcpy 的 gamepad_uhid.c 同款，Android 认出后走标准手柄驱动） */
export const UHID_GAMEPAD_VENDOR_ID = 0x045e
export const UHID_GAMEPAD_PRODUCT_ID = 0x028e
export const UHID_GAMEPAD_NAME = 'Microsoft X-Box 360 Pad'

/** 输入报告长度（字节） */
export const UHID_GAMEPAD_REPORT_SIZE = 15

/**
 * HID 报告描述符（手工构造，等价于 Xbox 360 布局）。
 * 顺序即报告布局：左摇杆 → 右摇杆 → L2/R2 → 16 按钮位 → hat。
 */
export const UHID_GAMEPAD_REPORT_DESC: readonly number[] = [
  // Usage Page (Generic Desktop)
  0x05, 0x01,
  // Usage (Gamepad)
  0x09, 0x05,
  // Collection (Application)
  0xa1, 0x01,
  // Collection (Physical)
  0xa1, 0x00,
  // Usage Page (Generic Desktop)
  0x05, 0x01,
  // Usage (X)  左摇杆 X
  0x09, 0x30,
  // Usage (Y)  左摇杆 Y
  0x09, 0x31,
  // Usage (Rx) 右摇杆 X
  0x09, 0x33,
  // Usage (Ry) 右摇杆 Y
  0x09, 0x34,
  // Logical Minimum (0)
  0x15, 0x00,
  // Logical Maximum (65535)：不能用 26 FF FF，0xFFFF 会被当成有符号 16 位
  0x27, 0xff, 0xff, 0x00, 0x00,
  // Report Size (16)
  0x75, 0x10,
  // Report Count (4)
  0x95, 0x04,
  // Input (Data, Variable, Absolute)
  0x81, 0x02,
  // Usage Page (Generic Desktop)
  0x05, 0x01,
  // Usage (Z)  左扳机
  0x09, 0x32,
  // Usage (Rz) 右扳机
  0x09, 0x35,
  // Logical Minimum (0)
  0x15, 0x00,
  // Logical Maximum (32767)（扳机没有负半轴）
  0x26, 0xff, 0x7f,
  // Report Size (16)
  0x75, 0x10,
  // Report Count (2)
  0x95, 0x02,
  // Input (Data, Variable, Absolute)
  0x81, 0x02,
  // Usage Page (Buttons)
  0x05, 0x09,
  // Usage Minimum (1)
  0x19, 0x01,
  // Usage Maximum (16)
  0x29, 0x10,
  // Logical Minimum (0)
  0x15, 0x00,
  // Logical Maximum (1)
  0x25, 0x01,
  // Report Count (16)
  0x95, 0x10,
  // Report Size (1)
  0x75, 0x01,
  // Input (Data, Variable, Absolute)
  0x81, 0x02,
  // Usage Page (Generic Desktop)
  0x05, 0x01,
  // Usage (Hat switch)
  0x09, 0x39,
  // Logical Minimum (1)
  0x15, 0x01,
  // Logical Maximum (8)
  0x25, 0x08,
  // Report Size (4)
  0x75, 0x04,
  // Report Count (1)
  0x95, 0x01,
  // Input (Data, Variable, Absolute, Null State)
  0x81, 0x42,
  // End Collection
  0xc0,
  // End Collection
  0xc0
]

// ---- 按钮位 ----
// 16 个低位是真实按键位；方向键（DPAD）在本地用高 4 位暂存，最终转成 hat 字节。

export const GP_BIT = {
  south: 0x0001, // A
  east: 0x0002, // B
  west: 0x0008, // X
  north: 0x0010, // Y
  leftShoulder: 0x0040, // LB
  rightShoulder: 0x0080, // RB
  back: 0x0400, // View / Back
  start: 0x0800, // Menu / Start
  guide: 0x1000, // Xbox 键（多数 Android 系统不接受，仅透传）
  leftStick: 0x2000, // L3
  rightStick: 0x4000, // R3
  // 以下 4 位不进报告，只用于算 hat
  dpadUp: 0x10000,
  dpadDown: 0x20000,
  dpadLeft: 0x40000,
  dpadRight: 0x80000
} as const

/** 报告里真正下发的按钮掩码（低 16 位） */
const BUTTONS_MASK = 0xffff

/**
 * W3C「标准手柄」按钮序号 → scrcpy 按钮位（Chrome 在 Windows 上对 Xbox 手柄用的就是标准映射）：
 * 0 A、1 B、2 X、3 Y、4 LB、5 RB、6 LT、7 RT、8 Back、9 Start、10 L3、11 R3、
 * 12 上、13 下、14 左、15 右、16 Guide。
 */
const STANDARD_BUTTON_BITS: Readonly<Record<number, number>> = {
  0: GP_BIT.south,
  1: GP_BIT.east,
  2: GP_BIT.west,
  3: GP_BIT.north,
  4: GP_BIT.leftShoulder,
  5: GP_BIT.rightShoulder,
  8: GP_BIT.back,
  9: GP_BIT.start,
  10: GP_BIT.leftStick,
  11: GP_BIT.rightStick,
  12: GP_BIT.dpadUp,
  13: GP_BIT.dpadDown,
  14: GP_BIT.dpadLeft,
  15: GP_BIT.dpadRight,
  16: GP_BIT.guide
}

/** Gamepad 对象里我们需要的字段（不直接依赖 DOM 的 Gamepad 类型，主进程也要用） */
export interface GamepadLike {
  axes: ArrayLike<number>
  buttons: ArrayLike<{ pressed: boolean; value: number }>
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)

/** [-1, 1] → [0, 65535]（AXIS_RESCALE）。负半轴用 32768 刻度，让 -1 正好落在 0 */
function stickAxis(v: number): number {
  const n = clamp(Number.isFinite(v) ? v : 0, -1, 1)
  const raw = n < 0 ? Math.round(n * 0x8000) : Math.round(n * 0x7fff)
  return (raw + 0x8000) & 0xffff
}

/** [0, 1] → [0, 32767]；扳机没有负半轴，负值一律按 0 */
function triggerAxis(v: number): number {
  const n = clamp(Number.isFinite(v) ? v : 0, 0, 1)
  return Math.round(n * 32767)
}

/** 方向键 → hat 值（0 = 松开；1 上、2 右上、3 右、4 右下、5 下、6 左下、7 左、8 左上） */
export function gamepadHat(buttons: number): number {
  if (buttons & GP_BIT.dpadUp) {
    if (buttons & GP_BIT.dpadLeft) return 8
    if (buttons & GP_BIT.dpadRight) return 2
    return 1
  }
  if (buttons & GP_BIT.dpadDown) {
    if (buttons & GP_BIT.dpadLeft) return 6
    if (buttons & GP_BIT.dpadRight) return 4
    return 5
  }
  if (buttons & GP_BIT.dpadLeft) return 7
  if (buttons & GP_BIT.dpadRight) return 3
  return 0
}

/** 手柄按钮聚合位（供 UI 展示「按了哪个键」，也是 buildGamepadReport 的中间结果） */
export function gamepadButtonsMask(pad: GamepadLike): number {
  let mask = 0
  for (let i = 0; i < pad.buttons.length; i++) {
    const bit = STANDARD_BUTTON_BITS[i]
    if (bit && pad.buttons[i]?.pressed) mask |= bit
  }
  return mask
}

/** 扳机值：优先取按钮的模拟量（标准映射 6/7 号），没有模拟量就按「按下 = 到底」 */
function triggerValue(pad: GamepadLike, idx: number): number {
  const b = pad.buttons[idx]
  if (!b) return 0
  const v = typeof b.value === 'number' && Number.isFinite(b.value) ? b.value : b.pressed ? 1 : 0
  return triggerAxis(v)
}

/**
 * 构造 15 字节 HID 输入报告。
 *
 * 布局（全部小端）：
 *   0-1 左摇杆 X | 2-3 左摇杆 Y | 4-5 右摇杆 X | 6-7 右摇杆 Y
 *   8-9 L2       | 10-11 R2     | 12-13 按钮位    | 14 hat
 */
export function buildGamepadReport(pad: GamepadLike): number[] {
  const buttons = gamepadButtonsMask(pad)
  const le = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff]
  return [
    ...le(stickAxis(pad.axes[0] ?? 0)),
    ...le(stickAxis(pad.axes[1] ?? 0)),
    ...le(stickAxis(pad.axes[2] ?? 0)),
    ...le(stickAxis(pad.axes[3] ?? 0)),
    ...le(triggerValue(pad, 6)),
    ...le(triggerValue(pad, 7)),
    ...le(buttons & BUTTONS_MASK),
    gamepadHat(buttons)
  ]
}

/** 两份报告是否完全一致（60Hz 轮询里用来跳过无变化的输入，省掉无意义的控制消息） */
export function sameReport(a: readonly number[] | null, b: readonly number[]): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) return false
  return true
}

/**
 * 中性报告：摇杆居中(0x8000)、扳机 0、按钮 0、hat 松开。
 *
 * 用在「窗口被隐藏 / 关闭手柄模拟」时补发一次：requestAnimationFrame 在窗口不可见时
 * 会停摆，如果这时用户正好按着某个键，设备端就会一直卡在那个键上（摇杆推着不放）。
 */
export const UHID_GAMEPAD_NEUTRAL_REPORT: readonly number[] = [
  0x00, 0x80, // 左摇杆 X 居中
  0x00, 0x80, // 左摇杆 Y 居中
  0x00, 0x80, // 右摇杆 X 居中
  0x00, 0x80, // 右摇杆 Y 居中
  0x00, 0x00, // L2
  0x00, 0x00, // R2
  0x00, 0x00, // 按钮位
  0x00 // hat
]
