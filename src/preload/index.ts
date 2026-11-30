import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  DeviceInfo,
  SessionOptions,
  ControlCommand,
  AppSettings,
  KeymapConfig,
  ScriptInfo,
  ScriptRunEvent,
  ScriptSchedule,
  ScriptScheduleInfo,
  PyScriptFile,
  PyRunEvent,
  FrameEvent,
  StreamMeta,
  SessionStateEvent,
  SessionStats,
  AdbShellResult,
  OpResult,
  ListDirResult,
  FileTransferResult,
  RemoteSearchResult,
  LanScanResult,
  UpdateSnapshot,
  AudioMeta,
  AudioFrameEvent,
  SystemInfo,
  NetworkInfo,
  AppListResult,
  AppActionResult,
  AppAction,
  AppIconResult,
  MdnsDiscoveryResult
} from '@shared/types'

const api = {
  listDevices: (): Promise<DeviceInfo[]> => ipcRenderer.invoke('devices:list'),
  refreshDevices: (): Promise<DeviceInfo[]> => ipcRenderer.invoke('devices:refresh'),
  connectDevice: (hostPort: string): Promise<OpResult> => ipcRenderer.invoke('device:connect', hostPort),
  /** Android 11+ 无线调试配对：hostPort = IP:配对端口，code = 手机上的 6 位配对码 */
  pairDevice: (hostPort: string, code: string): Promise<OpResult> =>
    ipcRenderer.invoke('device:pair', hostPort, code),
  disconnectDevice: (hostPort: string): Promise<OpResult> => ipcRenderer.invoke('device:disconnect', hostPort),
  /** 从历史设备列表里删除（tcpip 设备会先 adb disconnect，避免轮询立刻写回） */
  forgetDevice: (serial: string): Promise<OpResult> => ipcRenderer.invoke('devices:forget', serial),
  /** 重命名设备（用户别名；空串 = 清除别名） */
  renameDevice: (serial: string, alias: string): Promise<OpResult> =>
    ipcRenderer.invoke('devices:rename', serial, alias),
  /** 设备列表拖动排序：把拖完后的完整 serial 顺序发回主进程持久化 */
  reorderDevices: (orderedSerials: string[]): Promise<OpResult> =>
    ipcRenderer.invoke('devices:reorder', orderedSerials),
  setTcpip: (serial: string, port: number): Promise<OpResult> => ipcRenderer.invoke('device:tcpip', serial, port),
  scanLanDevices: (port?: number, allSubnets?: boolean): Promise<LanScanResult> =>
    ipcRenderer.invoke('devices:scan', port, allSubnets),
  /**
   * mDNS 自动发现无线调试设备（Android 11+）。
   * 无线调试端口是随机的，端口扫描扫不到；这里直接拿到当前在广播的 `IP:端口`，
   * 手机停在配对弹窗时还能拿到配对端口。
   */
  mdnsDevices: (): Promise<MdnsDiscoveryResult> => ipcRenderer.invoke('devices:mdns'),

  startSession: (serial: string, opts: SessionOptions): Promise<{ sessionId: string }> =>
    ipcRenderer.invoke('session:start', serial, opts),
  stopSession: (sessionId: string): Promise<void> => ipcRenderer.invoke('session:stop', sessionId),
  sendControl: (sessionId: string, cmd: ControlCommand): void => {
    ipcRenderer.send('session:control', sessionId, cmd)
  },
  broadcastControl: (sessionIds: string[], cmd: ControlCommand): Promise<void> =>
    ipcRenderer.invoke('session:broadcast', sessionIds, cmd),

  runShell: (serial: string, command: string): Promise<AdbShellResult> =>
    ipcRenderer.invoke('device:shell', serial, command),
  pushFile: (serial: string, localPath: string, remotePath: string): Promise<OpResult> =>
    ipcRenderer.invoke('device:push', serial, localPath, remotePath),

  /** ---- 系统信息 / 网络信息 / 应用管理 / 系统日志 ---- */
  /** 拉取设备系统信息（型号/内存/电量/存储等，主进程解析成结构化对象） */
  getSystemInfo: (serial: string): Promise<SystemInfo> => ipcRenderer.invoke('device:sysinfo', serial),
  /** 拉取设备网络信息（IP/WiFi/网关/DNS/运营商等） */
  getNetworkInfo: (serial: string): Promise<NetworkInfo> => ipcRenderer.invoke('device:netinfo', serial),
  /** 列出设备已安装应用（includeSystem=true 含系统应用） */
  listApps: (serial: string, includeSystem: boolean): Promise<AppListResult> =>
    ipcRenderer.invoke('device:apps:list', serial, includeSystem),
  /** 应用操作：启动 / 停止 / 卸载 / 清数据 / 详情 */
  appAction: (serial: string, action: AppAction, pkg: string): Promise<AppActionResult> =>
    ipcRenderer.invoke('device:apps:action', serial, action, pkg),
  /** 取单个应用图标（懒加载，返回 base64 数据） */
  appIcon: (serial: string, pkg: string): Promise<AppIconResult> =>
    ipcRenderer.invoke('device:app:icon', serial, pkg),
  /** 开始拉取 logcat（流式，逐行经 onLogcatLine 推送） */
  startLogcat: (serial: string, filter: string): Promise<OpResult> =>
    ipcRenderer.invoke('device:logcat:start', serial, filter),
  /** 停止 logcat */
  stopLogcat: (serial: string): Promise<OpResult> => ipcRenderer.invoke('device:logcat:stop', serial),
  /** 清空 logcat 缓冲区 */
  clearLogcat: (serial: string): Promise<OpResult> => ipcRenderer.invoke('device:logcat:clear', serial),
  onLogcatLine: (cb: (e: { serial: string; line: string }) => void): (() => void) => {
    const l = (_e: unknown, d: { serial: string; line: string }): void => cb(d)
    ipcRenderer.on('logcat:line', l)
    return () => ipcRenderer.removeListener('logcat:line', l)
  },

  /**
   * 把「拖进窗口的 File 对象」解析成本地绝对路径（拖拽上传用）。
   *
   * ⚠️ Electron 32 起 `File.path` 已被移除，旧写法拿到 undefined，只能走 webUtils。
   * 这个函数必须定义在 preload：contextBridge 支持把 File 对象递过来，而渲染层
   * 在 contextIsolation 下拿不到 electron 模块。
   * 参数类型用 Parameters<…> 而不是裸的 File —— preload 的 tsconfig 没有加载 DOM lib。
   */
  getPathForFile: (file: unknown): string =>
    webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]),
  pullFile: (serial: string, remotePath: string): Promise<OpResult> =>
    ipcRenderer.invoke('device:pull', serial, remotePath),
  /** ---- 设备文件管理器 ---- */
  /** 列出设备端目录（返回结构化条目：名称/类型/大小/修改时间） */
  listDir: (serial: string, remotePath: string): Promise<ListDirResult> =>
    ipcRenderer.invoke('device:listDir', serial, remotePath),
  /** 删除设备端文件或目录（目录递归删除；受保护路径由主进程拒绝） */
  deleteRemote: (serial: string, remotePath: string): Promise<OpResult> =>
    ipcRenderer.invoke('device:delete', serial, remotePath),
  /** 新建文件夹（父目录不存在会一并创建） */
  mkdirRemote: (serial: string, remotePath: string): Promise<OpResult> =>
    ipcRenderer.invoke('device:mkdir', serial, remotePath),
  /** 同目录内重命名（只改名字，不跨目录） */
  renameRemote: (serial: string, remotePath: string, newName: string): Promise<OpResult> =>
    ipcRenderer.invoke('device:rename', serial, remotePath, newName),
  /** 在当前目录下含子目录按文件名搜索（不区分大小写，上限 300 条） */
  searchRemote: (serial: string, remotePath: string, query: string): Promise<RemoteSearchResult> =>
    ipcRenderer.invoke('device:search', serial, remotePath, query),
  /** 安装手机上的 APK（pm install -r，版本降级时自动 -d 重试） */
  installApk: (serial: string, remotePath: string): Promise<OpResult> =>
    ipcRenderer.invoke('device:installApk', serial, remotePath),
  /** 批量移动 / 复制到目标目录（overwrite=false 时同名会进 conflicts，由 UI 二次确认） */
  transferFiles: (
    serial: string,
    mode: 'move' | 'copy',
    sources: string[],
    destDir: string,
    overwrite = false
  ): Promise<FileTransferResult> => ipcRenderer.invoke('device:transfer', serial, mode, sources, destDir, overwrite),
  /** 下载到用户选择的本地文件夹（文件与目录都适用） */
  pullRemoteTo: (serial: string, remotePath: string): Promise<OpResult> =>
    ipcRenderer.invoke('device:pullTo', serial, remotePath),
  /** 多选本地文件（上传用） */
  openFilesDialog: (): Promise<string[]> => ipcRenderer.invoke('dialog:openFiles'),
  screenshot: (serial: string): Promise<{ ok: boolean; data?: string; message?: string }> =>
    ipcRenderer.invoke('device:screenshot', serial),
  startRecord: (serial: string, bitRate: number): Promise<OpResult> =>
    ipcRenderer.invoke('record:start', serial, bitRate),
  stopRecord: (serial: string): Promise<OpResult & { path?: string }> =>
    ipcRenderer.invoke('record:stop', serial),
  saveFile: (defaultName: string, base64: string): Promise<OpResult & { path?: string }> =>
    ipcRenderer.invoke('file:save', defaultName, base64),
  openFileDialog: (): Promise<string | null> => ipcRenderer.invoke('dialog:openFile'),
  openDirDialog: (): Promise<string | null> => ipcRenderer.invoke('dialog:chooseDir'),

  getSettings: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
  setSettings: (s: AppSettings): Promise<void> => ipcRenderer.invoke('settings:set', s),
  enterFullscreen: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('fullscreen:enter'),
  exitFullscreen: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('fullscreen:exit'),
  minimizeWindow: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('window:minimize'),
  maximizeWindow: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('window:maximize'),
  closeWindow: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('window:close'),
  resolvePaths: (): Promise<{ adbPath: string; serverPath: string; scrcpyPath: string }> =>
    ipcRenderer.invoke('settings:resolvePaths'),
  launchExternalScrcpy: (serial: string): Promise<OpResult> =>
    ipcRenderer.invoke('external-scrcpy:launch', serial),
  stopExternalScrcpy: (serial: string): Promise<void> =>
    ipcRenderer.invoke('external-scrcpy:stop', serial),
  getKeymaps: (): Promise<KeymapConfig[]> => ipcRenderer.invoke('keymaps:get'),
  setKeymaps: (k: KeymapConfig[]): Promise<void> => ipcRenderer.invoke('keymaps:set', k),
  exportKeymap: (
    id: string
  ): Promise<{ ok: boolean; path?: string; message?: string }> => ipcRenderer.invoke('keymaps:export', id),
  importKeymap: (): Promise<{
    ok: boolean
    keymaps?: KeymapConfig[]
    added?: number
    message?: string
  }> => ipcRenderer.invoke('keymaps:import'),
  openKeymapsDir: (): Promise<{ ok: boolean; dir?: string }> => ipcRenderer.invoke('keymaps:openDir'),
  /** ---- 用户脚本（JS 自动化）---- */
  listScripts: (): Promise<ScriptInfo[]> => ipcRenderer.invoke('scripts:list'),
  /** 保存脚本；id 为空 = 新建。返回 ok/id/最新列表 */
  saveScript: (id: string, name: string, code: string): Promise<{ ok: boolean; id?: string; scripts?: ScriptInfo[]; message?: string }> =>
    ipcRenderer.invoke('scripts:save', id, name, code),
  deleteScript: (id: string): Promise<{ ok: boolean; scripts?: ScriptInfo[]; message?: string }> =>
    ipcRenderer.invoke('scripts:delete', id),
  /**
   * 运行脚本：传目标会话 sessionId（投屏开着才有会话）。
   * `loopMs > 0` = 跑完一轮后等这么久再从头跑，直到停止（录制宏用）。
   * `loopMs < 0` = 连续循环（跑完立即重跑，不空等）。
   * `maxRounds > 0` = 循环模式下跑满这么多轮后自动结束（0 = 不限）。
   */
  runScript: (
    scriptId: string,
    sessionId: string,
    loopMs = 0,
    maxRounds = 0
  ): Promise<{ ok: boolean; runId?: string; message?: string }> =>
    ipcRenderer.invoke('scripts:run', scriptId, sessionId, loopMs, maxRounds),
  stopScript: (runId: string): Promise<OpResult> => ipcRenderer.invoke('scripts:stop', runId),
  /** 导出单个脚本为 json 文件（默认落在文档目录） */
  exportScript: (id: string): Promise<{ ok: boolean; path?: string; message?: string }> =>
    ipcRenderer.invoke('scripts:export', id),
  /** 从 json 导入脚本（兼容单脚本/数组；同名自动改名） */
  importScript: (): Promise<{ ok: boolean; scripts?: ScriptInfo[]; added?: number; message?: string }> =>
    ipcRenderer.invoke('scripts:import'),
  runningScripts: (): Promise<Array<{ runId: string; scriptId: string; name: string; sessionId: string }>> =>
    ipcRenderer.invoke('scripts:running'),
  /** 定时启动配置 + 主进程算好的下次运行时间 */
  getScriptSchedules: (): Promise<ScriptScheduleInfo[]> => ipcRenderer.invoke('scripts:schedules'),
  setScriptSchedules: (list: ScriptSchedule[]): Promise<OpResult & { count?: number }> =>
    ipcRenderer.invoke('scripts:setSchedules', list),
  openScriptsDir: (): Promise<{ ok: boolean; dir?: string }> => ipcRenderer.invoke('scripts:openDir'),
  /** 脚本运行日志目录（logs/scripts），勾选「存盘」后运行日志写到这里 */
  getScriptLogDir: (): Promise<string> => ipcRenderer.invoke('scripts:logDir'),
  openScriptLogDir: (): Promise<{ ok: boolean; dir?: string }> => ipcRenderer.invoke('scripts:openLogDir'),
  /** waitImage 模板：保存（渲染层从截图框选裁出 PNG base64）/ 列表 / 删除 */
  saveTemplate: (name: string, base64Png: string): Promise<{ ok: boolean; path?: string; templates?: { name: string; png: string }[]; message?: string }> =>
    ipcRenderer.invoke('scripts:saveTemplate', name, base64Png),
  listTemplates: (): Promise<{ name: string; png: string }[]> => ipcRenderer.invoke('scripts:listTemplates'),
  deleteTemplate: (name: string): Promise<{ ok: boolean; templates?: { name: string; png: string }[] }> => ipcRenderer.invoke('scripts:deleteTemplate', name),
  onScriptEvent: (cb: (e: ScriptRunEvent) => void): (() => void) => {
    const l = (_e: unknown, d: ScriptRunEvent): void => cb(d)
    ipcRenderer.on('script:event', l)
    return () => ipcRenderer.removeListener('script:event', l)
  },
  /** ---- Python 脚本（scripts/python/*.py，独立进程运行）---- */
  /** 扫描 scripts/python 目录下的 .py（每次调用都重新扫，放进去即出现） */
  listPyScripts: (): Promise<{ dir: string; scripts: PyScriptFile[] }> => ipcRenderer.invoke('pyscripts:list'),
  /** 运行 .py：主进程 spawn 设置里的 Python 解释器；环境自动注入 QZRS_TOKEN 与桥客户端 PYTHONPATH */
  runPyScript: (file: string): Promise<{ ok: boolean; runId?: string; message?: string }> =>
    ipcRenderer.invoke('pyscripts:run', file),
  stopPyScript: (runId: string): Promise<OpResult> => ipcRenderer.invoke('pyscripts:stop', runId),
  runningPyScripts: (): Promise<Array<{ runId: string; file: string; name: string }>> =>
    ipcRenderer.invoke('pyscripts:running'),
  openPyScriptsDir: (): Promise<{ ok: boolean; dir?: string }> => ipcRenderer.invoke('pyscripts:openDir'),
  onPyScriptEvent: (cb: (e: PyRunEvent) => void): (() => void) => {
    const l = (_e: unknown, d: PyRunEvent): void => cb(d)
    ipcRenderer.on('pyscript:event', l)
    return () => ipcRenderer.removeListener('pyscript:event', l)
  },
  /** 调试日志批量落盘（fire-and-forget；主进程在设置开启+调试打开时才会真正建目录写文件） */
  debugLog: (lines: string[]): void => ipcRenderer.send('debug:log', lines),
  /** 调试日志目录（设置面板展示用） */
  getDebugLogDir: (): Promise<string> => ipcRenderer.invoke('debug:logdir'),
  writeClipboard: (text: string): void => ipcRenderer.send('clipboard:write', text),
  readClipboard: (): Promise<string> => ipcRenderer.invoke('clipboard:read'),

  /** ---- Python 外挂桥 ---- */
  /** 桥状态：running/port/token 为运行时值（未启用时 token 为空串），enabled 为设置里的开关 */
  getBridgeStatus: (): Promise<{ enabled: boolean; running: boolean; port: number; token: string; clientDir: string }> =>
    ipcRenderer.invoke('bridge:status'),
  /** 打开桥客户端示例目录（qzrs.py / example.py） */
  openBridgeDir: (): Promise<OpResult & { dir?: string }> => ipcRenderer.invoke('bridge:openDir'),

  /** ---- OCR 模型（按需下载，脚本找文字用）---- */
  /** 模型状态：ready=true 全部就绪；manualUrl 为空表示未配置手动下载入口 */
  getOcrStatus: (): Promise<{
    version: string
    dir: string
    ready: boolean
    downloading: boolean
    manualUrl: string
    files: { file: string; present: boolean; ok: boolean; size: number }[]
  }> => ipcRenderer.invoke('ocr:status'),
  /** 开始下载（异步，进度走 onOcrProgress 事件） */
  downloadOcrModels: (): Promise<OpResult> => ipcRenderer.invoke('ocr:download'),
  openOcrModelsDir: (): Promise<OpResult & { dir?: string }> => ipcRenderer.invoke('ocr:openDir'),
  /** 打开手动下载页（国内网盘；未配置时不动作） */
  openOcrManual: (): Promise<OpResult> => ipcRenderer.invoke('ocr:openManual'),
  /** 测试识别：对第一个活动会话截屏识别（模型就绪 + 有会话时可用） */
  testOcr: (): Promise<OpResult & { text?: string; lines?: number; elapsedMs?: number; width?: number; height?: number }> =>
    ipcRenderer.invoke('ocr:test'),
  onOcrProgress: (cb: (p: { phase: 'downloading' | 'verifying' | 'done' | 'error'; percent: number; file?: string; filePercent?: number; message?: string }) => void): (() => void) => {
    const l = (_e: unknown, d: { phase: 'downloading' | 'verifying' | 'done' | 'error'; percent: number; file?: string; filePercent?: number; message?: string }): void => cb(d)
    ipcRenderer.on('ocr:progress', l)
    return () => ipcRenderer.removeListener('ocr:progress', l)
  },

  /** ---- 自更新（软件更新）---- */
  /** 当前更新状态快照（渲染层只读这份，不自己拼状态） */
  getUpdateState: (): Promise<UpdateSnapshot> => ipcRenderer.invoke('update:state'),
  /** 手动查一次更新（启动时的静默检查由主进程自己触发） */
  checkUpdate: (): Promise<{ ok: boolean; available?: boolean; reason?: string }> =>
    ipcRenderer.invoke('update:check'),
  /** 下载并摊进暂存区（不覆盖任何正在运行的文件） */
  downloadUpdate: (): Promise<{ ok: boolean; reason?: string }> => ipcRenderer.invoke('update:download'),
  /** 重启并更新：交接给退出后运行的助手，随后本进程退出 */
  applyUpdate: (): Promise<{ ok: boolean; reason?: string }> => ipcRenderer.invoke('update:apply'),
  /** 打开更新目录（含 apply.log，更新失败时看原因） */
  openUpdateDir: (): Promise<OpResult & { dir?: string }> => ipcRenderer.invoke('update:openDir'),
  onUpdateState: (cb: (s: UpdateSnapshot) => void): (() => void) => {
    const l = (_e: unknown, d: UpdateSnapshot): void => cb(d)
    ipcRenderer.on('update:state', l)
    return () => ipcRenderer.removeListener('update:state', l)
  },

  onDevicesChanged: (cb: (devices: DeviceInfo[]) => void): (() => void) => {
    const l = (_e: unknown, d: DeviceInfo[]): void => cb(d)
    ipcRenderer.on('devices:changed', l)
    return () => ipcRenderer.removeListener('devices:changed', l)
  },
  onSessionState: (cb: (e: SessionStateEvent) => void): (() => void) => {
    const l = (_e: unknown, d: SessionStateEvent): void => cb(d)
    ipcRenderer.on('session:state', l)
    return () => ipcRenderer.removeListener('session:state', l)
  },
  onFrame: (cb: (e: FrameEvent) => void): (() => void) => {
    const l = (_e: unknown, d: FrameEvent): void => cb(d)
    ipcRenderer.on('session:frame', l)
    return () => ipcRenderer.removeListener('session:frame', l)
  },
  onStreamMeta: (cb: (e: StreamMeta) => void): (() => void) => {
    const l = (_e: unknown, d: StreamMeta): void => cb(d)
    ipcRenderer.on('session:meta', l)
    return () => ipcRenderer.removeListener('session:meta', l)
  },
  onAudioMeta: (cb: (e: AudioMeta) => void): (() => void) => {
    const l = (_e: unknown, d: AudioMeta): void => cb(d)
    ipcRenderer.on('session:audio-meta', l)
    return () => ipcRenderer.removeListener('session:audio-meta', l)
  },
  onAudioFrame: (cb: (e: AudioFrameEvent) => void): (() => void) => {
    const l = (_e: unknown, d: AudioFrameEvent): void => cb(d)
    ipcRenderer.on('session:audio', l)
    return () => ipcRenderer.removeListener('session:audio', l)
  },
  onAudioDisabled: (cb: (e: { sessionId: string; reason: string }) => void): (() => void) => {
    const l = (_e: unknown, d: { sessionId: string; reason: string }): void => cb(d)
    ipcRenderer.on('session:audio-disabled', l)
    return () => ipcRenderer.removeListener('session:audio-disabled', l)
  },
  onSessionStats: (cb: (e: SessionStats) => void): (() => void) => {
    const l = (_e: unknown, d: SessionStats): void => cb(d)
    ipcRenderer.on('session:stats', l)
    return () => ipcRenderer.removeListener('session:stats', l)
  },
  onLog: (cb: (line: string) => void): (() => void) => {
    const l = (_e: unknown, d: string): void => cb(d)
    ipcRenderer.on('log', l)
    return () => ipcRenderer.removeListener('log', l)
  }
}

export type Api = typeof api

contextBridge.exposeInMainWorld('api', api)
