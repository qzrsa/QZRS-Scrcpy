import { spawn, type ChildProcess } from 'node:child_process'
import net from 'node:net'
import os from 'node:os'
import type { DeviceInfo, DeviceState, AdbShellResult, ListDirResult, RemoteEntry, FileTransferResult, MdnsServiceEntry } from '@shared/types'

/** shell 单引号转义：把 ' 变成 '\'' ，使任意路径都能安全嵌进单引号里。 */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`
}

/** 规范化设备端路径：补前导 /、折叠重复 /、去掉尾部 /（根目录除外）。 */
export function normalizeRemotePath(input: string): string {
  let p = (input || '').trim().replace(/\\/g, '/')
  if (!p) return '/sdcard'
  if (!p.startsWith('/')) p = '/' + p
  p = p.replace(/\/{2,}/g, '/')
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p || '/'
}

/** 设备端上级目录；根目录返回 null。 */
export function remoteParent(p: string): string | null {
  if (!p || p === '/') return null
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

/**
 * 禁止删除的路径白名单。
 * 这些路径一旦 rm -rf 会直接毁掉设备的存储根或系统分区，且在 UI 上很难修复。
 */
const PROTECTED_PATHS = new Set([
  '/',
  '/sdcard',
  '/sdcard/Android',
  '/storage',
  '/storage/emulated',
  '/storage/emulated/0',
  '/system',
  '/data',
  '/vendor',
  '/product',
  '/apex'
])
import { intToIpv4, subnetPrefixToRange, type IpRange } from '@shared/subnet'

/** 本机所有 IPv4 网卡的网段列表（如 ["192.168.11"]），不管物理还是虚拟。 */
export function localSubnets(): string[] {
  const out = new Set<string>()
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      // 只取 IPv4 非回环地址；按 /24 处理（家庭/办公网络绝大多数情况）
      if (ni.family === 'IPv4' && !ni.internal) {
        out.add(ni.address.split('.').slice(0, 3).join('.'))
      }
    }
  }
  return [...out]
}

/** 虚拟网卡 MAC OUI 前缀（含 VPN 伪接口的全零 MAC） */
const VIRTUAL_MAC_PREFIXES = [
  '00:00:00', // VPN / 隧道伪接口（如 vgate0）——正常物理网卡不会是全零
  '00:50:56', // VMware
  '00:0c:29', // VMware
  '00:05:69', // VMware
  '08:00:27', // VirtualBox
  '00:15:5d', // Hyper-V
  '00:1c:42', // Parallels
  '02:00:4c' // Microsoft Loopback / WSL
]

/** 虚拟网卡接口名特征 */
const VIRTUAL_NAME_RE =
  /vmware|virtualbox|hyper-v|vethernet|tap-|tunnel|loopback|pseudo|tailscale|zerotier|radmin|npcap|wsl/i

/**
 * 物理网卡所在网段（排除 VPN / 虚拟机 / 隧道等虚拟网卡），如 ["192.168.11"]。
 *
 * 不能用「默认路由选出的主网段」代替：本机实测装了 VPN 时，系统默认路由指向
 * VPN 网卡（172.30.234），而真实局域网是 192.168.11，会扫错地方、一台都发现不了。
 * 按 MAC OUI + 接口名过滤虚拟网卡才是可靠做法。
 */
export function physicalSubnets(): string[] {
  const out = new Set<string>()
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    const nameIsVirtual = VIRTUAL_NAME_RE.test(name)
    for (const ni of list ?? []) {
      if (ni.family !== 'IPv4' || ni.internal) continue
      const mac = (ni.mac ?? '').toLowerCase()
      const macIsVirtual =
        mac === '' || VIRTUAL_MAC_PREFIXES.some((p) => mac.startsWith(p))
      if (nameIsVirtual || macIsVirtual) continue
      out.add(ni.address.split('.').slice(0, 3).join('.'))
    }
  }
  return [...out]
}

/**
 * 回环网段。本机网卡枚举拿不到它（127.0.0.1 的 ni.internal === true 会被过滤掉），
 * 必须显式加。用途：发现经内网穿透（nps/frp）、端口转发或本机模拟器暴露在
 * 127.0.0.1:5555 的 adb 设备。
 *
 * 成本极低：内核立即回 RST（ECONNREFUSED），整段 254 个地址约 50ms，且与 timeoutMs 无关。
 */
const LOOPBACK_SUBNET = '127.0'

/** 往网段列表补上回环网段（已含则不重复）。 */
function withLoopback(subnets: string[]): string[] {
  return subnets.includes(LOOPBACK_SUBNET) ? subnets : [...subnets, LOOPBACK_SUBNET]
}

/**
 * 「快速扫描」的网段集合 = 物理网卡网段 + 回环网段。
 *
 * 物理网段判定失败时（极端环境，全是虚拟网卡）回退到全部网卡网段，避免因过滤过严导致扫不到。
 */
export function fastScanSubnets(): string[] {
  const phys = physicalSubnets()
  return withLoopback(phys.length > 0 ? phys : localSubnets())
}

/**
 * 「深度扫描」的网段集合 = 本机全部网卡网段（含 VMware / VPN 等虚拟网卡）+ 回环网段。
 *
 * 注意这里**不含**用户在设置里手填的额外网段——那些可能是 /22、/32 等任意区间，
 * 表达不成"一个 /24 前缀"。合并发生在调用方（ipc.ts 的 devices:scan），
 * 做法是把它和本函数的结果一起转成 IpRange 后交给 scanLanAdb。
 */
export function deepScanSubnets(): string[] {
  return withLoopback(localSubnets())
}

/** 探测单个 IP:port 是否可连通。 */
function probeTcp(ip: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket()
    let done = false
    const finish = (v: boolean): void => {
      if (done) return
      done = true
      sock.destroy()
      resolve(v)
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false))
    sock.once('error', () => finish(false))
    sock.connect(port, ip)
  })
}

export interface ScanOptions {
  /** 单地址连接超时（毫秒） */
  timeoutMs?: number
  /** 并发探测数 */
  concurrency?: number
  /** 限定扫描的网段（如 ["192.168.11"]）；不传则按 allSubnets 决定 */
  subnets?: string[]
  /** true = 额外连虚拟网卡（VMware/VPN/隧道）网段一起扫，慢很多，用于兜底 */
  allSubnets?: boolean
  /**
   * 精确地址区间（优先级最高，给了就不再走 subnets / allSubnets）。
   * 用于自动检测网段 + 用户手填 CIDR 合并后的统一表达——手填的可能是 /22 或单个 IP，
   * 不是"一个 /24 前缀"能表示的。
   */
  ranges?: IpRange[]
}

/**
 * 单次扫描的地址数硬上限（防御性，正常路径不会撞到）。
 *
 * 调用方（ipc.ts）已按 MAX_EXTRA_ADDRESSES 限制用户输入，自动检测网段也只会是几个 /24，
 * 这里再兜一层是为了防止将来有人直接调 scanLanAdb 传个 /8 进来把界面卡死。
 */
const MAX_SCAN_ADDRESSES = 65536

/**
 * 扫描局域网内开放 adb 端口的设备，按 IP 数值升序返回。
 * 不用 adb mdns：`adb tcpip 5555` 模式的设备不发 mDNS 广播，只能端口扫描。
 * 快扫只扫物理网卡 + 回环；allSubnets=true 兜底扫全部网卡；ranges 可指定区间。
 */
export async function scanLanAdb(port = 5555, opts: ScanOptions = {}): Promise<string[]> {
  const { timeoutMs = 400, concurrency = 128, allSubnets = false } = opts
  let ranges = opts.ranges
  if (!ranges || ranges.length === 0) {
    let subnets = opts.subnets
    if (!subnets || subnets.length === 0) {
      subnets = allSubnets ? deepScanSubnets() : fastScanSubnets()
    }
    if (subnets.length === 0) return []
    ranges = subnets.map(subnetPrefixToRange).filter((r): r is IpRange => r !== null)
  }
  if (ranges.length === 0) return []

  const ips: string[] = []
  for (const r of ranges) {
    for (let n = r.start; n <= r.end && ips.length < MAX_SCAN_ADDRESSES; n++) {
      ips.push(intToIpv4(n))
    }
  }
  if (ips.length === 0) return []

  const found: string[] = []
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < ips.length) {
      const ip = ips[cursor++]
      // eslint-disable-next-line no-await-in-loop
      if (await probeTcp(ip, port, timeoutMs)) found.push(ip)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, ips.length) }, worker))

  const num = (ip: string): number[] => ip.split('.').map(Number)
  return found.sort((a, b) => {
    const na = num(a)
    const nb = num(b)
    return na[0] - nb[0] || na[1] - nb[1] || na[2] - nb[2] || na[3] - nb[3]
  })
}

/** Thin wrapper around the adb executable. */
export class AdbClient {
  constructor(public readonly path: string) {}

  exec(args: string[], timeoutMs = 30000): Promise<AdbShellResult> {
    return new Promise((resolve) => {
      const child = spawn(this.path, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
      }, timeoutMs)
      child.stdout.on('data', (d) => (stdout += d.toString()))
      child.stderr.on('data', (d) => (stderr += d.toString()))
      child.on('error', (err) => {
        clearTimeout(timer)
        resolve({ code: -1, stdout, stderr: err.message })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ code: code ?? -1, stdout, stderr })
      })
    })
  }

  /** Start the adb server. */
  async startServer(): Promise<boolean> {
    const r = await this.exec(['start-server'])
    return r.code === 0
  }

  /**
   * `adb track-devices` 长连接：设备列表任何变化即时推送，取代 3 秒轮询。
   * 消息格式 = 4 字节十六进制长度前缀 + 设备列表文本；连上先推一次当前列表。
   * 返回子进程，调用方负责 kill。
   */
  trackDevices(onChange: (devicesText: string) => void, onError: (err: Error) => void): ChildProcess {
    const child = spawn(this.path, ['track-devices'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let buf = Buffer.alloc(0)
    const feed = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        if (buf.length < 4) return
        const len = Number.parseInt(buf.subarray(0, 4).toString('ascii'), 16)
        // 长度前缀非法（不应发生）：丢弃缓冲防止错误状态死循环
        if (!Number.isFinite(len) || len < 0 || len > 1 << 20) {
          buf = Buffer.alloc(0)
          return
        }
        if (buf.length < 4 + len) return
        const payload = buf.subarray(4, 4 + len).toString('utf8')
        buf = buf.subarray(4 + len)
        onChange(payload)
      }
    }
    child.stdout.on('data', feed)
    // adb 偶尔往 stderr 打提示信息，只收集不处理（排障用）
    child.on('error', onError)
    return child
  }

  /** List devices. Returns an empty array on failure. */
  async devices(): Promise<DeviceInfo[]> {
    const r = await this.exec(['devices', '-l'])
    if (r.code !== 0) return []
    const lines = r.stdout.split(/\r?\n/).slice(1)
    const out: DeviceInfo[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const parts = trimmed.split(/\s+/)
      if (parts.length < 2) continue
      const serial = parts[0]
      const state = parseState(parts[1])
      let model: string | null = null
      let device: string | null = null
      let product: string | null = null
      for (let i = 2; i < parts.length; i++) {
        const kv = parts[i]
        const eq = kv.indexOf(':')
        if (eq < 0) continue
        const k = kv.slice(0, eq)
        const v = kv.slice(eq + 1)
        if (k === 'model') model = v.replace(/_/g, ' ')
        else if (k === 'device') device = v
        else if (k === 'product') product = v
        // 注意：transport_id 是 adb 内部数字 ID，不是 usb/tcpip 类型，忽略它
      }
      // adb -l 不直接暴露 usb/tcpip，从 serial 格式推断：
      // 含 IP:port → tcpip（无线 adb）；emulator- 前缀 → local（模拟器）；其余 → usb
      const isTcp = /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/.test(serial)
      const isEmulator = /^emulator-/.test(serial)
      const transport = isTcp ? 'tcpip' : isEmulator ? 'local' : 'usb'
      out.push({
        serial,
        state,
        model,
        device,
        product,
        transport
      })
    }
    return out
  }

  /**
   * Android 11+ 无线调试配对：`adb pair HOST:PORT CODE`。
   *
   * ★ 配对端口 ≠ 连接端口：手机「使用配对码配对设备」弹窗里给的是**配对端口**（随机），
   * 配对成功后要用「无线调试」页上的 **IP:端口**（另一个随机端口）去 adb connect。
   * 配对是一次性的（同一台 PC 的密钥只需配一次），之后直接 connect 即可。
   * 超时放宽到 60s：配对码输错时 adb 会先重试再报 `Failed to pair`，等太久没意义但太短会误杀。
   */
  async pair(hostPort: string, code: string, timeoutMs = 60000): Promise<AdbShellResult> {
    return this.exec(['pair', hostPort, code], timeoutMs)
  }

  /**
   * 列出 mDNS 发现到的 adb 服务（Android 11+ 无线调试实例）。
   * 命令立即返回（不是监听模式）；超时给 8s：mdns 守护进程首次启动要一点时间。
   */
  async mdnsServices(timeoutMs = 8000): Promise<AdbShellResult> {
    return this.exec(['mdns', 'services'], timeoutMs)
  }
  async connect(hostPort: string, timeoutMs = 30000): Promise<AdbShellResult> {
    return this.exec(['connect', hostPort], timeoutMs)
  }

  async disconnect(hostPort: string): Promise<AdbShellResult> {
    return this.exec(['disconnect', hostPort])
  }

  /** Restart adbd in TCP/IP mode on the given port. */
  async tcpip(serial: string, port: number): Promise<AdbShellResult> {
    return this.exec(['-s', serial, 'tcpip', String(port)])
  }

  async push(serial: string, local: string, remote: string): Promise<AdbShellResult> {
    return this.exec(['-s', serial, 'push', local, remote], 120000)
  }

  async pull(serial: string, remote: string, local: string): Promise<AdbShellResult> {
    return this.exec(['-s', serial, 'pull', remote, local], 120000)
  }

  /**
   * 列出设备端目录内容。
   *
   * 用 `stat -c` 而不是解析 `ls -l`：stat 的输出是机器可读的定长字段，
   * 文件名放在最后一列（用 `|` 分隔并按残余段拼回），因此空格、括号、中文都不会解析错。
   * 仅 `|` 和换行出现在文件名里才会出问题（实测极罕见）。
   *
   * 退出码约定：9 = 路径不存在/不可进入；8 = 无读/执行权限。
   */
  async listDir(serial: string, remotePath: string): Promise<ListDirResult> {
    const dir = normalizeRemotePath(remotePath)
    const script =
      `cd ${shQuote(dir)} 2>&1 || exit 9; ` +
      `test -r . && test -x . || { echo 'Permission denied'; exit 8; }; ` +
      // `*` 不匹配时 sh 会把字面量传下去并报错，用 2>/dev/null 吞掉；空目录不应算失败
      `stat -c '%A|%s|%Y|%F|%n' * .[!.]* 2>/dev/null; exit 0`
    const r = await this.shell(serial, script, 30000)
    const parent = remoteParent(dir)
    if (r.code === 9 || r.code === 8) {
      const msg = (r.stdout || r.stderr).trim()
      return { ok: false, path: dir, parent, entries: [], message: msg || '无法读取该目录' }
    }

    const entries: RemoteEntry[] = []
    for (const line of r.stdout.split(/\r?\n/)) {
      if (!line) continue
      const parts = line.split('|')
      if (parts.length < 5) continue
      const [mode, sizeStr, mtimeStr, typeStr] = parts
      const name = parts.slice(4).join('|')
      if (!name || name === '.' || name === '..') continue

      const isDir = mode.startsWith('d') || typeStr === 'directory'
      const isLink = mode.startsWith('l') || typeStr === 'symbolic link'
      const size = Number(sizeStr)
      const mtime = Number(mtimeStr)
      entries.push({
        name,
        path: dir === '/' ? `/${name}` : `${dir}/${name}`,
        kind: isDir ? 'dir' : isLink ? 'link' : typeStr === 'regular file' ? 'file' : 'other',
        size: isDir || !Number.isFinite(size) ? null : size,
        mtime: Number.isFinite(mtime) && mtime > 0 ? mtime * 1000 : null,
        mode
      })
    }

    // 目录在前，同类按名称自然序（1、2、10 而不是 1、10、2）
    entries.sort(
      (a, b) =>
        (a.kind === 'dir' ? 0 : 1) - (b.kind === 'dir' ? 0 : 1) ||
        a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' })
    )
    return { ok: true, path: dir, parent, entries }
  }

  /** 删除设备端文件/目录（递归）。受保护路径会被直接拒绝。 */
  async removePath(serial: string, remotePath: string): Promise<AdbShellResult> {
    const p = normalizeRemotePath(remotePath)
    if (PROTECTED_PATHS.has(p) || p.split('/').filter(Boolean).length < 2) {
      return { code: -1, stdout: '', stderr: `已拒绝删除受保护路径：${p}` }
    }
    const script =
      `if [ ! -e ${shQuote(p)} ] && [ ! -L ${shQuote(p)} ]; then echo '路径不存在'; exit 4; fi; ` +
      `rm -rf ${shQuote(p)}`
    return this.shell(serial, script, 60000)
  }

  /**
   * 移动 / 复制一组文件到目标目录：逐个处理，各自拿退出码，坏一个不影响其余。
   * ⚠️ 覆盖语义是"先删目标再放入"，不是 cp -r 的合并语义。
   */
  async transferPaths(
    serial: string,
    mode: 'move' | 'copy',
    sources: string[],
    destDir: string,
    overwrite = false
  ): Promise<FileTransferResult> {
    const dest = normalizeRemotePath(destDir)
    const empty = { okNames: [] as string[], conflicts: [] as string[], failed: [] as { name: string; message: string }[] }

    const qd = shQuote(dest)
    const chk = await this.shell(
      serial,
      `if [ ! -d ${qd} ]; then echo NOTDIR; elif [ ! -w ${qd} ]; then echo NOWRITE; else echo OK; fi`,
      15000
    )
    const tag = (chk.stdout || '').trim()
    if (tag === 'NOTDIR') return { ok: false, message: `目标不是目录：${dest}`, ...empty }
    if (tag === 'NOWRITE') return { ok: false, message: `目标目录不可写：${dest}（可能需要 root 或改到 /sdcard 下）`, ...empty }

    for (const raw of sources) {
      const p = normalizeRemotePath(raw)
      const name = p.split('/').filter(Boolean).pop() || p
      const depth = p.split('/').filter(Boolean).length

      // 源路径保护：与删除同一套规则（不许搬存储根 / 系统分区）
      if (PROTECTED_PATHS.has(p) || depth < 2) {
        empty.failed.push({ name, message: '受保护路径，已拒绝' })
        continue
      }
      // 源和目标在同一目录：mv 会报 "same file"，cp 更糟（会往自己里面拷，无限递归）
      if (remoteParent(p) === dest) {
        empty.failed.push({ name, message: '源和目标在同一个目录' })
        continue
      }
      // 目标在源目录内部：同理，会把自己搬进自己里面
      if (dest === p || dest.startsWith(p + '/')) {
        empty.failed.push({ name, message: '目标在源目录内部' })
        continue
      }

      const q = shQuote(p)
      const target = dest === '/' ? `/${name}` : `${dest}/${name}`
      const qt = shQuote(target)
      // 退出码约定：3 = 已存在同名（交给 UI 二次确认）、4 = 源不存在、7 = 删不掉旧目标
      const script =
        `if [ ! -e ${q} ] && [ ! -L ${q} ]; then echo MISSING; exit 4; fi; ` +
        (overwrite
          ? `if [ -e ${qt} ] || [ -L ${qt} ]; then rm -rf ${qt} || exit 7; fi; `
          : `if [ -e ${qt} ] || [ -L ${qt} ]; then echo EXISTS; exit 3; fi; `) +
        (mode === 'move' ? `mv -f ${q} ${qd}` : `cp -r -f ${q} ${qd}`)

      // eslint-disable-next-line no-await-in-loop
      const r = await this.shell(serial, script, 120000)
      if (r.code === 0) empty.okNames.push(name)
      else if (r.code === 3) empty.conflicts.push(name)
      else if (r.code === 4) empty.failed.push({ name, message: '源不存在（可能已被删除或改名）' })
      else if (r.code === 7) empty.failed.push({ name, message: '目标里的同名项删不掉（权限不足）' })
      else {
        const msg = (r.stderr || r.stdout || '').trim() || `退出码 ${r.code}`
        empty.failed.push({ name, message: msg.replace(/^.*:\s*/, '') })
      }
    }

    return { ok: true, ...empty }
  }

  /** Capture a binary stream from `exec-out` (e.g. screencap). Returns raw Buffer. */
  execOut(serial: string, command: string, timeoutMs = 30000): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.path, ['-s', serial, 'exec-out', command], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      const chunks: Buffer[] = []
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('exec-out 超时'))
      }, timeoutMs)
      child.stdout.on('data', (d: Buffer) => chunks.push(d))
      child.stderr.on('data', (d) => (stderr += d.toString()))
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0) resolve(Buffer.concat(chunks))
        else reject(new Error(stderr.trim() || `exec-out 失败 exit ${code}`))
      })
    })
  }

  /** Capture a PNG screenshot from the device. */
  async screencap(serial: string): Promise<Buffer> {
    const buf = await this.execOut(serial, 'screencap -p', 30000)
    // 某些多屏设备的 screencap 会往 stdout 混入警告文本（如 "[Warning] Multiple
    // displays were found..."），污染 PNG 流 → 找到 PNG 签名截掉前缀。
    // 不清洗的话 nativeImage/浏览器解码失败或错解（模板截取/找图全挂）。
    const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    if (buf.length >= 8 && buf.compare(PNG_SIG, 0, 8, 0, 8) !== 0) {
      const i = buf.indexOf(PNG_SIG)
      if (i === -1) throw new Error('screencap 返回的不是 PNG 数据（可能被设备输出污染）')
      return buf.subarray(i)
    }
    return buf
  }

  async forward(serial: string, localPort: number, socketName: string): Promise<AdbShellResult> {
    return this.exec(['-s', serial, 'forward', `tcp:${localPort}`, `localabstract:${socketName}`])
  }

  async removeForward(serial: string, localPort: number): Promise<AdbShellResult> {
    return this.exec(['-s', serial, 'forward', '--remove', `tcp:${localPort}`])
  }

  /** Run an adb shell command. */
  async shell(serial: string, command: string, timeoutMs = 30000): Promise<AdbShellResult> {
    return this.exec(['-s', serial, 'shell', command], timeoutMs)
  }

  /**
   * 流式执行 adb shell：每收到一行（stdout/stderr）就回调一次，不等待进程结束。
   * 用于 logcat 这类持续输出的命令；返回子进程，调用方负责在结束时 kill。
   */
  streamShell(
    serial: string,
    command: string,
    onLine: (line: string) => void,
    onExit?: (code: number | null) => void
  ): ChildProcess {
    const child = spawn(this.path, ['-s', serial, 'shell', command], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    // 跨 chunk 累积缓冲区：logcat 高流量时一个 chunk 里大概率只含半行，不能把残行当整行回调
    let pending = ''
    const feed = (chunk: Buffer): void => {
      pending += chunk.toString('utf8')
      let i: number
      while ((i = pending.indexOf('\n')) >= 0) {
        onLine(pending.slice(0, i).replace(/\r$/, ''))
        pending = pending.slice(i + 1)
      }
    }
    child.stdout.on('data', (d: Buffer) => feed(d))
    child.stderr.on('data', (d: Buffer) => feed(d))
    child.on('error', (err) => {
      onLine(`[adb error] ${err.message}`)
      onExit?.(null)
    })
    child.on('close', (code) => {
      // 进程退出时把最后残留的半行（如果有）也吐出去，避免丢尾行
      if (pending) onLine(pending.replace(/\r$/, ''))
      pending = ''
      onExit?.(code ?? null)
    })
    return child
  }

  /** Get device IP (for TCP/IP switching). */
  async getDeviceIp(serial: string): Promise<string | null> {
    const r = await this.shell(serial, 'ip route')
    if (r.code !== 0) return null
    const m = r.stdout.match(/src\s+([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/)
    if (m) return m[1]
    const m2 = r.stdout.match(/inet\s+([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/)
    return m2 ? m2[1] : null
  }
}

function parseState(s: string): DeviceState {  switch (s) {
    case 'device':
      return 'device'
    case 'offline':
      return 'offline'
    case 'unauthorized':
      return 'unauthorized'
    case 'no permissions':
    case 'no-permissions':
      return 'no-permissions'
    default:
      return 'unknown'
  }
}

/**
 * `adb pair` 是否成功。
 *
 * 成功时 stdout 形如 `Successfully paired to 192.168.1.5:37123 [guid=adb-XXXX]`；
 * 失败时退出码非 0（`Failed to pair: incorrect pairing code` 等），
 * 但也有退出码 0 却配对失败的老版本，所以两条件都要看。
 */
export function pairSucceeded(r: AdbShellResult): boolean {
  if (r.code !== 0) return false
  return /Successfully paired/i.test(`${r.stdout}\n${r.stderr}`)
}

/** adb 的 mDNS 服务名 */
export const MDNS_WIRELESS = '_adb-tls-connect._tcp'
export const MDNS_PAIRING = '_adb-tls-pairing._tcp'
export const MDNS_LEGACY = '_adb._tcp'

/**
 * 解析 `adb mdns services` 的输出。
 *
 * 实际形态（CRLF、tab 分隔三列、首行标题、末尾空行）：
 * ```
 * List of discovered mdns services
 * adb-R3CWA00ZWZE-5AOqMr\t_adb-tls-connect._tcp\t192.168.11.111:38127
 * adb-R3CWA00ZWZE\t_adb._tcp\t192.168.11.111:5555
 * ```
 * 纯函数：不稳定的行一律跳过（宁可少列，不可解析出错地址去 connect）。
 */
export function parseMdnsServices(text: string): MdnsServiceEntry[] {
  const seen = new Set<string>()
  const out: MdnsServiceEntry[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || /^List of discovered/i.test(line)) continue
    const parts = line.split('\t').map((s) => s.trim()).filter(Boolean)
    if (parts.length < 3) continue
    const [name, service, addr] = parts
    const m = /^([0-9]{1,3}(?:\.[0-9]{1,3}){3}):(\d{1,5})$/.exec(addr)
    if (!m) continue
    const key = `${m[1]}:${m[2]}:${service}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      name,
      service,
      host: m[1],
      port: Number(m[2]),
      kind: service === MDNS_WIRELESS ? 'wireless' : 'legacy'
    })
  }
  return out
}

/** 把解析结果按用途分组（无线调试优先，同 host:port 只留一条） */
export function groupMdnsServices(list: MdnsServiceEntry[]): {
  connects: MdnsServiceEntry[]
  pairings: MdnsServiceEntry[]
} {
  const byAddr = new Map<string, MdnsServiceEntry>()
  const pairings: MdnsServiceEntry[] = []
  for (const s of list) {
    if (s.service === MDNS_PAIRING) {
      if (!pairings.some((p) => p.host === s.host && p.port === s.port)) pairings.push(s)
      continue
    }
    if (s.service !== MDNS_WIRELESS && s.service !== MDNS_LEGACY) continue
    const key = `${s.host}:${s.port}`
    const hit = byAddr.get(key)
    // 同一地址既有无线调试又有传统 tcpip（罕见）时保留无线调试那条
    if (!hit || (hit.kind === 'legacy' && s.kind === 'wireless')) byAddr.set(key, s)
  }
  const connects = [...byAddr.values()].sort(
    (a, b) => (a.kind === b.kind ? a.host.localeCompare(b.host) : a.kind === 'wireless' ? -1 : 1)
  )
  return { connects, pairings }
}
