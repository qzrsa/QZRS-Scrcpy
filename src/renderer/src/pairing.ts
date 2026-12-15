import type { MdnsDiscoveryResult, MdnsServiceEntry } from '@shared/types'

/**
 * 无线调试配对的两个「配对」关系（Android 11+）。
 *
 * ★ 手机上有**两个不同的随机端口**，而且都不是 5555：
 *   - **配对端口**：mDNS 的 `_adb-tls-pairing._tcp`，只在手机打开
 *     「使用配对码配对设备」弹窗期间广播 → 给 `adb pair` 用；
 *   - **连接端口**：mDNS 的 `_adb-tls-connect._tcp`，无线调试开着就广播
 *     → 给 `adb connect` 用。
 * 旧版把连接端口写死 5555，于是「配对成功」之后照样连不上。这里把两个地址
 * 都从同一份 mDNS 结果里配好（同一 IP 优先 wireless）。
 */
export interface PairingHint {
  /** 正在等待配对的手机（手机弹窗开着才有） */
  pair: MdnsServiceEntry | null
  /** 同一台手机的连接目标（`_adb-tls-connect`，同 IP 优先 wireless） */
  link: MdnsServiceEntry | null
}

/** 从 `adb-R3CWA00ZWZE-5AOqMr` 里取出设备 serial（`R3CWA00ZWZE`） */
export function mdnsSerialOf(name: string): string {
  return name.replace(/^adb-/, '').replace(/-[A-Za-z0-9]{4,8}$/, '')
}

/**
 * 给一台「已知 host」的手机找连接目标（`_adb-tls-connect` 那条）。
 *
 * 匹配优先级：
 *   1. 同 IP + 无线调试（最可靠）
 *   2. 同 IP 任意 kind（传统 adb tcpip 兜底）
 *   3. ★ 同设备（mDNS 实例名里的 serial 相同）—— 手机同时有 LAN 与 EasyTier/VPN 两条路时，
 *      配对服务可能只在 VPN 那条上被看到，而连接服务广播的是 LAN 地址（或反过来）。
 *      端口是手机同一个 adbd 的监听端口，所以「配对的 host + 连接服务的 port」可用。
 */
export function findLinkFor(
  connects: MdnsServiceEntry[],
  host: string,
  name?: string
): MdnsServiceEntry | null {
  const sameHost =
    connects.find((c) => c.host === host && c.kind === 'wireless') ??
    connects.find((c) => c.host === host)
  if (sameHost) return sameHost
  const serial = name ? mdnsSerialOf(name) : ''
  if (!serial) return null
  const bySerial = connects.filter((c) => mdnsSerialOf(c.name) === serial)
  return bySerial.find((c) => c.kind === 'wireless') ?? bySerial[0] ?? null
}

/** 从 mDNS 结果里取出「正在配对的手机」+「它的连接地址」 */
export function pickPairingHint(mdns: MdnsDiscoveryResult | null): PairingHint {
  const pair = mdns?.pairings?.[0] ?? null
  if (!pair) return { pair: null, link: null }
  return { pair, link: findLinkFor(mdns?.connects ?? [], pair.host, pair.name) }
}

/**
 * 配对成功后到底用哪个端口连：
 *   用户手填 > mDNS 识别到的连接端口 > 5555（传统 adb tcpip 兜底）。
 */
export function effectiveLinkPort(manual: string, link: MdnsServiceEntry | null): string {
  const m = manual.trim()
  if (m) return m
  return link ? String(link.port) : '5555'
}

/** 配对地址是否已就绪（IP 合法 + 端口是 1~5 位数字） */
export function pairAddrReady(ip: string, port: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip.trim()) && /^\d{1,5}$/.test(port.trim())
}

/**
 * 「已经配对过的手机 IP」的本地记忆（渲染层 localStorage）。
 *
 * ★ 配对码是**一次性**的：用掉即失效，而「配对成功」与「连上」是两步。
 * 配对成功但连不上（连接端口不对 / 通道不通）之后，如果对话框还要求配对码，
 * 用户拿旧码再点「配对并连接」只会得到「配对码不对或已失效」，直接卡死。
 * 记住配对过的 IP → 关掉重开对话框、甚至重启应用后，对这台手机都只做「连接」，
 * 不再要配对码；需要重新配时点「重新配对」即可忘掉。
 */
export function parsePairedIps(raw: string | null): string[] {
  if (!raw) return []
  try {
    const v: unknown = JSON.parse(raw)
    if (!Array.isArray(v)) return []
    return v
      .filter((x): x is string => typeof x === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(x))
      .slice(-10)
  } catch {
    return []
  }
}

/** 记住一台已配对的手机（最近配对的排在最后；最多留 10 台） */
export function rememberPairedIp(list: string[], ip: string): string[] {
  const t = ip.trim()
  if (!t) return list
  return [...list.filter((x) => x !== t), t].slice(-10)
}

/** 忘掉一台手机的配对状态（「重新配对」） */
export function forgetPairedIp(list: string[], ip: string): string[] {
  const t = ip.trim()
  return list.filter((x) => x !== t)
}
