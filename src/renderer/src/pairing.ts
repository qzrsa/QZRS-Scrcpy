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

/** 从 mDNS 结果里取出「正在配对的手机」+「它的连接地址」 */
export function pickPairingHint(mdns: MdnsDiscoveryResult | null): PairingHint {
  const pair = mdns?.pairings?.[0] ?? null
  if (!pair) return { pair: null, link: null }
  const connects = mdns?.connects ?? []
  const link =
    connects.find((c) => c.host === pair.host && c.kind === 'wireless') ??
    connects.find((c) => c.host === pair.host) ??
    null
  return { pair, link }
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
