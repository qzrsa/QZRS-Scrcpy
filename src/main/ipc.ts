import { ipcMain, dialog, clipboard, app, BrowserWindow, shell, globalShortcut, type IpcMainInvokeEvent } from 'electron'
import type { OpenDialogOptions, SaveDialogOptions } from 'electron'
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { AdbClient, connectSucceeded, deepScanSubnets, fastScanSubnets, groupMdnsServices, normalizeRemotePath, pairSucceeded, parseMdnsServices, physicalSubnets, scanLanAdb } from './adb'
import { mergeRanges, parseSubnets, subnetPrefixToRange, type IpRange, type ParsedSubnets } from '@shared/subnet'
import { mergeDeviceHistory, pickReconnectTargets } from './devices'
import { CoalescingRunner } from './coalesce'
import { ScrcpySession } from './session'
import { Store, debugLogDirCandidates } from './stores'
import { DebugFileLogger } from './debuglog'
import { ScriptEngine } from './scriptengine'
import { ScriptScheduler, parseHHMM } from './scheduler'
import { PyScriptManager } from './pyscripts'
import { PythonBridge, BridgeHttpError } from './bridge'
import { writeBridgeClients } from './bridgeclients'
import { UpdateService } from './update-service'
import { detectForm } from './updater'
import { parseManifestIcon, parseArscIconPaths, parseAdaptiveForeground, chooseIconPath, isBitmapPath } from './apkicon'
import { OcrModelDownloader, type OcrProgress } from './ocrdownload'
import { ocrStatus as ocrModelsStatus, OCR_MANUAL_URL, resolveOcrModelDir } from './ocrmodels'
import { OcrEngine, type OcrResult } from './ocr'
import { bgraToRgba, matchTemplateMany, toGray } from './templatematch'
import { themeBackground } from './theme'
import { findAdb, findServer, findScrcpy } from './util'
import type {
  DeviceInfo,
  SessionOptions,
  ControlCommand,
  AppSettings,
  KeymapConfig,
  ScriptInfo,
  ScriptRunEvent,
  ScriptSchedule,
  FrameEvent,
  StreamMeta,
  SessionStateEvent,
  SessionStats,
  AudioMeta,
  AudioFrameEvent,
  SystemInfo,
  NetworkInfo,
  AppInfo,
  AppListResult,
  AppActionResult,
  AppAction,
  AppIconResult,
  SysStorage
} from '@shared/types'

export interface AppManager {
  /** 自更新服务（启动时的静默检查由 index.ts 触发；IPC 面板直接用它） */
  update: UpdateService
  dispose(): Promise<void>
}

/** 快扫不涉及额外网段时用的空解析结果（复用同一个常量，保证与 parseSubnets 的结构一致） */
const EMPTY_EXTRA: ParsedSubnets = parseSubnets([])

interface SessionHandle {
  session: ScrcpySession
  serial: string
  /** 会话启动参数：断线自动重连（方案 B）时用它重建会话 */
  opts: SessionOptions
}

// ---- 设备系统 / 网络信息解析（「终端与文件」工具面板用）----

const EMPTY_SYSINFO: SystemInfo = {
  ok: true,
  model: '',
  brand: '',
  device: '',
  android: '',
  sdk: '',
  build: '',
  serial: '',
  cpu: '',
  cores: 0,
  memTotal: '',
  memAvail: '',
  uptime: '',
  resolution: '',
  density: '',
  battery: '',
  batteryStatus: '',
  batteryTemp: '',
  root: false,
  storage: []
}

/** dumpsys battery 的 status 数值 → 中文 */
function batteryStatusText(s: string): string {
  switch (s.trim()) {
    case '2':
      return '充电中'
    case '3':
      return '放电中'
    case '4':
      return '未充电'
    case '5':
      return '已充满'
    default:
      return s || '未知'
  }
}

/** dumpsys battery 的 temperature（0.1°C）→ 可读字符串 */
function batteryTempText(s: string): string {
  const n = Number(s)
  if (Number.isFinite(n) && n > 0) return `${(n / 10).toFixed(1)}°C`
  return s || '未知'
}

/** 秒 → 可读时长 */
function uptimeText(s: string): string {
  const sec = Number(s)
  if (!Number.isFinite(sec) || sec < 0) return '未知'
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (d > 0) return `${d} 天 ${h} 小时`
  if (h > 0) return `${h} 小时 ${m} 分`
  return `${m} 分`
}

/** kB → 可读大小 */
function memText(s: string): string {
  const kb = Number(s)
  if (!Number.isFinite(kb) || kb <= 0) return '未知'
  const mb = kb / 1024
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`
  return `${Math.round(mb)} MB`
}

/** 解析 df -h 的一行输出 → 分区信息 */
function parseDfLine(line: string): SysStorage | null {
  const parts = line.trim().split(/\s+/)
  if (parts.length < 6) return null
  return {
    mount: parts[parts.length - 1],
    usePercent: parts[parts.length - 2],
    avail: parts[parts.length - 3],
    used: parts[parts.length - 4],
    total: parts[parts.length - 5]
  }
}

/** 根据图片二进制魔数判断 mime（应用图标可能是 png/webp/jpeg） */
function detectImageMime(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png'
  }
  if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }
  return 'image/png'
}

/** 严格判断是否为合法图片（png/webp/jpeg 魔数），用于图标提取校验（不兜底） */
function isValidImage(buf: Buffer): boolean {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true
  if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return true
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true
  return false
}

/** 校验 APK 内路径，只允许 res/ 下的安全字符，防 shell 注入 */
function safeApkEntry(p: string): string | null {
  if (!/^[a-zA-Z0-9._/\\-]+$/.test(p) || p.includes('..') || p.includes('$') || p.includes('`')) return null
  return p
}

/**
 * 解析 manifest + arsc 拿真实资源路径（资源混淆的 App）。
 * 图标可能是 adaptive icon XML，需再解析 foreground 指向的位图。
 */
async function extractByParse(a: AdbClient, serial: string, pkg: string, apkPath: string): Promise<AppIconResult> {
  // 提取 manifest（binary XML）
  const manifest = await a.execOut(serial, `unzip -p "${apkPath}" AndroidManifest.xml 2>/dev/null || true`, 15000)
  if (!manifest || manifest.length < 8) return { ok: false, pkg, message: '无法提取 AndroidManifest.xml' }
  const ref = parseManifestIcon(manifest)
  if (!ref || ref.type !== 0x01) return { ok: false, pkg, message: 'manifest 无 icon 资源' }
  const resId = ref.data

  // 提取 resources.arsc（可能较大，给足超时）
  const arsc = await a.execOut(serial, `unzip -p "${apkPath}" resources.arsc 2>/dev/null || true`, 30000)
  if (!arsc || arsc.length < 12) return { ok: false, pkg, message: '无法提取 resources.arsc' }

  // 资源 ID → 文件路径候选
  let candidates = parseArscIconPaths(arsc, resId)
  let iconPath = chooseIconPath(candidates)

  // 若选中的是 XML（adaptive icon），解析 foreground 拿位图
  if (iconPath && iconPath.endsWith('.xml')) {
    const xml = await a.execOut(serial, `unzip -p "${apkPath}" "${iconPath}" 2>/dev/null || true`, 10000)
    const fg = xml && xml.length >= 8 ? parseAdaptiveForeground(xml) : null
    if (fg && fg.type === 0x01 && fg.data !== resId) {
      const fgCandidates = parseArscIconPaths(arsc, fg.data)
      const fgPath = chooseIconPath(fgCandidates)
      if (fgPath && isBitmapPath(fgPath)) iconPath = fgPath
    }
  }

  if (!iconPath || !isBitmapPath(iconPath)) {
    return { ok: false, pkg, message: `图标资源不是位图（${iconPath ?? '无'})` }
  }
  const entry = safeApkEntry(iconPath)
  if (!entry) return { ok: false, pkg, message: '非法图标路径' }

  // 提取位图
  const buf = await a.execOut(serial, `unzip -p "${apkPath}" "${entry}" 2>/dev/null || true`, 15000)
  if (!buf || buf.length < 8) return { ok: false, pkg, message: `图标提取失败（${entry}）` }
  if (!isValidImage(buf)) return { ok: false, pkg, message: `图标不是合法图片（${entry}）` }
  const mime = detectImageMime(buf)
  return { ok: true, pkg, mime, data: buf.toString('base64') }
}

/** 解析系统信息命令的原始输出 */
function parseSystemInfo(raw: string): SystemInfo {
  const kv: Record<string, string> = {}
  const dfLines: string[] = []
  let inDf = false
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (t.includes('QZRS_DF_BEGIN')) {
      inDf = true
      continue
    }
    if (t.includes('QZRS_DF_END')) {
      inDf = false
      continue
    }
    if (inDf) {
      if (t) dfLines.push(t)
      continue
    }
    const m = t.match(/^QZRS_(\w+)=(.*)$/)
    if (m) kv[m[1]] = m[2].trim()
  }
  const storage = dfLines.map(parseDfLine).filter((x): x is SysStorage => x !== null)
  return {
    ...EMPTY_SYSINFO,
    model: kv.MODEL ?? '',
    brand: kv.BRAND ?? '',
    device: kv.DEVICE ?? '',
    android: kv.ANDROID ?? '',
    sdk: kv.SDK ?? '',
    build: kv.BUILD ?? '',
    serial: kv.SERIAL ?? '',
    cpu: kv.CPU ?? '',
    cores: Number(kv.CORES) || 0,
    memTotal: memText(kv.MEMTOTAL ?? ''),
    memAvail: memText(kv.MEMAVAIL ?? ''),
    uptime: uptimeText(kv.UPTIME ?? ''),
    resolution: kv.RES ?? '',
    density: kv.DENSITY ?? '',
    battery: kv.BATT ? `${kv.BATT}%` : '',
    batteryStatus: batteryStatusText(kv.BATTSTATUS ?? ''),
    batteryTemp: batteryTempText(kv.BATTTEMP ?? ''),
    root: kv.ROOT === 'yes',
    storage
  }
}

/** 解析网络信息命令的原始输出 */
function parseNetworkInfo(raw: string): NetworkInfo {
  const kv: Record<string, string> = {}
  const ifLines: string[] = []
  let inIf = false
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (t.includes('QZRS_IF_BEGIN')) {
      inIf = true
      continue
    }
    if (t.includes('QZRS_IF_END')) {
      inIf = false
      continue
    }
    if (inIf) {
      if (t) ifLines.push(t)
      continue
    }
    const m = t.match(/^QZRS_(\w+)=(.*)$/)
    if (m) kv[m[1]] = m[2].trim()
  }
  const interfaces = ifLines
    .map((l) => {
      const parts = l.split(/\s+/)
      const name = parts[0]?.replace(/:$/, '') ?? ''
      const ip = (parts[1] ?? '').split('/')[0]
      return name && ip ? { name, ip } : null
    })
    .filter((x): x is { name: string; ip: string } => x !== null)
  const dns = [kv.DNS1, kv.DNS2].filter((d) => d && d !== '0.0.0.0' && d !== 'undefined')
  return {
    ok: true,
    interfaces,
    wifiSsid: kv.SSID ?? '',
    wifiBssid: kv.BSSID ?? '',
    wifiRssi: kv.RSSI ?? '',
    gateway: kv.GW ?? '',
    dns,
    carrier: kv.CARRIER ?? ''
  }
}

export function registerIpc(store: Store): AppManager {
  const sessions = new Map<string, SessionHandle>()
  // 会话当前视频尺寸（脚本引擎把像素坐标换算成协议参数用）：onStarted/onStreamMeta 更新，会话结束清理
  const videoSizes = new Map<string, { width: number; height: number }>()
  const records = new Map<string, string>() // serial -> remote record path
  // 外部 scrcpy.exe 子进程（serial -> ChildProcess），用于在 WebCodecs 渲染异常时
  // 临时回退到官方 scrcpy 自己的 SDL 窗口看画面（不嵌入，独立窗口）。
  const externalScrcpys = new Map<string, ChildProcess>()
  /** 当前流式 logcat 子进程（serial -> ChildProcess）；重新 start 前先杀掉旧的 */
  const logcatProcs = new Map<string, ChildProcess>()
  let adb: AdbClient | null = null
  let adbPath = ''
  let serverPath = ''
  let lastDevicesJson = ''
  let pollTimer: NodeJS.Timeout | null = null
  let statsTimer: NodeJS.Timeout | null = null
  // 调试日志落盘器（设置「调试时写入日志文件」+ 调试开关同时打开才会真正写入）
  const debugLogger = new DebugFileLogger(debugLogDirCandidates())
  // 脚本运行日志落盘器：独立子目录 logs/scripts/，避免和按键调试日志混在一个文件里。
  // 文件名与 debugLogger 一样按日期切（<日期>.log）。
  const scriptLogDirCandidates = (): string[] => debugLogDirCandidates().map((d) => join(d, 'scripts'))
  const scriptLogger = new DebugFileLogger(scriptLogDirCandidates())
  // 脚本日志是否落盘（内存镜像 settings.scriptLogToFile，settings:set 时同步）。
  // 脚本 log 事件非常高频，不能每次都去读 settings.json。
  let scriptLogToFile = store.getSettings().scriptLogToFile === true
  // 当前已注册成功的停止热键（空 = 未注册），applyScriptHotkey 用它对账避免重复注册
  let scriptHotkeyActive = ''
  // ---- adb track-devices 长连接监听（替代 3s 轮询）----
  let deviceWatcher: ChildProcess | null = null
  let watcherRestartTimer: NodeJS.Timeout | null = null
  let watcherHealthTimer: NodeJS.Timeout | null = null
  let watcherFails = 0
  // 连接建立后 adb 会立刻推一次当前设备列表；等不到就视为监听失败
  let watcherGotData = false
  const statsPrev = new Map<string, { bytes: number; time: number }>()

  function ensureAdb(): AdbClient {
    if (adb) return adb
    const settings = store.getSettings()
    const resolvedAdb = findAdb(settings.adbPath)
    const resolvedServer = findServer(settings.serverPath)
    if (!resolvedAdb) throw new Error('未找到 adb，请在设置中指定 adb.exe 路径')
    if (!resolvedServer) throw new Error('未找到 scrcpy-server，请确认 resources/scrcpy-server 存在')
    adbPath = resolvedAdb
    serverPath = resolvedServer
    adb = new AdbClient(resolvedAdb)
    return adb
  }

  function getWin(): BrowserWindow | null {
    return BrowserWindow.getAllWindows()[0] ?? null
  }

  function send(channel: string, ...args: unknown[]): void {
    const win = getWin()
    if (win && !win.isDestroyed()) win.webContents.send(channel, ...args)
  }

  function log(line: string): void {
    send('log', line)
  }

  /**
   * 自更新服务。
   * ★ 形态判定：打包后且没有 PORTABLE_EXECUTABLE_DIR → 目录版（绿色版/安装版目录形状相同）。
   *   便携版是单文件 exe，运行中无法替换自己，直接判"不支持"。
   * ★ programDir 用 exe 所在目录（不是 resourcesPath 的上一级也无所谓，两者等价）。
   */
  const updateService = new UpdateService({
    version: () => app.getVersion(),
    form: () => detectForm(app.isPackaged, process.env),
    programDir: () => (app.isPackaged ? dirname(app.getPath('exe')) : app.getAppPath()),
    exePath: () => app.getPath('exe'),
    getSettings: () => store.getSettings(),
    patchSettings: (patch) => store.setSettings({ ...store.getSettings(), ...patch }),
    send,
    quit: () => app.quit()
  })

  // ---- device polling ----
  /**
   * 合并 adb 在线设备与历史记录（见 devices.ts）。
   * 这样重启后（tcpip 设备不会再自动出现）列表里仍留有设备，可右键重连或删除。
   */
  function refreshWithHistory(live: DeviceInfo[]): DeviceInfo[] {
    return mergeDeviceHistory(live, store.rememberDevices(live))
  }

  /**
   * 每个 serial 的 adb 状态（`device` / `offline` / `unauthorized` …）。
   * ★ `offline` 不算「在线」：那是 adb 留着的半死 transport（手机睡过去、切网、
   *   reboot 后都会有），此时 `adb connect` 只会回 `already connected`，必须先
   *   `adb disconnect` 才有救。自动重连必须把它当成「待重连」，否则永远连不回来。
   */
  let lastLiveStates = new Map<string, string>()
  /** 真正可用的 serial（排除 offline）：pickReconnectTargets 只认这个集合 */
  let lastUsableSerials = new Set<string>()

  /**
   * 读一次 adb 设备表并把差异推给渲染层。
   *
   * ★★ **必须串行化**（见下方 refreshDevices）。这里只做「读 + diff + 推送」。
   */
  async function readDevicesOnce(): Promise<DeviceInfo[]> {
    let live: DeviceInfo[] = []
    try {
      live = await ensureAdb().devices()
    } catch {
      /* adb 不可用时至少把历史设备列出来 */
    }
    lastLiveStates = new Map(live.map((d) => [d.serial, d.state]))
    lastUsableSerials = new Set(live.filter((d) => d.state !== 'offline').map((d) => d.serial))
    const list = refreshWithHistory(live)
    const json = JSON.stringify(list)
    if (json !== lastDevicesJson) {
      // ★ 窗口还没就绪（启动早期）时**不要记账**：否则这次变更就被永久吞掉，
      //   之后同样的内容 diff 不再成立，渲染层永远等不到推送。
      const win = getWin()
      if (win && !win.isDestroyed()) {
        lastDevicesJson = json
        win.webContents.send('devices:changed', list)
      }
    }
    return list
  }

  // ---- refreshDevices 串行化 ----
  /**
   * 刷新设备列表（并发安全）。
   *
   * ★★ **为什么必须串行**：这里有 14 个并发入口（`track-devices` 推送、启动时的
   * `autoReconnectHistory`、`devices:list` / `devices:refresh`、各种操作后的刷新）。
   * 之前每个调用各自 `await adb devices -l`，响应**可能乱序回来**：
   * 一条「connect 之前发出、connect 之后才返回」的旧结果会把新结果覆盖掉，
   * `lastDevicesJson` 也随之变回旧值；而 adb 之后不会再推变更事件（设备早已连上），
   * UI 就**永久停在离线**。这正是「打开软件偶尔显示离线，右键重连一下才好」的成因
   * ——右键会重新走一次刷新，把正确的列表推回来。
   *
   * 合并/串行逻辑在 CoalescingRunner（src/main/coalesce.ts，有真实单测）。
   */
  const deviceRefresher = new CoalescingRunner<DeviceInfo[]>(() => readDevicesOnce(), [])

  function refreshDevices(): Promise<DeviceInfo[]> {
    return deviceRefresher.request()
  }

  /**
   * 连接一台 tcpip 设备并**确认它真的上线**（device:connect / device:tcpip 共用）。
   *
   * ★★ 两个坑叠在一起：
   *   1. `adb connect` 失败时退出码仍是 0（实测 10061/10060 都返回 0），只判
   *      `code === 0` 会把失败当成功上报 → 对话框自动收起，设备列表还是灰的；
   *   2. 即便输出 `connected to ...`，设备也可能以 `offline` / `unauthorized`
   *      出现在表里，这时会话照样起不来。
   * 所以必须「输出文案成功 + 设备表里 state === 'device'」两条都满足才算成功；
   * 刚连上时状态偶尔延迟几百毫秒，轮询 4 次（约 1.2s）等它稳定。
   */
  async function connectAndConfirm(
    a: AdbClient,
    hostPort: string,
    opts: { attempts?: number; gapMs?: number } = {}
  ): Promise<{ ok: boolean; message: string }> {
    const attempts = Math.max(1, opts.attempts ?? 1)
    const gapMs = opts.gapMs ?? 600
    let lastOut = ''
    let lastState = ''
    for (let i = 0; i < attempts; i++) {
      const r = await a.connect(hostPort)
      lastOut = `${r.stdout}\n${r.stderr}`.trim()
      lastState = ''
      if (connectSucceeded(r)) {
        for (let k = 0; k < 4; k++) {
          const hit = (await refreshDevices()).find((d) => d.serial === hostPort)
          lastState = hit?.state ?? ''
          if (lastState === 'device') return { ok: true, message: lastOut }
          await new Promise((resolve) => setTimeout(resolve, 300))
        }
      }
      if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, gapMs))
    }
    if (lastState === 'unauthorized') {
      return { ok: false, message: '连接被拒绝：手机还没授权这台电脑（看手机屏幕上的「允许 USB 调试」弹窗）' }
    }
    if (lastState === 'offline') {
      return {
        ok: false,
        message: `连接已建立但设备状态是 offline（多半是配对未真正完成/密钥已失效，重新用配对码配对一次）：${lastOut}`
      }
    }
    return { ok: false, message: lastOut || `连接后设备 ${hostPort} 未出现在 adb 设备表中` }
  }

  // ---- 历史 tcpip 设备自动重连 ----
  // 历史设备在应用重启后 adb 不会自动连回，列表里一直是灰色（state=offline），
  // 用户每次都得右键「重新连接」。这里自动补：启动时连一次 + 每 30s 对仍离线的
  // tcpip 历史设备静默重试（手机后上线/换网也能自动恢复）。USB 设备插上即在线，不参与。
  let reconnectBusy = false
  let reconnectTimer: NodeJS.Timeout | null = null
  /** 跳过重复地址的日志只打一次（每 30s 一轮，重复打会刷屏） */
  let reconnectLoggedOnce = false
  /** 已打过「恢复成功」日志的 serial（避免每轮都刷） */
  const reconnectRecovered = new Set<string>()
  /** 连续失败次数（serial → 次数）：把注定连不上的老地址降频，别拖慢整轮 */
  const reconnectFails = new Map<string, number>()
  /** 该 serial 允许的最早下次尝试时刻（毫秒） */
  const reconnectNextAt = new Map<string, number>()

  /**
   * 自动重连的单次 `adb connect` 超时。
   *
   * ★★ 必须是 30s，**不能更短**。Windows 连一台睡觉/省电状态的手机时实测要
   * 10~21s（SYN 按 0.5/1/2/4/8s 重传，最后才报 10060）。v1.7.2 及以前这里是
   * 10s：启动时手机刚好在省电 → connect 的子进程被 SIGKILL → 一直显示离线；
   * 而右键「重新连接」走 `device:connect` 用的是 `AdbClient.connect` 默认 30s，
   * 所以手点一下就能连上。两处超时不一致本身就是一个 bug。
   */
  const RECONNECT_CONNECT_TIMEOUT_MS = 30000
  /** 一轮之后仍未上线时的补连超时：此时手机通常已被上一轮唤醒，10s 够用 */
  const RECONNECT_RETRY_TIMEOUT_MS = 10000

  async function autoReconnectHistory(): Promise<void> {
    if (reconnectBusy) return
    reconnectBusy = true
    try {
      let a: AdbClient
      try {
        a = ensureAdb()
      } catch {
        return // adb 路径没配好，等下次
      }
      // 历史是按 serial 累加的：同一台手机常留下「换端口」和「换网段」的重复条目。
      // pickReconnectTargets 会裁掉重复（同 IP 只留 5555、同机优先物理网段），
      // 否则启动时会对一串注定失败的地址挨个 connect（每个 30s 超时），
      // 而且用户可能选到虚拟网那条导致投屏绕远路（掉帧）。
      //
      // ★ 传 lastUsableSerials 而不是「adb 表里的全部 serial」：状态是 `offline` 的
      //   transport 属于「待修复」，不能因为它在 adb 设备表里就跳过它。
      const plan = pickReconnectTargets(store.getDeviceHistory(), lastUsableSerials, physicalSubnets())
      if (plan.skipped.length > 0 && !reconnectLoggedOnce) {
        reconnectLoggedOnce = true
        send('log', `[重连] 跳过 ${plan.skipped.length} 个重复地址：${plan.skipped.map((s) => s.serial).join('、')}`)
      }
      // 降频：连续失败的老地址先歇一会儿，不然每轮都要等它 30s 超时
      const now = Date.now()
      const targets = plan.targets.filter((h) => (reconnectNextAt.get(h.serial) ?? 0) <= now)
      if (targets.length === 0) return
      const before = new Set(lastUsableSerials)

      // ① 半死 transport 先断：adb 对「已有（坏）连接」的地址只会回 already connected，
      //    connect 救不回来 —— 这也是用户手动「重新连接」能好的原因之一。
      const stale = targets.filter((h) => lastLiveStates.get(h.serial) === 'offline')
      if (stale.length > 0) {
        await Promise.all(stale.map((h) => a.disconnect(h.serial).catch(() => null)))
      }
      // ② 正式 connect（并发；单个 30s 上限）
      await Promise.all(targets.map((h) => a.connect(h.serial, RECONNECT_CONNECT_TIMEOUT_MS).catch(() => null)))
      await refreshDevices() // connect 是幂等的（已连接立即返回），刷新走 diff，不会惊动 UI

      // ③ 一轮没连上就立刻补一次：手机等 30s 后的下一轮，用户早就以为软件坏了
      const missing = targets.filter((h) => !lastUsableSerials.has(h.serial))
      if (missing.length > 0) {
        await Promise.all(missing.map((h) => a.disconnect(h.serial).catch(() => null)))
        await Promise.all(missing.map((h) => a.connect(h.serial, RECONNECT_RETRY_TIMEOUT_MS).catch(() => null)))
        await refreshDevices()
      }

      // ④ 记账：成功的清零 + 打一条恢复日志；失败的按次数退避（10s/20s/40s，封顶 90s）
      for (const h of targets) {
        if (lastUsableSerials.has(h.serial)) {
          reconnectFails.delete(h.serial)
          reconnectNextAt.delete(h.serial)
          if (!before.has(h.serial) && !reconnectRecovered.has(h.serial)) {
            reconnectRecovered.add(h.serial)
            send('log', `[重连] ${h.serial} 已连接`)
          }
        } else {
          const n = (reconnectFails.get(h.serial) ?? 0) + 1
          reconnectFails.set(h.serial, n)
          reconnectNextAt.set(h.serial, Date.now() + Math.min(10000 * 2 ** (n - 1), 90000))
        }
      }
      // 设备重新离线后，允许下次恢复时再打一条日志
      for (const s of [...reconnectRecovered]) if (!lastUsableSerials.has(s)) reconnectRecovered.delete(s)
    } finally {
      reconnectBusy = false
    }
  }

  function startAutoReconnect(): void {
    if (reconnectTimer) return
    // 先等第一次设备表读出结果再重连：否则 lastUsableSerials 还是空集，
    // 可能把「已经在线、只是走另一条网络」的设备又 connect 一遍（多出重复 transport）。
    void refreshDevices().then(() => autoReconnectHistory())
    reconnectTimer = setInterval(() => void autoReconnectHistory(), 30000)
  }

  function startPolling(): void {
    if (pollTimer) return
    pollTimer = setInterval(() => void refreshDevices(), 3000)
    void refreshDevices()
  }

  function stopPolling(): void {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  // ---- device watcher (adb track-devices) ----
  /** 监听推送节流：状态剧变（如 tcpip 切换）时 adb 会连发多条消息，合并成一次刷新。 */
  let watcherRefreshTimer: NodeJS.Timeout | null = null

  function startDeviceWatcher(): void {
    if (deviceWatcher || watcherRestartTimer || pollTimer) return
    let a: AdbClient
    try {
      a = ensureAdb()
    } catch {
      // adb 路径没配好：退回 3s 轮询（refreshDevices 的 catch 会把历史设备列出来）
      startPolling()
      return
    }
    watcherGotData = false
    try {
      deviceWatcher = a.trackDevices(
        () => {
          if (!watcherGotData) {
            watcherGotData = true
            watcherFails = 0
            if (watcherHealthTimer) {
              clearTimeout(watcherHealthTimer)
              watcherHealthTimer = null
            }
          }
          // 100ms 节流：把连续多条推送合并成一次 refreshDevices
          if (watcherRefreshTimer) return
          watcherRefreshTimer = setTimeout(() => {
            watcherRefreshTimer = null
            void refreshDevices()
          }, 100)
        },
        () => scheduleWatcherRestart()
      )
    } catch {
      deviceWatcher = null
      startPolling()
      return
    }
    // 进程退出（adb server 被杀等）→ 自动重启监听
    deviceWatcher.once('close', () => {
      if (deviceWatcher) {
        deviceWatcher = null
        scheduleWatcherRestart()
      }
    })
    // 5 秒内一条消息都没收到（连接建立时必推当前列表）→ 判定失败
    watcherHealthTimer = setTimeout(() => {
      watcherHealthTimer = null
      if (!watcherGotData) {
        killWatcher()
        watcherFails += 1
        if (watcherFails >= 3) {
          startPolling() // 连续 3 次起不来，永久退回轮询
        } else {
          scheduleWatcherRestart()
        }
      }
    }, 5000)
    void refreshDevices()
  }

  function killWatcher(): void {
    if (watcherHealthTimer) {
      clearTimeout(watcherHealthTimer)
      watcherHealthTimer = null
    }
    if (deviceWatcher) {
      const w = deviceWatcher
      deviceWatcher = null
      w.removeAllListeners()
      try {
        w.kill()
      } catch {
        /* ignore */
      }
    }
  }

  function scheduleWatcherRestart(): void {
    if (watcherRestartTimer || pollTimer) return
    watcherRestartTimer = setTimeout(() => {
      watcherRestartTimer = null
      startDeviceWatcher()
    }, 2000)
  }

  /** 停止监听并重启（adb 路径变了等场景），监听失败则退回轮询。 */
  function restartDeviceWatcher(): void {
    killWatcher()
    stopPolling()
    startDeviceWatcher()
  }

  // ---- realtime stats sampling ----
  // 只在有活跃会话时运行：0 会话时空转没有意义（此前是启动即常驻每秒 tick）。
  function startStatsPolling(): void {
    if (statsTimer) return
    statsTimer = setInterval(() => {
      if (sessions.size === 0) {
        // 兜底：会话全没了就把自己停掉
        stopStatsPolling()
        return
      }
      for (const [sid, h] of sessions) {
        const s = h.session.getStats()
        const prev = statsPrev.get(sid)
        const now = Date.now()
        const dt = prev ? Math.max(0.001, (now - prev.time) / 1000) : 1
        const bitrate = prev ? Math.max(0, ((s.bytes - prev.bytes) * 8) / dt) : 0
        const recvFps = Math.max(0, s.frames / dt)
        // 采集帧率用设备端 pts 跨度估算（(帧数-1) / pts跨度）
        let captureFps = 0
        if (s.ptsEnd > s.ptsStart && s.frames > 1) {
          captureFps = ((s.frames - 1) * 1e6) / (s.ptsEnd - s.ptsStart)
        }
        send('session:stats', {
          sessionId: sid,
          bitrate: Math.round(bitrate),
          recvFps,
          captureFps
        } satisfies SessionStats)
        statsPrev.set(sid, { bytes: s.bytes, time: now })
        h.session.resetStats()
      }
      for (const sid of statsPrev.keys()) {
        if (!sessions.has(sid)) statsPrev.delete(sid)
      }
    }, 1000)
  }

  function stopStatsPolling(): void {
    if (statsTimer) {
      clearInterval(statsTimer)
      statsTimer = null
    }
    statsPrev.clear()
  }

  // ---- script engine ----
  // 用户 JS 脚本在主进程沙箱里跑，设备操作走与手动控制同一条 sendControl 链路。
  //
  // 视觉取帧只有一个入口 captureFrame：优先取投屏 canvas 的最后一帧（~10~60ms），
  // 投屏未挂载/取帧失败再回退 adb screencap（~900ms、1.7MB）。canvas 帧是「视频分辨率」，
  // screencap 是设备原始分辨率 —— 下面所有调用方都按 videoSizes 做比例换算，两种来源可互换。
  const FRAME_TTL_MS = 120
  type FrameShot = {
    /** 编码后的帧数据（canvas 来源是 JPEG，screencap 来源是 PNG，看 mime） */
    data: Buffer
    /** 帧的 MIME 类型（image/jpeg = canvas 直出，image/png = adb screencap） */
    mime: string
    /** BGRA 位图，同帧只解码一次 */
    bmp: Uint8Array | null
    /** 96×96 灰度指纹（画面变化短路用），同帧只算一次 */
    fp: Uint8Array | null
    width: number
    height: number
    at: number
    src: 'canvas' | 'screencap'
  }
  const frameCache = new Map<string, FrameShot>()
  const frameInflight = new Map<string, Promise<FrameShot | null>>()
  const nativeSizes = new Map<string, { width: number; height: number }>()

  // ---- 画面变化短路 ----
  // 挂机脚本的轮询里绝大多数是「画面根本没变」。给每帧算一个 96×96 灰度指纹，
  // 与上一次**同一调用点**的指纹比对：没变就复用上次结果，省掉一次 OCR 推理（300~700ms）。
  // 判定必须保守（宁可不命中，也不能返回过期结果）：最大格差 ≤12 且明显变化格 ≤2 才算未变。
  // 需要强制重新识别时传 { fresh: true }（脚本 API 支持）。
  const FP_GRID = 96
  const FP_MAX_DIFF = 12
  const FP_CHANGED_DIFF = 6
  const FP_CHANGED_MAX = 2
  const frameMemo = new Map<string, { fp: Uint8Array; value: unknown }>()

  const frameFingerprint = (bmp: Uint8Array, w: number, h: number): Uint8Array => {
    const out = new Uint8Array(FP_GRID * FP_GRID)
    for (let gy = 0; gy < FP_GRID; gy++) {
      const y0 = Math.floor((gy * h) / FP_GRID)
      const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * h) / FP_GRID))
      const stepY = Math.max(1, Math.floor((y1 - y0) / 4))
      for (let gx = 0; gx < FP_GRID; gx++) {
        const x0 = Math.floor((gx * w) / FP_GRID)
        const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * w) / FP_GRID))
        const stepX = Math.max(1, Math.floor((x1 - x0) / 4))
        let sum = 0
        let n = 0
        for (let y = y0; y < y1; y += stepY) {
          for (let x = x0; x < x1; x += stepX) {
            const i = (y * w + x) * 4
            sum += (bmp[i] * 11 + bmp[i + 1] * 16 + bmp[i + 2] * 5) >> 5 // BGRA → 亮度
            n++
          }
        }
        out[gy * FP_GRID + gx] = n ? (sum / n) | 0 : 0
      }
    }
    return out
  }

  const framesSimilar = (a: Uint8Array, b: Uint8Array): boolean => {
    if (a.length !== b.length) return false
    let changed = 0
    for (let i = 0; i < a.length; i++) {
      const d = a[i] > b[i] ? a[i] - b[i] : b[i] - a[i]
      if (d > FP_MAX_DIFF) return false
      if (d > FP_CHANGED_DIFF) {
        changed++
        if (changed > FP_CHANGED_MAX) return false
      }
    }
    return true
  }

  const dropFrameMemo = (sessionId: string): void => {
    const prefix = `${sessionId}|`
    for (const k of frameMemo.keys()) if (k.startsWith(prefix)) frameMemo.delete(k)
  }

  const dropFrameCache = (sessionId: string): void => {
    frameCache.delete(sessionId)
    frameInflight.delete(sessionId)
    dropFrameMemo(sessionId)
  }

  /**
   * 渲染层 canvas 直出最后一帧；投屏未挂载/窗口不可用时返回 null（不抛错）。
   *
   * 渲染层用 **JPEG(q=0.85)** 编码：PNG 编码 1920×1080 一帧约 70ms、产出 1.7MB base64，
   * JPEG 约 25~30ms / 200KB。识别链路只要像素，不要无损，省下来的时间全在识别延迟里。
   */
  const frameFromCanvas = async (
    sessionId: string
  ): Promise<{ data: Buffer; mime: string; width: number; height: number } | null> => {
    const win = getWin()
    if (!win || win.isDestroyed()) return null
    const sid = JSON.stringify(sessionId)
    try {
      const res = (await win.webContents.executeJavaScript(
        `(window.__qzrsFrameProviders && window.__qzrsFrameProviders[${sid}])` +
          ` ? window.__qzrsFrameProviders[${sid}]()` +
          ` : null`,
        true
      )) as { width: number; height: number; data: string; mime?: string } | null
      if (!res || typeof res.data !== 'string' || res.data.length === 0) return null
      if (!(res.width > 0) || !(res.height > 0)) return null
      // canvas 在拿到第一帧之前是默认 300x150（或尺寸与视频不一致，如裁切/收到 meta 前），
      // 这种帧不能当画面用 —— 只认与「视频尺寸」一致的帧，其余回退 screencap。
      const vid = videoSizes.get(sessionId)
      if (!vid) return null
      if (Math.abs(vid.width - res.width) > 1 || Math.abs(vid.height - res.height) > 1) return null
      return {
        data: Buffer.from(res.data, 'base64'),
        mime: typeof res.mime === 'string' && res.mime ? res.mime : 'image/jpeg',
        width: res.width,
        height: res.height
      }
    } catch {
      return null
    }
  }

  /**
   * 取一帧：TTL 内复用同一帧（脚本里连续几次识别只抓一次图），同会话并发调用共享一次取帧。
   * 会话不存在或两条来源都失败返回 null。
   * 注：窗口被遮挡/最小化时 Chromium 会把 canvas 回调节流到 ~1s（和 screencap 持平），
   * 画面正常显示时才是 ~0.1s；两种来源结果一致，只是快慢差别。
   */
  const captureFrame = async (sessionId: string): Promise<FrameShot | null> => {
    const h = sessions.get(sessionId)
    if (!h) return null
    const hit = frameCache.get(sessionId)
    if (hit && Date.now() - hit.at <= FRAME_TTL_MS) return hit
    const running = frameInflight.get(sessionId)
    if (running) return running
    const task = (async (): Promise<FrameShot | null> => {
      const fast = await frameFromCanvas(sessionId)
      if (fast) return { ...fast, bmp: null, fp: null, at: Date.now(), src: 'canvas' }
      const { nativeImage } = await import('electron')
      const shot = await ensureAdb().screencap(h.serial)
      const img = nativeImage.createFromBuffer(shot)
      if (img.isEmpty()) return null
      const size = img.getSize()
      return {
        data: shot,
        mime: 'image/png',
        bmp: new Uint8Array(img.toBitmap()),
        fp: null,
        width: size.width,
        height: size.height,
        at: Date.now(),
        src: 'screencap'
      }
    })()
      .then((r) => {
        if (r) frameCache.set(sessionId, r)
        else frameCache.delete(sessionId)
        return r
      })
      .finally(() => {
        frameInflight.delete(sessionId)
      })
    frameInflight.set(sessionId, task)
    return task
  }

  /** 帧 → BGRA 位图 + 灰度指纹（同帧只解码/计算一次；会话不存在/取帧失败返回 null） */
  const frameBitmap = async (
    sessionId: string
  ): Promise<{ bmp: Uint8Array; width: number; height: number; fp: Uint8Array } | null> => {
    const f = await captureFrame(sessionId)
    if (!f) return null
    if (!f.bmp) {
      const { nativeImage } = await import('electron')
      const img = nativeImage.createFromBuffer(f.data)
      if (img.isEmpty()) return null
      const size = img.getSize()
      f.bmp = new Uint8Array(img.toBitmap())
      f.width = size.width
      f.height = size.height
    }
    if (!f.fp) f.fp = frameFingerprint(f.bmp, f.width, f.height)
    return { bmp: f.bmp, width: f.width, height: f.height, fp: f.fp }
  }

  /** 设备原始分辨率（wm size，按 serial 只查一次；查不到不缓存，返回 null） */
  const nativeSize = async (serial: string): Promise<{ width: number; height: number } | null> => {
    const hit = nativeSizes.get(serial)
    if (hit) return hit
    try {
      const r = await ensureAdb().shell(serial, 'wm size', 8000)
      const m = /(\d+)\s*x\s*(\d+)/.exec(r.stdout)
      if (!m) return null
      const size = { width: Number(m[1]), height: Number(m[2]) }
      nativeSizes.set(serial, size)
      return size
    } catch {
      return null
    }
  }

  // waitImage / findTemplates 的核心：取一帧 → 灰度 NCC 匹配 → 返回该帧坐标系下的匹配中心列表
  //（帧→视频像素的换算由引擎做，见 scriptengine.waitImage / findTemplates）。
  // 模板按设备原始分辨率截取，canvas 帧被 max_size 等比缩小时按同比例缩模板；
  // 旋转/裁切会让宽高比变化（比例换算不成立）→ 回退 screencap，行为与旧版一致。
  type TplHit = { x: number; y: number; score: number }
  type TplResult = { list: TplHit[]; screenW: number; screenH: number }
  const matchTemplates = async (sessionId: string, tplName: string, threshold: number, maxResults: number): Promise<TplResult | null> => {
    const { nativeImage } = await import('electron')
    const tplPng = store.readTemplate(tplName)
    if (!tplPng) return null
    let tplImg = nativeImage.createFromBuffer(tplPng)
    if (tplImg.isEmpty()) return null
    const h = sessions.get(sessionId)
    if (!h) return { list: [], screenW: 0, screenH: 0 }
    const shot = await captureFrame(sessionId)
    if (!shot) return { list: [], screenW: 0, screenH: 0 }
    let useCanvas = shot.src === 'canvas'
    let scale = 1
    if (useCanvas) {
      const nat = await nativeSize(h.serial)
      const sameAspect = nat
        ? Math.abs(nat.width / nat.height - shot.width / shot.height) < 0.02
        : false
      if (nat && sameAspect) scale = shot.width / nat.width
      else useCanvas = false
    }
    let screenBmp: Uint8Array
    let screenW: number
    let screenH: number
    if (useCanvas) {
      let bmp = shot.bmp
      if (!bmp) {
        const img = nativeImage.createFromBuffer(shot.data)
        if (img.isEmpty()) return { list: [], screenW: 0, screenH: 0 }
        const size = img.getSize()
        bmp = new Uint8Array(img.toBitmap())
        shot.bmp = bmp
        shot.width = size.width
        shot.height = size.height
      }
      screenBmp = bmp
      screenW = shot.width
      screenH = shot.height
    } else {
      const raw = await ensureAdb().screencap(h.serial)
      const img = nativeImage.createFromBuffer(raw)
      if (img.isEmpty()) return { list: [], screenW: 0, screenH: 0 }
      const size = img.getSize()
      screenBmp = new Uint8Array(img.toBitmap())
      screenW = size.width
      screenH = size.height
      scale = 1
    }
    // 短路：画面与上次同一模板/阈值/上限的匹配输入没实质变化时，直接复用上次结果
    const fp = frameFingerprint(screenBmp, screenW, screenH)
    const key = `${sessionId}|tpl|${tplName}|${threshold}|${maxResults}`
    const memo = frameMemo.get(key)
    if (memo && framesSimilar(memo.fp, fp)) {
      return memo.value as TplResult
    }
    if (Math.abs(scale - 1) > 0.01) {
      const t = tplImg.getSize()
      tplImg = tplImg.resize({ width: Math.max(8, Math.round(t.width * scale)), quality: 'good' })
    }
    const tplSize = tplImg.getSize()
    const screen = toGray(bgraToRgba(screenBmp), screenW, screenH)
    const tpl = toGray(bgraToRgba(new Uint8Array(tplImg.toBitmap())), tplSize.width, tplSize.height)
    const out: TplResult = { list: matchTemplateMany(screen, tpl, threshold, maxResults), screenW, screenH }
    frameMemo.set(key, { fp, value: out })
    return out
  }

  // 单个最优（waitImage 用）
  const findTemplate = async (
    sessionId: string,
    tplName: string,
    threshold: number
  ): Promise<{ found: boolean; x: number; y: number; score: number; screenW: number; screenH: number } | null> => {
    const r = await matchTemplates(sessionId, tplName, threshold, 1)
    if (!r) return null
    const m = r.list[0]
    return m
      ? { found: true, x: m.x, y: m.y, score: m.score, screenW: r.screenW, screenH: r.screenH }
      : { found: false, x: 0, y: 0, score: 0, screenW: r.screenW, screenH: r.screenH }
  }

  // 全部命中（findTemplates 用）
  const findTemplates = async (
    sessionId: string,
    tplName: string,
    threshold: number,
    maxResults: number
  ): Promise<{ items: { x: number; y: number; score: number }[]; screenW: number; screenH: number } | null> => {
    const r = await matchTemplates(sessionId, tplName, threshold, maxResults)
    if (!r) return null
    return { items: r.list, screenW: r.screenW, screenH: r.screenH }
  }

  // 读「视频像素坐标」处的颜色（视频坐标 → 帧坐标换算，帧可能被 maxSize 缩小过）
  const getPixelColor = async (
    sessionId: string,
    videoX: number,
    videoY: number
  ): Promise<{ r: number; g: number; b: number; hex: string } | null> => {
    const vid = videoSizes.get(sessionId)
    const cap = await frameBitmap(sessionId)
    if (!vid || !cap || cap.width <= 0 || cap.height <= 0) return null
    const sx = Math.min(cap.width - 1, Math.max(0, Math.round((videoX * cap.width) / vid.width)))
    const sy = Math.min(cap.height - 1, Math.max(0, Math.round((videoY * cap.height) / vid.height)))
    const i = (sy * cap.width + sx) * 4
    const b = cap.bmp[i]
    const g = cap.bmp[i + 1]
    const r = cap.bmp[i + 2] // toBitmap 是 BGRA 顺序
    const hex = '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')
    return { r, g, b, hex }
  }

  // 在（视频坐标系）region 里找第一个容差内命中；返回命中点视频坐标
  const findColor = async (
    sessionId: string,
    rgb: { r: number; g: number; b: number },
    tolerance: number,
    region: { x: number; y: number; w: number; h: number } | null
  ): Promise<{ found: boolean; x: number; y: number } | null> => {
    const vid = videoSizes.get(sessionId)
    const cap = await frameBitmap(sessionId)
    if (!vid || !cap || cap.width <= 0 || cap.height <= 0) return null
    const sx = (vx: number): number => Math.min(cap.width, Math.max(0, Math.round((vx * cap.width) / vid.width)))
    const sy = (vy: number): number => Math.min(cap.height, Math.max(0, Math.round((vy * cap.height) / vid.height)))
    let x0 = 0
    let y0 = 0
    let x1 = cap.width
    let y1 = cap.height
    if (region) {
      x0 = sx(region.x)
      y0 = sy(region.y)
      x1 = sx(region.x + region.w)
      y1 = sy(region.y + region.h)
    }
    const tol = Math.max(0, Math.trunc(tolerance))
    const { bmp, width } = cap
    for (let y = y0; y < y1; y++) {
      const row = y * width * 4
      for (let x = x0; x < x1; x++) {
        const i = row + x * 4
        if (Math.abs(bmp[i] - rgb.b) <= tol && Math.abs(bmp[i + 1] - rgb.g) <= tol && Math.abs(bmp[i + 2] - rgb.r) <= tol) {
          return { found: true, x: Math.round((x * vid.width) / cap.width), y: Math.round((y * vid.height) / cap.height) }
        }
      }
    }
    return { found: false, x: -1, y: -1 }
  }

  // OCR：取一帧 → 视频坐标 region 换算成帧坐标 → 按需 crop → OcrEngine 推理 → 坐标换算回视频。
  // 会话不存在/取帧失败返回 null（引擎转成「OCR 失败」）；模型未就绪/推理失败抛错（脚本看到具体原因）。
  // fresh=true 时跳过「画面未变复用上次结果」的短路，强制重新识别。
  const ocrText = async (
    sessionId: string,
    region: { x: number; y: number; w: number; h: number } | null,
    fresh = false
  ): Promise<OcrResult | null> => {
    const vid = videoSizes.get(sessionId)
    const cap = await frameBitmap(sessionId)
    if (!vid || !cap || cap.width <= 0 || cap.height <= 0) return null
    const sx = (vx: number): number => Math.min(cap.width, Math.max(0, Math.round((vx * cap.width) / vid.width)))
    const sy = (vy: number): number => Math.min(cap.height, Math.max(0, Math.round((vy * cap.height) / vid.height)))
    let bgra = cap.bmp
    let bw = cap.width
    let bh = cap.height
    let ox = 0
    let oy = 0
    if (region) {
      const x0 = sx(region.x)
      const y0 = sy(region.y)
      const x1 = sx(region.x + region.w)
      const y1 = sy(region.y + region.h)
      const cw = Math.max(1, x1 - x0)
      const ch = Math.max(1, y1 - y0)
      const sub = new Uint8Array(cw * ch * 4)
      for (let y = 0; y < ch; y++) {
        const srcRow = (y0 + y) * cap.width * 4 + x0 * 4
        sub.set(cap.bmp.subarray(srcRow, srcRow + cw * 4), y * cw * 4)
      }
      bgra = sub
      bw = cw
      bh = ch
      ox = x0
      oy = y0
    }
    // 短路：只对「识别区域」算指纹（区域外的动画不该让缓存失效），
    // 与上次同区域的结果比对，画面没实质变化就直接复用 → 省掉整次推理。
    const key = `${sessionId}|ocr|${ox},${oy},${bw},${bh}`
    const fp = frameFingerprint(bgra, bw, bh)
    if (!fresh) {
      const memo = frameMemo.get(key)
      if (memo && framesSimilar(memo.fp, fp)) return memo.value as OcrResult
    }
    const r = await ocrEngine.recognize(bgra, bw, bh)
    const tx = (px: number): number => Math.round(((ox + px) * vid.width) / cap.width)
    const ty = (py: number): number => Math.round(((oy + py) * vid.height) / cap.height)
    const tw = (pw: number): number => Math.round((pw * vid.width) / cap.width)
    const th = (ph: number): number => Math.round((ph * vid.height) / cap.height)
    const out: OcrResult = {
      text: r.text,
      lines: r.lines.map((l) => ({
        text: l.text,
        score: l.score,
        box: { x: tx(l.box.x), y: ty(l.box.y), w: tw(l.box.w), h: th(l.box.h) }
      }))
    }
    frameMemo.set(key, { fp, value: out })
    return out
  }

  /** 把脚本运行事件转成一行可读文本（文案与脚本面板日志区一致，方便对着看） */
  const formatScriptEvent = (evt: ScriptRunEvent): string => {
    switch (evt.state) {
      case 'started':
        return `▶ 开始运行「${evt.name}」（会话 ${evt.sessionId}）`
      case 'log':
        return evt.line
      case 'done':
        return `✔ 运行完成（${evt.elapsedMs}ms）`
      case 'stopped':
        return '■ 已停止'
      case 'error':
        return `✘ ${evt.message}${evt.line ? `（第 ${evt.line} 行）` : ''}`
    }
  }

  const scriptEngine = new ScriptEngine({
    sendControl: (sessionId, cmd) => {
      const h = sessions.get(sessionId)
      if (h) h.session.sendControl(cmd)
      // 注入操作后画面必然要变：立即作废「画面未变」短路缓存，
      // 保证 tap / swipe / key 之后的第一次识别一定重新推理（拿到操作后的画面）。
      dropFrameMemo(sessionId)
    },
    getVideoSize: (sessionId) => videoSizes.get(sessionId) ?? null,
    isSessionAlive: (sessionId) => sessions.has(sessionId),
    onEvent: (evt) => {
      // debug 级日志只落盘、不推面板（stick 心跳这类高频日志刷屏无意义，且会拖慢渲染层）
      if (evt.state === 'log' && evt.debug) {
        if (scriptLogToFile) scriptLogger.write(formatScriptEvent(evt))
        return
      }
      send('script:event', evt)
      if (scriptLogToFile) scriptLogger.write(formatScriptEvent(evt))
      // 断线重跑状态机：清理已结束的运行记录；断线中止 → 进待重跑队列
      if (evt.state === 'done' || evt.state === 'stopped') {
        runningScriptsMeta.delete(evt.scriptId)
        pendingRerun.delete(evt.scriptId)
      } else if (evt.state === 'error') {
        const meta = runningScriptsMeta.get(evt.scriptId)
        runningScriptsMeta.delete(evt.scriptId)
        // 断线中止 + 会话已进入自动重连流程（reconnectItems 有该会话）→ 才进待重跑队列。
        // 用户主动停投屏走 session:stop，不触发 onStopped，reconnectItems 不会有该会话，
        // 这里也就不进队列（避免日志说"加入重跑"却永远不重跑）。
        if (meta && isDisconnectError(evt.message) && reconnectItems.has(meta.sessionId)) {
          pendingRerun.set(evt.scriptId, meta)
          sysScriptLog(`⚠ 脚本「${evt.name}」因会话断开中止，已加入待重跑队列`)
          // 会话可能比脚本 error 更早重建好 → 立即尝试重跑
          if (sessions.has(meta.sessionId)) maybeRerunScripts(meta.sessionId)
        }
      }
    },
    findTemplate,
    findTemplates,
    getPixelColor,
    findColor,
    ocrText
  })

  // ---- 脚本定时启动 ----
  // 到点只在「正在投屏」的设备上跑；没有会话就跳过并记一行日志（不补跑，
  // 否则"错过 6 次"会变成一次性连跑 6 遍）。配置存在 settings.scriptSchedules。
  const scheduler = new ScriptScheduler({
    getSchedules: () => store.getSettings().scriptSchedules ?? [],
    activeSerial: () => {
      const alive = [...sessions.entries()]
      if (alive.length === 0) return ''
      // 优先挑真的有画面的（视频流就绪），其次任意一个在线会话
      const withVideo = alive.filter(([sid]) => videoSizes.has(sid))
      return (withVideo.length > 0 ? withVideo : alive)[0][1].serial
    },
    runScript: (scriptId, serial) => {
      const script = store.getScripts().find((s) => s.id === scriptId)
      if (!script) return { ok: false, message: '脚本已被删除' }
      const hit = [...sessions.entries()].find(([, h]) => h.serial === serial)
      if (!hit) return { ok: false, message: `设备 ${serial} 不在投屏中` }
      const [sid, h] = hit
      const { runId } = scriptEngine.run(script, sid, { loopMs: 0, maxRounds: 0 })
      rememberRunningScript(scriptId, sid, h.serial, h.opts, 0, 0, script.name)
      return { ok: true, message: runId }
    },
    log: (line) => sysScriptLog(line)
  })

  // ---- Python 外挂桥 ----
  // 与 JS 脚本引擎同构：设备操作走同一条 sendControl 链路（scrcpy 控制协议），
  // 截屏复用 adb screencap。桥自己不碰 adb / ScrcpySession。
  const bridge = new PythonBridge({
    appVersion: () => app.getVersion(),
    listSessions: () =>
      [...sessions.entries()].map(([sessionId, h]) => ({
        sessionId,
        serial: h.serial,
        width: videoSizes.get(sessionId)?.width ?? 0,
        height: videoSizes.get(sessionId)?.height ?? 0
      })),
    sendControl: (sessionId, cmd) => {
      const h = sessions.get(sessionId)
      if (h) h.session.sendControl(cmd)
      // 注入操作后画面必然要变：立即作废「画面未变」短路缓存，
      // 保证 tap / swipe / key 之后的第一次识别一定重新推理（拿到操作后的画面）。
      dropFrameMemo(sessionId)
    },
    screenshot: async (serial) => ensureAdb().screencap(serial),
    // 取帧：与脚本引擎共用 frameFromCanvas（渲染层 canvas 直出最后一帧，JPEG 编码）
    frame: async (sessionId) => {
      const f = await frameFromCanvas(sessionId)
      if (!f) throw new BridgeHttpError(503, '取帧失败：需要该会话的投屏画面已渲染（MirrorView 已挂载）')
      return { data: f.data, mime: f.mime, width: f.width, height: f.height }
    }
  })

  /** Python 桥客户端目录（qzrs.py / example.py 所在） */
  function bridgeClientDir(): string {
    return join(app.getPath('userData'), 'data', 'bridge')
  }

  // ---- Python 脚本（scripts/python/*.py，独立进程运行）----
  // 目录按需创建；脚本与 JS 脚本分开存放（JS 是 json、Python 是 .py 源文件）。
  function pyScriptsDir(): string {
    const d = join(store.getScriptsDir(), 'python')
    if (!existsSync(d)) mkdirSync(d, { recursive: true })
    return d
  }

  const pyManager = new PyScriptManager({
    onEvent: (evt) => send('pyscript:event', evt),
    // Python 进程退出后释放桥上悬挂的手指（脚本可能死在 touch_down 之后）
    releasePointers: () => bridge.releaseAllPointers()
  })

  /** 按设置启停 Python 桥；客户端文件无论开关与否都写（设置面板要展示目录） */
  function applyBridge(): void {
    writeBridgeClients(bridgeClientDir())
    const s = store.getSettings()
    if (s.bridgeEnabled) {
      bridge
        .start(Math.trunc(s.bridgePort) || 17399)
        .then(() => log(`[Python桥] 已监听 127.0.0.1:${s.bridgePort}（Token 见设置面板）`))
        .catch((err) => log(`[Python桥] 启动失败: ${err instanceof Error ? err.message : String(err)}`))
    } else {
      void bridge.stop()
    }
  }

  /**
   * 按设置注册/注销「停止全部脚本」全局热键（Electron globalShortcut）。
   * 热键是系统级的：脚本面板关着、投屏窗口没焦点、甚至切到别的应用都能触发，
   * 给"脚本停不下来"兜底。注册失败只记日志，不打断启动。
   */
  function applyScriptHotkey(): void {
    const wanted = String(store.getSettings().scriptStopHotkey || '').trim()
    if (wanted === scriptHotkeyActive) return
    if (scriptHotkeyActive) {
      try {
        globalShortcut.unregister(scriptHotkeyActive)
      } catch {
        /* ignore */
      }
      scriptHotkeyActive = ''
    }
    if (!wanted) return
    try {
      const ok = globalShortcut.register(wanted, () => {
        scriptEngine.stopAll()
        pyManager.stopAll()
        log(`[全局热键] ${wanted} 已停止全部脚本`)
      })
      if (ok) {
        scriptHotkeyActive = wanted
        log(`[全局热键] 已注册「${wanted}」→ 停止全部脚本`)
      } else {
        log(`[全局热键] 注册失败：${wanted} 可能已被其他程序占用或格式不对`)
      }
    } catch (err) {
      log(`[全局热键] 注册异常：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // ---- 断线自动重连 + 脚本自动重跑（方案 B）----
  // 脚本运行期间会话意外断开 → 主进程自动重建会话（复用原 sessionId），脚本因断线
  // 中止后，等会话重建成功再自动从头重跑同一个脚本。全程写详细日志（面板运行日志 +
  // logs/scripts 落盘），排查问题时能对得上完整时间线。
  const RECONNECT_ATTEMPTS = 20 // 每 3s 一次，最多约 60s 放弃
  const RECONNECT_INTERVAL_MS = 3000

  /** 正在运行的脚本 → 断线重跑所需完整参数（scripts:run 与重跑时登记） */
  const runningScriptsMeta = new Map<
    string,
    { sessionId: string; serial: string; opts: SessionOptions; loopMs: number; maxRounds: number; name: string }
  >()
  /** 因断线中止、等会话重建后自动重跑的脚本（key = scriptId） */
  const pendingRerun = new Map<
    string,
    { sessionId: string; serial: string; opts: SessionOptions; loopMs: number; maxRounds: number; name: string }
  >()
  /** 待重建的会话（key = sessionId） */
  const reconnectItems = new Map<string, { serial: string; opts: SessionOptions; attempts: number }>()
  let reconnectLoopTimer: NodeJS.Timeout | null = null
  let reconnectLoopBusy = false

  /** 把断线/重连/重跑这类系统级日志打进脚本面板运行日志 + 落盘（用户要求"详细记录"） */
  function sysScriptLog(line: string): void {
    send('script:event', { runId: 'sys', scriptId: '', name: '', state: 'log', line } satisfies ScriptRunEvent)
    if (scriptLogToFile) scriptLogger.write(line)
  }

  /** 脚本引擎断线报错的文案特征（checkStop 抛「会话已断开，脚本中止」） */
  function isDisconnectError(message: string): boolean {
    return message.includes('会话已断开') || message.includes('会话不存在或已断开')
  }

  /** 登记一个正在运行的脚本（断线后据此判断要不要重连、重跑时还原循环参数） */
  function rememberRunningScript(
    scriptId: string,
    sessionId: string,
    serial: string,
    opts: SessionOptions | undefined,
    loopMs: number,
    maxRounds: number,
    name: string
  ): void {
    if (!opts) return
    runningScriptsMeta.set(scriptId, { sessionId, serial, opts, loopMs, maxRounds, name })
  }

  /** 会话断开时调用：有脚本在跑才登记待重建并启动重建循环（幂等，重复触发无副作用） */
  function scheduleReconnect(sid: string, serial: string, opts: SessionOptions | undefined): void {
    if (!opts) return
    const needed =
      [...runningScriptsMeta.values()].some((m) => m.sessionId === sid) ||
      [...pendingRerun.values()].some((m) => m.sessionId === sid)
    if (!needed) return
    if (reconnectItems.has(sid)) return
    reconnectItems.set(sid, { serial, opts, attempts: 0 })
    sysScriptLog(`⚠ 会话断开（${serial}），检测到脚本正在运行，将自动重连并重跑`)
    ensureReconnectLoop()
  }

  function ensureReconnectLoop(): void {
    if (reconnectLoopTimer) return
    reconnectLoopTimer = setInterval(() => void reconnectAllTick(), RECONNECT_INTERVAL_MS)
  }

  /** 每 3s 一轮：设备上线就重建会话；超上限就放弃并清理待重跑 */
  async function reconnectAllTick(): Promise<void> {
    if (reconnectLoopBusy) return
    reconnectLoopBusy = true
    try {
      for (const [sid, item] of [...reconnectItems]) {
        // 用户已经手动停了脚本 → 不再需要重建
        const stillNeeded =
          [...runningScriptsMeta.values()].some((m) => m.sessionId === sid) ||
          [...pendingRerun.values()].some((m) => m.sessionId === sid)
        if (!stillNeeded) {
          reconnectItems.delete(sid)
          continue
        }
        if (sessions.has(sid)) {
          reconnectItems.delete(sid)
          continue
        }
        item.attempts++
        if (item.attempts > RECONNECT_ATTEMPTS) {
          reconnectItems.delete(sid)
          sysScriptLog(`✘ 会话 ${item.serial} 自动重连失败（重试 ${RECONNECT_ATTEMPTS} 次），放弃自动重跑`)
          for (const [k, m] of pendingRerun) if (m.sessionId === sid) pendingRerun.delete(k)
          continue
        }
        try {
          // tcpip 设备先 adb connect（幂等，设备没上线会失败）；USB 设备直接重建
          if (/^[0-9.]+:\d+$/.test(item.serial)) {
            await ensureAdb().connect(item.serial, 10000)
          }
          sysScriptLog(`⏳ 尝试重连设备 ${item.serial} 并重建会话（第 ${item.attempts} 次）…`)
          startSession(item.serial, item.opts, sid)
        } catch (err) {
          sysScriptLog(`⏳ 重连尝试 ${item.attempts} 失败：${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (reconnectItems.size === 0 && reconnectLoopTimer) {
        clearInterval(reconnectLoopTimer)
        reconnectLoopTimer = null
      }
    } finally {
      reconnectLoopBusy = false
    }
  }

  /** 会话重建成功（onStarted）后：把等这个会话的脚本自动重跑 */
  function maybeRerunScripts(sessionId: string): void {
    reconnectItems.delete(sessionId)
    for (const [scriptId, m] of [...pendingRerun]) {
      if (m.sessionId !== sessionId) continue
      pendingRerun.delete(scriptId)
      sysScriptLog(`✔ 会话已重建，自动重跑脚本「${m.name}」`)
      const script = store.getScripts().find((s) => s.id === scriptId)
      if (!script) {
        sysScriptLog(`✘ 自动重跑失败：脚本「${m.name}」已不存在`)
        continue
      }
      try {
        scriptEngine.run(script, sessionId, { loopMs: m.loopMs, maxRounds: m.maxRounds })
        rememberRunningScript(scriptId, sessionId, m.serial, m.opts, m.loopMs, m.maxRounds, m.name)
      } catch (err) {
        sysScriptLog(`✘ 自动重跑脚本「${m.name}」失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  // ---- OCR 模型下载 ----
  // 模型不进安装包，设置里按需下载（GitHub Release 默认源，electron.net 走系统代理）。
  const ocrDownloader = new OcrModelDownloader()
  ocrDownloader.onProgress((p: OcrProgress) => send('ocr:progress', p))

  // ---- OCR 推理引擎 ----
  // 单例懒加载：模型文件由上面的下载器拉到本地模型目录，引擎用 onnxruntime-node 推理。
  // 模型加载慢（det ~400ms），首次 ocrText 调用时才加载，之后常驻复用。
  const ocrEngine = new OcrEngine(resolveOcrModelDir())

  // ---- session management ----
  function startSession(serial: string, opts: SessionOptions, reuseId?: string): { sessionId: string } {
    const a = ensureAdb()
    // 断线自动重连时复用原 sessionId：脚本/渲染层都不需要感知会话换了个 id
    const sessionId = reuseId || `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const session = new ScrcpySession(sessionId, a, serial, opts, serverPath, {
      onStarted: (info) => {
        sessions.set(sessionId, { session, serial, opts })
        videoSizes.set(sessionId, { width: info.width, height: info.height })
        startStatsPolling()
        send('session:state', { sessionId, state: 'started', serial, deviceName: info.deviceName, width: info.width, height: info.height } satisfies SessionStateEvent)
        log(`[${info.deviceName}] 已连接，视频 ${info.width}x${info.height}`)
        // 断线重连成功 → 把等待这个会话的脚本自动重跑
        maybeRerunScripts(sessionId)
      },
      onFrame: (sid, data, pts, isKey, isConfig) => {
        const evt: FrameEvent = { sessionId: sid, data, pts, isKey, isConfig }
        send('session:frame', evt)
      },
      onStreamMeta: (meta: StreamMeta) => {
        videoSizes.set(meta.sessionId, { width: meta.width, height: meta.height })
        send('session:meta', meta)
      },
      onAudioMeta: (meta: AudioMeta) => {
        send('session:audio-meta', meta)
      },
      onAudioFrame: (sid, data, pts, isConfig) => {
        const evt: AudioFrameEvent = { sessionId: sid, data, pts, isConfig }
        send('session:audio', evt)
      },
      onAudioDisabled: (sid, reason) => {
        // 音频是可选能力：Android < 11、采集被占用、配置错误都会走这里，视频不受影响
        log(`[音频] ${reason}`)
        send('session:audio-disabled', { sessionId: sid, reason })
      },
      onStopped: (sid) => {
        const h = sessions.get(sid)
        const serial = h?.serial ?? ''
        const opts = h?.opts
        sessions.delete(sid)
        videoSizes.delete(sid)
        dropFrameCache(sid)
        if (sessions.size === 0) stopStatsPolling()
        send('session:state', { sessionId: sid, serial, state: 'stopped' } satisfies SessionStateEvent)
        // 意外断开（用户主动停投屏会先置 disposed，不会走到这里）→ 尝试自动重连
        scheduleReconnect(sid, serial, opts)
      },
      onError: (sid, message) => {
        const h = sessions.get(sid)
        const serial = h?.serial ?? ''
        const opts = h?.opts
        sessions.delete(sid)
        videoSizes.delete(sid)
        dropFrameCache(sid)
        if (sessions.size === 0) stopStatsPolling()
        send('session:state', { sessionId: sid, serial, state: 'error', message } satisfies SessionStateEvent)
        log(`[错误] ${message}`)
        // 启动失败/协议错误也走同一条重连逻辑（有脚本在跑才真正重连）
        scheduleReconnect(sid, serial, opts)
      },
      onClipboard: (sid, text) => {
        clipboard.writeText(text)
        send('session:state', { sessionId: sid, state: 'clipboard', text } satisfies SessionStateEvent)
      },
      onLog: (_sid, line) => {
        if (line) log(line)
      }
    })
    sessions.set(sessionId, { session, serial, opts })
    void session.start()
    return { sessionId }
  }

  // ---- IPC handlers ----
  ipcMain.handle('devices:list', () => refreshDevices())
  ipcMain.handle('devices:refresh', () => refreshDevices())

  // 重命名设备（用户别名；空串 = 清除）。立即写盘并刷新列表。
  ipcMain.handle('devices:rename', async (_e, serial: string, alias: string) => {
    try {
      store.renameDevice(String(serial), String(alias ?? ''))
      await refreshDevices()
      return { ok: true }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 拖动排序：渲染层把拖完的完整 serial 顺序发过来，主进程写 order 并刷新
  ipcMain.handle('devices:reorder', async (_e, orderedSerials: unknown) => {
    try {
      if (!Array.isArray(orderedSerials)) return { ok: false, message: '参数错误' }
      store.setDeviceOrder(orderedSerials.map(String))
      await refreshDevices()
      return { ok: true }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 扫描局域网内开放 adb 端口的设备（adb tcpip 模式不发 mDNS 广播，只能扫端口）
  // allSubnets=true 时额外连虚拟机/虚拟网卡网段一起扫（慢很多，按需开启）；回环两种模式都会扫。
  // 深度扫描还会带上设置里手填的「额外扫描网段」——那是给设备挂在别的 VLAN、
  // 本机网卡上根本没这个地址的场景兜底的。
  ipcMain.handle('devices:scan', async (_e, port?: number, allSubnets?: boolean) => {
    try {
      const p = port ?? 5555
      const prefixes = allSubnets ? deepScanSubnets() : fastScanSubnets()
      const extras = allSubnets ? parseSubnets(store.getSettings().extraScanSubnets) : EMPTY_EXTRA

      const autoRanges = prefixes
        .map(subnetPrefixToRange)
        .filter((r): r is IpRange => r !== null)
      // 合并重叠/相邻区间：用户的额外网段可能正好落在本机网卡网段内，
      // mergeRanges 会把它们并成一段，避免同一批地址被扫两遍。
      const ranges = allSubnets ? mergeRanges([...autoRanges, ...extras.ranges]) : autoRanges

      // 展示用：自动网段按习惯显示成 x.y.z.0/24，用户条目显示其归一化后的串
      const scanned = [
        ...prefixes.map((s) => `${s}.0/24`),
        ...(allSubnets ? extras.display : [])
      ]

      let found = await scanLanAdb(p, { ranges })
      // 一台都没扫到时自动重试一次：设备偶发无响应会导致误报"未发现"
      if (found.length === 0) {
        found = await scanLanAdb(p, { ranges, timeoutMs: 700, concurrency: 96 })
      }
      return {
        ok: true,
        ips: found,
        subnets: scanned,
        // settings.json 被手改坏时能在这里告诉用户，而不是静默少扫一段
        extraErrors: allSubnets ? extras.errors : []
      }
    } catch (err) {
      return {
        ok: false,
        ips: [],
        subnets: [],
        extraErrors: [],
        message: err instanceof Error ? err.message : String(err)
      }
    }
  })

  ipcMain.handle('device:connect', async (_e, hostPort: string) => {
    try {
      const a = ensureAdb()
      // 半死 transport（state=offline）先断一次：否则 adb 只回 already connected，
      // 用户会看到「点了重新连接还是离线」。正常在线/没连过的地址不受影响。
      if (lastLiveStates.get(hostPort) === 'offline') {
        await a.disconnect(hostPort).catch(() => null)
      }
      // ★ adb 失败时退出码也是 0 → 交给 connectAndConfirm 看文案 + 设备表真实状态
      return await connectAndConfirm(a, hostPort)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('device:disconnect', async (_e, hostPort: string) => {
    try {
      const a = ensureAdb()
      await a.disconnect(hostPort)
      await refreshDevices()
      return { ok: true }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 从历史列表里删除设备。tcpip 设备（serial 形如 host:port）需先 adb disconnect，
  // 否则下一次 3s 轮询会立刻把它当成在线设备重新写回历史，表现为「删不掉」。
  // USB 设备拔不掉，若仍插着会在下次轮询时重新出现（菜单里已提示）。
  ipcMain.handle('devices:forget', async (_e, serial: string) => {
    try {
      if (/^.+:\d+$/.test(serial)) {
        try {
          await ensureAdb().disconnect(serial)
        } catch {
          /* adb 不可用时也允许从历史里删掉 */
        }
      }
      store.forgetDevice(serial)
      await refreshDevices()
      return { ok: true }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  /**
   * 无线调试配对（Android 11+）：`adb pair HOST:PAIRING_PORT 六位配对码`。
   *
   * 只负责配对（交换密钥），不负责连接：配对端口和连接端口是两个不同的随机端口，
   * 由渲染层在配对成功后再拿「无线调试」页上的 IP:端口 调 device:connect。
   * 失败的典型输出：`Failed to pair: incorrect pairing code` / `failed to connect to ...`。
   */
  ipcMain.handle('device:pair', async (_e, hostPort: string, code: string) => {
    try {
      const host = (hostPort || '').trim()
      const pin = (code || '').trim()
      if (!host) return { ok: false, message: '请填写配对地址（IP:配对端口）' }
      if (!/^\d{6}$/.test(pin)) return { ok: false, message: '配对码是手机屏幕上的 6 位数字' }
      const r = await ensureAdb().pair(host, pin)
      const out = `${r.stdout}\n${r.stderr}`.trim()
      if (pairSucceeded(r)) return { ok: true, message: host }
      // adb 的原始报错对用户没意义，翻译成能照着做的提示
      const low = out.toLowerCase()
      let hint: string
      if (/unknown command/.test(low)) {
        hint = '当前 adb 版本太老，不支持配对（需要 platform-tools 30+）'
      } else if (/failed to pair|incorrect pairing code|wrong password/.test(low)) {
        hint = '配对码不对或已失效：手机上的弹窗关掉重新「使用配对码配对设备」，用最新那 6 位'
      } else if (/couldn't read status message|protocol fault|failed to connect|connection refused|timed out/.test(low)) {
        hint = `连不上配对端口 ${host}：确认手机与电脑同一网络、弹窗还开着、端口没填成连接端口`
      } else {
        hint = out || '配对失败'
      }
      return { ok: false, message: hint }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  /**
   * mDNS 发现当前在广播的 adb 设备（Android 11+ 无线调试）。
   *
   * 为什么必须有这条路：无线调试的端口是**随机**的（实测 192.168.11.111:38127），
   * 扫 5555 扫不到、历史里也记不住，只能靠 mDNS。手机停在配对弹窗时还会多一条
   * `_adb-tls-pairing._tcp`，正好用来把配对端口自动填进向导。
   * 失败（老 platform-tools 没有 mdns 子命令 / 系统禁用组播）不抛错，返回 ok=false 让 UI 降级到扫描。
   */
  ipcMain.handle('devices:mdns', async () => {
    try {
      const r = await ensureAdb().mdnsServices()
      const text = `${r.stdout}\n${r.stderr}`
      if (r.code !== 0 || /unknown command|not supported/i.test(text)) {
        return { ok: false, connects: [], pairings: [], message: (r.stderr || r.stdout).trim() || 'adb 不支持 mdns' }
      }
      const { connects, pairings } = groupMdnsServices(parseMdnsServices(r.stdout))
      return { ok: true, connects, pairings }
    } catch (err) {
      return { ok: false, connects: [], pairings: [], message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('device:tcpip', async (_e, serial: string, port: number) => {
    try {
      const a = ensureAdb()
      const ip = await a.getDeviceIp(serial)
      if (!ip) return { ok: false, message: '无法获取设备 IP' }
      const r = await a.tcpip(serial, port)
      if (r.code !== 0) return { ok: false, message: r.stdout || r.stderr }
      // wait a moment then connect（adbd 重启后第一次 connect 常被拒，多试几次）
      await new Promise((res) => setTimeout(res, 1000))
      const c = await connectAndConfirm(a, `${ip}:${port}`, { attempts: 3, gapMs: 800 })
      if (!c.ok) return { ok: false, message: `已切换为无线（${ip}:${port}），但连接失败：${c.message}` }
      return { ok: true, message: `${ip}:${port}` }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('session:start', (_e, serial: string, opts: SessionOptions) => {
    try {
      return { sessionId: startSession(serial, opts).sessionId }
    } catch (err) {
      // 同步失败（如未找到 adb / scrcpy-server）：startSession 里 ensureAdb() 会 throw，
      // 这里转为 error 事件，让渲染层按 serial 清理占位并弹错误提示，而非静默卡在 connecting。
      const msg = err instanceof Error ? err.message : String(err)
      send('session:state', { sessionId: '', serial, state: 'error', message: msg } satisfies SessionStateEvent)
      return { sessionId: '' }
    }
  })
  ipcMain.handle('session:stop', async (_e, sessionId: string) => {
    const h = sessions.get(sessionId)
    if (h) await h.session.stop()
    sessions.delete(sessionId)
    videoSizes.delete(sessionId)
    dropFrameCache(sessionId)
    if (sessions.size === 0) stopStatsPolling()
  })

  // ---- external scrcpy fallback ----
  // 当内置 WebCodecs 渲染异常（绿屏 / 竖屏裁切）时，作为临时回退方案启动官方
  // scrcpy.exe 独立窗口；不嵌入到 Electron 窗口（嵌入需要 Win32 SetParent/native module），
  // 后续再做。后端不接管视频流，控制指令继续走原来的 session:control（如果已起会话）。
  ipcMain.handle('external-scrcpy:launch', async (_e, serial: string) => {
    if (externalScrcpys.has(serial)) {
      return { ok: true, message: '已存在 scrcpy 窗口' }
    }
    const settings = store.getSettings()
    const exe = findScrcpy(settings.scrcpyPath)
    if (!exe) {
      return {
        ok: false,
        message: '未找到 scrcpy.exe，请在设置里指定 scrcpy 路径或安装官方 scrcpy 后加入 PATH'
      }
    }
    try {
      // 注意：scrcpy 的 --no-control 是布尔开关（不接受参数），默认就启用控制，
      // 不要传 --no-control=false（会报 "option doesn't take an argument" 导致秒退）。
      // 打包版裁掉了 scrcpy/ 里重复的 adb.exe（省 8.2MB），所以把自带 adb 的目录
      // 注入 PATH 并设置 ADB 环境变量，让 scrcpy.exe 能找到 adb。
      const selfAdb = findAdb(settings.adbPath)
      const adbDir = selfAdb ? dirname(selfAdb) : ''
      const env: NodeJS.ProcessEnv = { ...process.env }
      if (selfAdb) {
        env['ADB'] = selfAdb
        env['PATH'] = `${dirname(selfAdb)};${process.env['PATH'] ?? ''}`
      }
      const proc = spawn(
        exe,
        ['-s', serial, '--window-title', `QZRS Scrcpy - ${serial}`],
        {
          windowsHide: false,
          stdio: 'ignore',
          detached: false,
          cwd: dirname(exe),
          env
        }
      )
      externalScrcpys.set(serial, proc)
      proc.on('exit', () => {
        externalScrcpys.delete(serial)
        log(`[scrcpy] 窗口已关闭 serial=${serial}`)
      })
      proc.on('error', (e) => {
        externalScrcpys.delete(serial)
        log(`[scrcpy] 启动失败: ${e.message}`)
      })
      log(`[scrcpy] 已启动 external-scrcpy serial=${serial}`)
      return { ok: true, path: exe }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, message: msg }
    }
  })
  ipcMain.handle('external-scrcpy:stop', async (_e, serial: string) => {
    const proc = externalScrcpys.get(serial)
    if (proc) {
      try {
        proc.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      externalScrcpys.delete(serial)
    }
  })
  ipcMain.handle('external-scrcpy:resolve', () => {
    const settings = store.getSettings()
    return findScrcpy(settings.scrcpyPath) ?? ''
  })

  ipcMain.on('session:control', (_e, sessionId: string, cmd: ControlCommand) => {
    const h = sessions.get(sessionId)
    if (h) h.session.sendControl(cmd)
    dropFrameMemo(sessionId) // 手动注入同样让「画面未变」短路失效
  })

  ipcMain.handle('session:broadcast', (_e, sessionIds: string[], cmd: ControlCommand) => {
    for (const id of sessionIds) {
      const h = sessions.get(id)
      if (h) h.session.sendControl(cmd)
      dropFrameMemo(id)
    }
  })

  ipcMain.handle('device:shell', async (_e, serial: string, command: string) => {
    try {
      const a = ensureAdb()
      return await a.shell(serial, command, 120000)
    } catch (err) {
      return { code: -1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }
    }
  })

  // ---- 系统信息（一条组合命令 + 主进程解析成结构化对象）----
  ipcMain.handle('device:sysinfo', async (_e, serial: string) => {
    try {
      const a = ensureAdb()
      const cmd = [
        'echo "QZRS_MODEL=$(getprop ro.product.model)"',
        'echo "QZRS_BRAND=$(getprop ro.product.brand)"',
        'echo "QZRS_DEVICE=$(getprop ro.product.device)"',
        'echo "QZRS_ANDROID=$(getprop ro.build.version.release)"',
        'echo "QZRS_SDK=$(getprop ro.build.version.sdk)"',
        'echo "QZRS_BUILD=$(getprop ro.build.display.id)"',
        'echo "QZRS_SERIAL=$(getprop ro.serialno)"',
        'echo "QZRS_CPU=$(grep -m1 Hardware /proc/cpuinfo 2>/dev/null | cut -d: -f2 | xargs)"',
        'echo "QZRS_CORES=$(grep -c ^processor /proc/cpuinfo 2>/dev/null)"',
        'echo "QZRS_MEMTOTAL=$(grep MemTotal /proc/meminfo | tr -s " " | cut -d" " -f2)"',
        'echo "QZRS_MEMAVAIL=$(grep MemAvailable /proc/meminfo | tr -s " " | cut -d" " -f2)"',
        'echo "QZRS_UPTIME=$(cut -d" " -f1 /proc/uptime)"',
        'echo "QZRS_RES=$(wm size 2>/dev/null | grep -i physical | head -1 | sed "s/.*: *//")"',
        'echo "QZRS_DENSITY=$(wm density 2>/dev/null | grep -i physical | head -1 | sed "s/.*: *//")"',
        'echo "QZRS_BATT=$(dumpsys battery 2>/dev/null | grep -m1 level | tr -d "\r" | sed "s/.*: *//")"',
        'echo "QZRS_BATTSTATUS=$(dumpsys battery 2>/dev/null | grep -m1 status | tr -d "\r" | sed "s/.*: *//")"',
        'echo "QZRS_BATTTEMP=$(dumpsys battery 2>/dev/null | grep -m1 temperature | tr -d "\r" | sed "s/.*: *//")"',
        'echo "QZRS_ROOT=$(which su >/dev/null 2>&1 && echo yes || echo no)"',
        'echo QZRS_DF_BEGIN',
        'df -h /data /sdcard /system 2>/dev/null | tail -n +2',
        'echo QZRS_DF_END'
      ].join('\n')
      const r = await a.shell(serial, cmd, 30000)
      if (r.code !== 0 && !r.stdout) {
        return { ok: false, message: (r.stderr || '获取系统信息失败').trim() }
      }
      return parseSystemInfo(r.stdout)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // ---- 网络信息 ----
  ipcMain.handle('device:netinfo', async (_e, serial: string) => {
    try {
      const a = ensureAdb()
      const cmd = [
        'echo "QZRS_SSID=$(dumpsys wifi 2>/dev/null | grep -m1 "mWifiInfo" | sed "s/.*SSID: //; s/,.*//")"',
        'echo "QZRS_BSSID=$(dumpsys wifi 2>/dev/null | grep -m1 "mWifiInfo" | sed "s/.*BSSID: //; s/,.*//")"',
        'echo "QZRS_RSSI=$(dumpsys wifi 2>/dev/null | grep -m1 "mWifiInfo" | sed "s/.*RSSI: //; s/,.*//")"',
        'echo "QZRS_GW=$(ip route 2>/dev/null | grep default | head -1 | tr -s " " | cut -d" " -f3)"',
        'echo "QZRS_DNS1=$(getprop net.dns1)"',
        'echo "QZRS_DNS2=$(getprop net.dns2)"',
        'echo "QZRS_CARRIER=$(getprop gsm.operator.alpha)"',
        'echo QZRS_IF_BEGIN',
        'ip -o -4 addr show 2>/dev/null | tr -s " " | cut -d" " -f2,4',
        'echo QZRS_IF_END'
      ].join('\n')
      const r = await a.shell(serial, cmd, 30000)
      if (r.code !== 0 && !r.stdout) {
        return { ok: false, message: (r.stderr || '获取网络信息失败').trim() }
      }
      return parseNetworkInfo(r.stdout)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // ---- 应用管理：列表（包名 + 应用名；第三方应用顺带解析 label）----
  ipcMain.handle('device:apps:list', async (_e, serial: string, includeSystem: boolean) => {
    try {
      const a = ensureAdb()
      // 第三方应用：用一次 shell 循环把每个包的 label 一起解析出来（循环跑在设备端，只有一次 adb 往返）。
      // 系统应用数量多（300+），逐个 resolve 会拖十几秒，且用户基本只关心第三方 → 系统视图只给包名。
      const listCmd = includeSystem
        ? "pm list packages 2>/dev/null | sed 's/package://'"
        : [
            "pm list packages -3 2>/dev/null | sed 's/package://' | while read -r p; do",
            '  lbl=$(cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER "$p" 2>/dev/null | grep -m1 "^label=" | sed "s/^label=//")',
            "  printf '%s|%s\\n' \"$p\" \"$lbl\"",
            'done'
          ].join('\n')
      const r = await a.shell(serial, listCmd, 60000)
      if (r.code !== 0 && !r.stdout) {
        return { ok: false, message: (r.stderr || '获取应用列表失败').trim(), apps: [] }
      }
      const apps: AppInfo[] = r.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((line) => {
          const i = line.indexOf('|')
          const pkg = i >= 0 ? line.slice(0, i).trim() : line.trim()
          const label = i >= 0 ? line.slice(i + 1).trim() : ''
          return { pkg, label, versionName: '', versionCode: '' }
        })
        .filter((x) => x.pkg)
      return { ok: true, apps }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err), apps: [] }
    }
  })

  // ---- 应用管理：操作（启动/停止/卸载/清数据/详情）----
  ipcMain.handle('device:apps:action', async (_e, serial: string, action: AppAction, pkg: string) => {
    try {
      const a = ensureAdb()
      const p = String(pkg || '').trim()
      if (!p) return { ok: false, message: '缺少包名' }
      let cmd = ''
      let timeout = 30000
      switch (action) {
        case 'launch':
          cmd = `monkey -p ${p} -c android.intent.category.LAUNCHER 1`
          break
        case 'stop':
          cmd = `am force-stop ${p}`
          break
        case 'uninstall':
          cmd = `pm uninstall ${p}`
          timeout = 60000
          break
        case 'clear':
          cmd = `pm clear ${p}`
          timeout = 60000
          break
        case 'info':
          cmd = [
            `echo "label=$(cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${p} 2>/dev/null | grep -m1 '^label=' | sed 's/^label=//')"`,
            `dumpsys package ${p} | grep -E 'versionName=|versionCode=|userId=|firstInstallTime=|lastUpdateTime='`
          ].join('\n')
          break
        default:
          return { ok: false, message: '未知操作' }
      }
      const r = await a.shell(serial, cmd, timeout)
      const out = (r.stdout || '').trim()
      const err = (r.stderr || '').trim()
      const detail = action === 'info' ? out : undefined
      const ok = r.code === 0 && !/(Error|Failure|Exception)/i.test(err)
      return { ok, message: ok ? (out || '成功') : (err || out || `执行失败（exit ${r.code}）`), detail }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // ---- 应用管理：取应用图标（懒加载，返回 base64）----
  ipcMain.handle('device:app:icon', async (_e, serial: string, pkg: string) => {
    try {
      const a = ensureAdb()
      const p = String(pkg || '').trim()
      // 包名白名单（来自 pm list packages，只允许字母数字._），防命令注入
      if (!/^[a-zA-Z0-9._]+$/.test(p)) return { ok: false, pkg: p, message: '非法包名' }

      // 1. 定位 APK 路径（split APK 取 base）
      const apkOut = await a.execOut(
        serial,
        `pm path "${p}" 2>/dev/null | head -1 | sed 's/^package://'`,
        10000
      )
      const apkPath = apkOut.toString('utf8').trim().split(/\r?\n/)[0].trim()
      if (!apkPath.endsWith('.apk')) return { ok: false, pkg: p, message: '未找到 APK 路径' }

      // 2. 解析 manifest + arsc 拿真实资源路径（统一路径，资源混淆与否都正确）
      return await extractByParse(a, serial, p, apkPath)
    } catch (err) {
      return { ok: false, pkg: String(pkg || ''), message: err instanceof Error ? err.message : String(err) }
    }
  })

  // ---- 系统日志（logcat 流式）----
  ipcMain.handle('device:logcat:start', (_e, serial: string, filter: string) => {
    try {
      const a = ensureAdb()
      // 过滤串白名单：只允许 tag:level 语法里的字符，避免命令注入
      const f = /^[a-zA-Z0-9:* ._\-]+$/.test(String(filter || '')) ? String(filter).trim() : ''
      const old = logcatProcs.get(serial)
      if (old) {
        try {
          old.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
      const proc = a.streamShell(
        serial,
        f ? `logcat -v time ${f}` : 'logcat -v time',
        (line) => send('logcat:line', { serial, line }),
        () => logcatProcs.delete(serial)
      )
      logcatProcs.set(serial, proc)
      return { ok: true }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('device:logcat:stop', (_e, serial: string) => {
    const proc = logcatProcs.get(serial)
    if (proc) {
      try {
        proc.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      logcatProcs.delete(serial)
    }
    return { ok: true }
  })

  ipcMain.handle('device:logcat:clear', async (_e, serial: string) => {
    try {
      const a = ensureAdb()
      await a.shell(serial, 'logcat -c', 30000)
      return { ok: true }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('device:push', async (_e, serial: string, localPath: string, remotePath: string) => {
    try {
      const a = ensureAdb()
      // 以 "/" 结尾 = 目标目录：文件名由我们自己拼，不能交给 adb 推断。
      // Windows 版 adb 在 remote 是目录时按 "/" 切本地路径取文件名，遇到
      // `D:\浏览器下载\x.apk` 这种反斜杠路径会拼成 `/sdcard/Download/浏览器下载\x.apk`
      // → remote couldn't create file: Operation not permitted。
      const target = remotePath.endsWith('/') ? remotePath + basename(localPath) : remotePath
      const r = await a.push(serial, localPath, target)
      return { ok: r.code === 0, message: (r.stdout || r.stderr).trim() }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('dialog:openFile', async (_e: IpcMainInvokeEvent) => {
    const win = getWin()
    const res = await dialog.showOpenDialog(win!, { properties: ['openFile'] })
    return res.canceled ? null : res.filePaths[0]
  })

  ipcMain.handle('settings:get', () => store.getSettings())
  ipcMain.handle('settings:set', (_e, s: AppSettings) => {
    store.setSettings(s)
    // 脚本日志落盘开关 / 全局停止热键都可能变了，同步内存镜像并重注册
    scriptLogToFile = s.scriptLogToFile === true
    applyScriptHotkey()
    // re-resolve adb/server if path changed
    adb = null
    adbPath = ''
    // 窗口底色跟随主题（浅色模式下不能还是深色）
    const bg = themeBackground(s.theme)
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.setBackgroundColor(bg)
    }
    // adb 路径可能变了：按新路径重启 track-devices 监听（失败自动退回轮询）
    restartDeviceWatcher()
    // Python 桥开关/端口可能变了
    applyBridge()
    // 定时启动配置也可能被整份覆盖了（设置页/外部编辑）→ 重排
    scheduler.reload()
  })
  ipcMain.handle('settings:resolvePaths', () => {
    try {
      ensureAdb()
      return { adbPath, serverPath }
    } catch {
      return { adbPath: findAdb(store.getSettings().adbPath) ?? '', serverPath: findServer(store.getSettings().serverPath) ?? '' }
    }
  })
  // ---- 自更新（软件更新）----
  // 状态是主进程的一份快照，渲染层只读不拼：checking/available/downloading/staged 的
  // 语义都在 update-service 里，界面上任何一处自己推断都会出现两份真相。
  ipcMain.handle('update:state', () => updateService.snapshot())
  ipcMain.handle('update:check', () => updateService.check())
  ipcMain.handle('update:download', () => updateService.download())
  ipcMain.handle('update:apply', () => updateService.applyAndRestart())
  ipcMain.handle('update:openDir', async () => {
    const dir = updateService.ensureDir()
    const err = await shell.openPath(dir)
    return err ? { ok: false, message: err, dir } : { ok: true, dir }
  })

  ipcMain.handle('keymaps:get', () => store.getKeymaps())
  ipcMain.handle('keymaps:set', (_e, k: KeymapConfig[]) => store.setKeymaps(k))

  // 导出单个方案为 json 文件（默认落在方案文件夹里，文件名取方案名）
  ipcMain.handle('keymaps:export', async (_e, id: string) => {
    const cfg = store.getKeymaps().find((c) => c.id === id)
    if (!cfg) return { ok: false, message: '方案不存在' }
    const safe = (cfg.name || 'keymap').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)
    const win = getWin()
    const saveOpts: SaveDialogOptions = {
      title: '导出按键方案',
      defaultPath: join(store.getKeymapsDir(), `${safe}.json`),
      filters: [{ name: '按键方案', extensions: ['json'] }]
    }
    const res = win ? await dialog.showSaveDialog(win, saveOpts) : await dialog.showSaveDialog(saveOpts)
    if (res.canceled || !res.filePath) return { ok: false, message: '已取消' }
    try {
      writeFileSync(res.filePath, JSON.stringify(cfg, null, 2), 'utf8')
      return { ok: true, path: res.filePath }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 从 json 导入方案，兼容单方案文件和方案数组；id/名称冲突自动改名
  ipcMain.handle('keymaps:import', async () => {
    const win = getWin()
    const openOpts: OpenDialogOptions = {
      title: '导入按键方案',
      filters: [{ name: '按键方案', extensions: ['json'] }],
      properties: ['openFile']
    }
    const res = win ? await dialog.showOpenDialog(win, openOpts) : await dialog.showOpenDialog(openOpts)
    if (res.canceled || res.filePaths.length === 0) return { ok: false, message: '已取消' }
    try {
      const raw: unknown = JSON.parse(readFileSync(res.filePaths[0], 'utf8'))
      const incoming = (Array.isArray(raw) ? raw : [raw]) as KeymapConfig[]
      const list = store.getKeymaps()
      const ids = new Set(list.map((c) => c.id))
      const names = new Set(list.map((c) => c.name))
      const added: KeymapConfig[] = []
      for (const cfg of incoming) {
        if (!cfg || typeof cfg !== 'object' || !Array.isArray(cfg.bindings)) continue
        let id = cfg.id || `km${Date.now().toString(36)}`
        if (ids.has(id)) id = `km${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`
        let name = cfg.name || '导入的方案'
        if (names.has(name)) name = `${name} (导入)`
        ids.add(id)
        names.add(name)
        added.push({
          ...cfg,
          id,
          name,
          bindings: cfg.bindings,
          overlays: Array.isArray(cfg.overlays) ? cfg.overlays : []
        })
      }
      if (added.length === 0) return { ok: false, message: '文件中没有有效的按键方案' }
      const next = [...list, ...added]
      store.setKeymaps(next)
      return { ok: true, keymaps: next, added: added.length }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('keymaps:openDir', () => {
    const dir = store.getKeymapsDir()
    void shell.openPath(dir)
    return { ok: true, dir }
  })

  // ---- user scripts（JS 自动化）----
  ipcMain.handle('scripts:list', () => store.getScripts())

  // 保存脚本（id 为空 = 新建）。name trim + 40 字上限，code 100k 上限（与引擎一致）。
  ipcMain.handle('scripts:save', (_e, id: string, name: string, code: string) => {
    try {
      const trimmedName = String(name ?? '').trim().slice(0, 40) || '未命名脚本'
      const trimmedCode = String(code ?? '')
      if (trimmedCode.trim().length === 0) return { ok: false, message: '脚本内容为空' }
      if (trimmedCode.length > 100_000) return { ok: false, message: '脚本过长（>100000 字符）' }
      let list = store.getScripts()
      let scriptId = String(id ?? '').trim()
      if (scriptId) {
        if (!list.some((s) => s.id === scriptId)) return { ok: false, message: '脚本不存在（可能已被删除）' }
        list = list.map((s) => (s.id === scriptId ? { ...s, name: trimmedName, code: trimmedCode, updatedAt: Date.now() } : s))
      } else {
        scriptId = `sc${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`
        list = [...list, { id: scriptId, name: trimmedName, code: trimmedCode, updatedAt: Date.now() }]
      }
      const next = store.setScripts(list)
      return { ok: true, id: scriptId, scripts: next }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('scripts:delete', (_e, id: string) => {
    try {
      const next = store.setScripts(store.getScripts().filter((s) => s.id !== String(id)))
      return { ok: true, scripts: next }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 运行脚本：渲染层把目标会话 sessionId 发过来（一个脚本同一时间只跑一份）。
  // 引擎把 started/log/done/stopped/error 通过 'script:event' 推给渲染层。
  ipcMain.handle('scripts:run', (_e, scriptId: string, sessionId: string, loopMs?: number, maxRounds?: number) => {
    try {
      const script = store.getScripts().find((s) => s.id === String(scriptId))
      if (!script) return { ok: false, message: '脚本不存在' }
      const sid = String(sessionId)
      const loop = Number(loopMs) || 0
      const rounds = Number(maxRounds) || 0
      // loopMs > 0 = 录制宏的「每 N 秒重播一遍」；loopMs < 0 = 连续循环（跑完立即重跑）；都由引擎包成 while 循环
      const { runId } = scriptEngine.run(script, sid, { loopMs: loop, maxRounds: rounds })
      // 登记运行参数：断线自动重连（方案 B）时据此判断要不要重建会话、重跑时还原参数
      const h = sessions.get(sid)
      rememberRunningScript(String(scriptId), sid, h?.serial ?? '', h?.opts, loop, rounds, script.name)
      return { ok: true, runId }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('scripts:stop', (_e, runId: string) => {
    scriptEngine.stop(String(runId))
    return { ok: true }
  })

  ipcMain.handle('scripts:running', () => scriptEngine.running())

  // 定时启动：读配置（带主进程算好的下次运行时间，UI 直接展示）
  ipcMain.handle('scripts:schedules', () => {
    const scripts = store.getScripts()
    return scheduler
      .status()
      .map((s) => ({ ...s, scriptName: scripts.find((x) => x.id === s.scriptId)?.name || '(脚本已删除)' }))
  })

  // 存定时启动配置（整份覆盖；校验并夹住越界值，坏数据不进 settings.json）
  ipcMain.handle('scripts:setSchedules', (_e, list: ScriptSchedule[]) => {
    try {
      if (!Array.isArray(list)) return { ok: false, message: '参数不对' }
      const clean: ScriptSchedule[] = []
      for (const raw of list) {
        const id = String(raw?.scriptId ?? '').trim()
        if (!id || clean.some((x) => x.scriptId === id)) continue
        const at = String(raw?.at ?? '').trim()
        clean.push({
          scriptId: id,
          enabled: raw?.enabled === true,
          mode: raw?.mode === 'daily' ? 'daily' : 'interval',
          everyMinutes: Math.min(1440, Math.max(1, Math.round(Number(raw?.everyMinutes) || 30))),
          at: parseHHMM(at) !== null ? at : '09:00',
          serial: String(raw?.serial ?? '').trim()
        })
      }
      store.setSettings({ ...store.getSettings(), scriptSchedules: clean })
      scheduler.reload()
      return { ok: true, count: clean.length }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })
  // 启动时就把已启用的定时任务排上（应用重启后从"现在"重新计时不补跑）
  scheduler.start()

  ipcMain.handle('scripts:openDir', () => {
    void shell.openPath(store.getScriptsDir())
    return { ok: true, dir: store.getScriptsDir() }
  })

  // 脚本运行日志目录（logs/scripts；展示 + 打开用）
  ipcMain.handle('scripts:logDir', () => scriptLogger.dir ?? scriptLogDirCandidates()[0])
  ipcMain.handle('scripts:openLogDir', () => {
    void shell.openPath(scriptLogger.dir ?? scriptLogDirCandidates()[0])
    return { ok: true, dir: scriptLogger.dir ?? scriptLogDirCandidates()[0] }
  })

  // 导出单个脚本为 json 文件（默认落在「文档」目录，文件名取脚本名）。
  // ⚠️ 不要把默认路径放进 scripts/ 目录：那里每脚本一个文件，setScripts 保存时会
  //    清掉目录里不在 keep 集合中的 json，导出的备份文件会被误删。
  ipcMain.handle('scripts:export', async (_e, id: string) => {
    const script = store.getScripts().find((s) => s.id === String(id))
    if (!script) return { ok: false, message: '脚本不存在' }
    const safe = (script.name || 'script').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)
    const win = getWin()
    const saveOpts: SaveDialogOptions = {
      title: '导出脚本',
      defaultPath: join(app.getPath('documents'), `${safe}.json`),
      filters: [{ name: '脚本', extensions: ['json'] }]
    }
    const res = win ? await dialog.showSaveDialog(win, saveOpts) : await dialog.showSaveDialog(saveOpts)
    if (res.canceled || !res.filePath) return { ok: false, message: '已取消' }
    try {
      writeFileSync(
        res.filePath,
        JSON.stringify({ type: 'qzrs-script', version: 1, name: script.name, code: script.code, updatedAt: script.updatedAt }, null, 2),
        'utf8'
      )
      return { ok: true, path: res.filePath }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 从 json 导入脚本：兼容单脚本对象和脚本数组；id 一律重新生成、同名自动改名。
  ipcMain.handle('scripts:import', async () => {
    const win = getWin()
    const openOpts: OpenDialogOptions = {
      title: '导入脚本',
      filters: [{ name: '脚本', extensions: ['json'] }],
      properties: ['openFile']
    }
    const res = win ? await dialog.showOpenDialog(win, openOpts) : await dialog.showOpenDialog(openOpts)
    if (res.canceled || res.filePaths.length === 0) return { ok: false, message: '已取消' }
    try {
      const raw: unknown = JSON.parse(readFileSync(res.filePaths[0], 'utf8'))
      const incoming = (Array.isArray(raw) ? raw : [raw]) as Array<{ name?: unknown; code?: unknown }>
      const list = store.getScripts()
      const names = new Set(list.map((s) => s.name))
      const added: ScriptInfo[] = []
      const now = Date.now()
      for (const item of incoming) {
        if (!item || typeof item !== 'object') continue
        const code = typeof item.code === 'string' ? item.code : ''
        if (code.trim().length === 0 || code.length > 100_000) continue
        const baseName = (typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '导入的脚本').slice(0, 40)
        let unique = baseName
        if (names.has(baseName)) {
          unique = `${baseName} (导入)`
          let n = 2
          while (names.has(unique)) {
            unique = `${baseName} (导入${n})`
            n += 1
          }
        }
        names.add(unique)
        added.push({
          id: `sc${now.toString(36)}${added.length.toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`,
          name: unique,
          code,
          updatedAt: now
        })
      }
      if (added.length === 0) return { ok: false, message: '文件中没有有效的脚本' }
      const next = store.setScripts([...list, ...added])
      return { ok: true, scripts: next, added: added.length }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // ---- Python 脚本（scripts/python/*.py，独立进程运行）----
  ipcMain.handle('pyscripts:list', () => {
    const dir = pyScriptsDir()
    return { dir, scripts: pyManager.list(dir) }
  })
  ipcMain.handle('pyscripts:run', (_e, file: string) => {
    const s = store.getSettings()
    // 注入桥 Token + 桥客户端目录（qzrs.py）：脚本无需手动配置即可 import qzrs 并连桥
    const info = bridge.info()
    const env: Record<string, string> = {}
    if (info.running && info.token) env.QZRS_TOKEN = info.token
    return pyManager.run(pyScriptsDir(), file, s.pythonPath, bridgeClientDir(), env)
  })
  ipcMain.handle('pyscripts:stop', (_e, runId: string) => ({ ok: pyManager.stop(String(runId ?? '')) }))
  ipcMain.handle('pyscripts:running', () => pyManager.running())
  ipcMain.handle('pyscripts:openDir', () => {
    const dir = pyScriptsDir()
    void shell.openPath(dir)
    return { ok: true, dir }
  })

  // waitImage 模板：渲染层从截图上框选裁出 PNG（base64），主进程落盘到 scripts/templates/
  ipcMain.handle('scripts:saveTemplate', (_e, name: string, base64Png: string) => {
    try {
      const trimmed = String(name ?? '').trim()
      if (!trimmed) return { ok: false, message: '模板名不能为空' }
      const buf = Buffer.from(String(base64Png), 'base64')
      if (buf.length === 0) return { ok: false, message: '模板内容为空' }
      const path = store.saveTemplate(trimmed, buf)
      return { ok: true, path, templates: store.getTemplates() }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle('scripts:listTemplates', () => store.getTemplates())
  ipcMain.handle('scripts:deleteTemplate', (_e, name: string) => {
    store.deleteTemplate(String(name))
    return { ok: true, templates: store.getTemplates() }
  })

  // ---- Python 外挂桥 ----
  ipcMain.handle('bridge:status', () => ({
    enabled: store.getSettings().bridgeEnabled === true,
    ...bridge.info(),
    clientDir: bridgeClientDir()
  }))
  ipcMain.handle('bridge:openDir', () => {
    const dir = writeBridgeClients(bridgeClientDir())
    void shell.openPath(dir)
    return { ok: true, dir }
  })

  // ---- OCR 模型 ----
  ipcMain.handle('ocr:status', async () => ({
    ...(await ocrModelsStatus()),
    manualUrl: OCR_MANUAL_URL,
    downloading: ocrDownloader.running
  }))
  ipcMain.handle('ocr:download', () => {
    if (ocrDownloader.running) return { ok: false, message: '已有下载在进行中' }
    // 异步开跑，进度通过 'ocr:progress' 事件推给渲染层
    void ocrDownloader.downloadAll()
    return { ok: true }
  })
  ipcMain.handle('ocr:openDir', () => {
    const dir = resolveOcrModelDir()
    void shell.openPath(dir)
    return { ok: true, dir }
  })
  ipcMain.handle('ocr:openManual', () => {
    if (!OCR_MANUAL_URL) return { ok: false, message: '未配置手动下载地址' }
    void shell.openExternal(OCR_MANUAL_URL)
    return { ok: true }
  })
  ipcMain.handle('ocr:test', async () => {
    // 找第一个活动会话做一次真实识别（供设置面板「测试识别」验证模型是否可用）
    const entry = [...sessions.entries()][0]
    if (!entry) return { ok: false, message: '请先连接设备并开始投屏' }
    const [sessionId] = entry
    try {
      const cap = await frameBitmap(sessionId)
      if (!cap) return { ok: false, message: '截屏失败（会话可能已断开）' }
      const t0 = Date.now()
      const r = await ocrEngine.recognize(cap.bmp, cap.width, cap.height)
      return {
        ok: true,
        text: r.text,
        lines: r.lines.length,
        elapsedMs: Date.now() - t0,
        width: cap.width,
        height: cap.height
      }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // ---- fullscreen ----
  ipcMain.handle('fullscreen:enter', async () => {
    const win = getWin()
    if (!win || win.isDestroyed()) return { ok: false, error: 'no window' }
    try {
      log(`enterFullscreen: kiosk=${win.isKiosk()}, frame=${win.isFullScreen()} frameless=${win.isFullScreen()}`)
      win.setFullScreen(false)
      win.setKiosk(true)
      log(`enterFullscreen: done, kiosk=${win.isKiosk()}`)
      return { ok: true }
    } catch (err) {
      log(`enterFullscreen error: ${err}`)
      return { ok: false, error: String(err) }
    }
  })
  ipcMain.handle('fullscreen:exit', async () => {
    const win = getWin()
    if (!win || win.isDestroyed()) return { ok: false, error: 'no window' }
    try {
      log(`exitFullscreen: kiosk=${win.isKiosk()}`)
      win.setKiosk(false)
      log(`exitFullscreen: done`)
      return { ok: true }
    } catch (err) {
      log(`exitFullscreen error: ${err}`)
      return { ok: false, error: String(err) }
    }
  })

  // ---- window controls ----
  ipcMain.handle('window:minimize', () => {
    const win = getWin()
    if (!win || win.isDestroyed()) return { ok: false }
    win.minimize()
    return { ok: true }
  })
  ipcMain.handle('window:maximize', () => {
    const win = getWin()
    if (!win || win.isDestroyed()) return { ok: false }
    win.maximize()
    return { ok: true }
  })
  ipcMain.handle('window:close', () => {
    const win = getWin()
    if (!win || win.isDestroyed()) return { ok: false }
    win.close()
    return { ok: true }
  })

  ipcMain.on('clipboard:write', (_e, text: string) => {
    clipboard.writeText(text)
  })
  ipcMain.handle('clipboard:read', () => clipboard.readText())

  ipcMain.handle('dialog:chooseDir', async (_e: IpcMainInvokeEvent) => {
    const win = getWin()
    const res = await dialog.showOpenDialog(win!, { properties: ['openDirectory'] })
    return res.canceled ? null : res.filePaths[0]
  })

  // ---- capture & file transfer ----
  ipcMain.handle('device:screenshot', async (_e, serial: string) => {
    try {
      const a = ensureAdb()
      const buf = await a.screencap(serial)
      return { ok: true, data: buf.toString('base64') }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('record:start', async (_e, serial: string, bitRate: number) => {
    try {
      const a = ensureAdb()
      if (records.has(serial)) return { ok: false, message: '该设备正在录制中' }
      const remote = `/sdcard/scrcpy_rec_${Date.now()}.mp4`
      const r = await a.shell(serial, `screenrecord --bit-rate ${bitRate || 8000000} ${remote} >/dev/null 2>&1 & echo started`)
      if (r.code !== 0) return { ok: false, message: r.stdout || r.stderr }
      records.set(serial, remote)
      return { ok: true }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('record:stop', async (_e, serial: string) => {
    const remote = records.get(serial)
    if (!remote) return { ok: false, message: '该设备未在录制' }
    records.delete(serial)
    try {
      const a = ensureAdb()
      // send SIGINT so screenrecord finalizes the mp4
      await a.shell(serial, 'pkill -2 screenrecord || pkill -INT screenrecord')
      await new Promise((res) => setTimeout(res, 1500))
      const local = join(app.getPath('temp'), basename(remote))
      const p = await a.pull(serial, remote, local)
      await a.shell(serial, `rm -f ${remote}`)
      if (p.code !== 0) return { ok: false, message: p.stderr || p.stdout || '拉取录屏失败' }
      const win = getWin()
      const save = await dialog.showSaveDialog(win!, {
        defaultPath: 'scrcpy_recording.mp4',
        filters: [{ name: 'MP4 视频', extensions: ['mp4'] }]
      })
      if (!save.canceled && save.filePath) {
        copyFileSync(local, save.filePath)
        return { ok: true, path: save.filePath }
      }
      return { ok: true, path: local }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('device:pull', async (_e, serial: string, remotePath: string) => {
    try {
      const a = ensureAdb()
      const win = getWin()
      const save = await dialog.showSaveDialog(win!, { defaultPath: basename(remotePath) })
      if (save.canceled || !save.filePath) return { ok: false, message: '已取消' }
      const p = await a.pull(serial, remotePath, save.filePath)
      return { ok: p.code === 0, message: p.code === 0 ? save.filePath : (p.stderr || p.stdout) }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // ---- 设备文件管理器 ----
  ipcMain.handle('device:listDir', async (_e, serial: string, remotePath: string) => {
    try {
      const a = ensureAdb()
      return await a.listDir(serial, remotePath)
    } catch (err) {
      const p = normalizeRemotePath(remotePath)
      return { ok: false, path: p, parent: null, entries: [], message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('device:delete', async (_e, serial: string, remotePath: string) => {
    try {
      const a = ensureAdb()
      const r = await a.removePath(serial, remotePath)
      if (r.code === 0) return { ok: true, message: remotePath }
      return { ok: false, message: (r.stderr || r.stdout).trim() || `删除失败（exit ${r.code}）` }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 新建目录：父目录不存在会一并创建；已存在单独说明（不然用户会以为自己点错了）
  ipcMain.handle('device:mkdir', async (_e, serial: string, remotePath: string) => {
    try {
      const a = ensureAdb()
      const p = normalizeRemotePath(remotePath)
      const r = await a.makeDir(serial, p)
      if (r.code === 0) return { ok: true, message: p }
      if (r.code === 3) return { ok: false, message: `已有同名文件或文件夹：${p}` }
      if (r.code === 5) return { ok: false, message: `创建失败：这个位置不可写（${p}）` }
      return { ok: false, message: (r.stderr || r.stdout).trim() || `创建失败（exit ${r.code}）` }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 重命名：只改名字（同目录），跨目录请用 device:transfer 的 move
  ipcMain.handle('device:rename', async (_e, serial: string, remotePath: string, newName: string) => {
    try {
      const a = ensureAdb()
      const r = await a.renamePath(serial, remotePath, newName)
      if (r.code === 0) return { ok: true, message: normalizeRemotePath(remotePath) }
      if (r.code === 3) return { ok: false, message: `这个名字已经存在：${(newName || '').trim()}` }
      if (r.code === 4) return { ok: false, message: '原文件已不存在（可能被别的程序改过）' }
      if (r.code === -1) return { ok: false, message: (r.stderr || '').trim() || '名字不合法' }
      return { ok: false, message: (r.stderr || r.stdout).trim() || `重命名失败（exit ${r.code}）` }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 含子目录搜索（上限 300 条，truncated 标记是否被截断）
  ipcMain.handle('device:search', async (_e, serial: string, remotePath: string, query: string) => {
    try {
      const a = ensureAdb()
      return await a.searchPaths(serial, remotePath, query)
    } catch (err) {
      const p = normalizeRemotePath(remotePath)
      return {
        ok: false,
        path: p,
        query: query || '',
        entries: [],
        truncated: false,
        message: err instanceof Error ? err.message : String(err)
      }
    }
  })

  // 安装手机上的 APK（pm install -r；版本降级时自动带 -d 重试）
  ipcMain.handle('device:installApk', async (_e, serial: string, remotePath: string) => {
    try {
      const a = ensureAdb()
      return await a.installApk(serial, remotePath)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 移动 / 复制（批量）：返回逐条结果，UI 负责二次确认覆盖
  ipcMain.handle(
    'device:transfer',
    async (_e, serial: string, mode: 'move' | 'copy', sources: string[], destDir: string, overwrite: boolean) => {
      try {
        if (!Array.isArray(sources) || sources.length === 0) {
          return { ok: false, message: '没有选中任何文件', okNames: [], conflicts: [], failed: [] }
        }
        const a = ensureAdb()
        return await a.transferPaths(serial, mode, sources, destDir, overwrite === true)
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
          okNames: [],
          conflicts: [],
          failed: []
        }
      }
    }
  )

  // 下载到用户选择的本地文件夹（文件/目录都适用；目录会被整个拉取）
  ipcMain.handle('device:pullTo', async (_e, serial: string, remotePath: string) => {
    try {
      const win = getWin()
      const pick = await dialog.showOpenDialog(win!, {
        title: '选择保存到的文件夹',
        properties: ['openDirectory', 'createDirectory']
      })
      if (pick.canceled || !pick.filePaths[0]) return { ok: false, message: '已取消' }
      const target = pick.filePaths[0]
      const a = ensureAdb()
      const r = await a.pull(serial, remotePath, target)
      return r.code === 0
        ? { ok: true, message: target }
        : { ok: false, message: (r.stderr || r.stdout).trim() || '下载失败' }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // 多选文件（上传用）
  ipcMain.handle('dialog:openFiles', async (_e: IpcMainInvokeEvent) => {
    const win = getWin()
    const res = await dialog.showOpenDialog(win!, { properties: ['openFile', 'multiSelections'] })
    return res.canceled ? [] : res.filePaths
  })

  ipcMain.handle('file:save', async (_e, defaultName: string, base64: string) => {
    try {
      const win = getWin()
      const save = await dialog.showSaveDialog(win!, { defaultPath: defaultName })
      if (save.canceled || !save.filePath) return { ok: false, message: '已取消' }
      writeFileSync(save.filePath, Buffer.from(base64, 'base64'))
      return { ok: true, path: save.filePath }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // ---- debug log to file ----
  // 渲染层每 ~1s 批量推一批调试行（MirrorView 的 pushDebug 缓冲）；目录在首次写入时按需创建。
  ipcMain.on('debug:log', (_e, lines: unknown) => {
    if (!Array.isArray(lines)) return
    for (const l of lines) {
      if (typeof l === 'string' && l.length > 0) debugLogger.write(l)
    }
  })
  // 设置面板展示日志目录用：优先返回已确定/首选候选
  ipcMain.handle('debug:logdir', () => debugLogger.dir ?? debugLogDirCandidates()[0])

  // ---- debug log to file (end) ----

  startDeviceWatcher()
  startAutoReconnect()
  applyBridge()
  applyScriptHotkey()
  log('应用已启动')

  return {
    update: updateService,
    async dispose() {
      debugLogger.flushSync()
      scriptLogger.flushSync()
      try {
        globalShortcut.unregisterAll()
      } catch {
        /* ignore */
      }
      scriptEngine.stopAll() // 停掉所有运行中的脚本（等价于抬起手指，防止退出后虚拟手指悬挂）
      pyManager.stopAll() // Python 脚本子进程一并杀掉（taskkill /T 连树杀）
      await bridge.stop() // Python 桥一并关闭（手势中途退出最多丢一次 UP，scrcpy 会话本身随进程结束）
      killWatcher()
      stopPolling()
      if (reconnectTimer) {
        clearInterval(reconnectTimer)
        reconnectTimer = null
      }
      if (reconnectLoopTimer) {
        clearInterval(reconnectLoopTimer)
        reconnectLoopTimer = null
      }
      if (watcherRestartTimer) {
        clearTimeout(watcherRestartTimer)
        watcherRestartTimer = null
      }
      if (watcherRefreshTimer) {
        clearTimeout(watcherRefreshTimer)
        watcherRefreshTimer = null
      }
      stopStatsPolling()
      for (const h of sessions.values()) {
        await h.session.stop()
      }
      sessions.clear()
      // 关闭所有外部 scrcpy 子进程，避免退出后 scrcpy.exe 残留
      for (const proc of externalScrcpys.values()) {
        try {
          proc.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
      externalScrcpys.clear()
      // 关闭流式 logcat 子进程
      for (const proc of logcatProcs.values()) {
        try {
          proc.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
      logcatProcs.clear()
      // 停止仍在录屏的设备，避免退出后 screenrecord 进程残留占满存储
      if (adb) {
        for (const [serial, remote] of records) {
          await adb.shell(serial, 'pkill -2 screenrecord || pkill -INT screenrecord').catch(() => undefined)
          await adb.shell(serial, `rm -f ${remote}`).catch(() => undefined)
        }
      }
      records.clear()
      // 关掉定时器，避免退出过程里又触发一次脚本
      scheduler.stop()
    }
  }
}
