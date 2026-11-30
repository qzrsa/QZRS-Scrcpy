import type { DeviceHistoryEntry, DeviceInfo } from '@shared/types'

/**
 * 把 adb 当前在线的设备与历史记录合并成渲染层看到的设备列表。
 *
 * - **排序**：用户拖动过（有 order）的设备按 order 升序在最前；其余（从未拖过的新设备）
 *   保持原有规则接在后面（在线优先 + adb 顺序 + 历史按 lastSeen 降序）。
 *   这样「自定义顺序」优先于「在线优先」——用户拖好的位置不会被插队。
 * - **别名**：alias 跟随历史记录透传给在线与离线条目，UI 显示优先级 alias > model > serial。
 * - 历史里有、当前 `adb devices` 没有的，补成 `state='offline'` + `known=true`，
 *   UI 据此置灰并打「历史」标记，右键可重新连接（tcpip）或删除。
 *
 * 纯函数，不碰 I/O，方便单测；历史记录的新增/更新由 Store.rememberDevices() 负责。
 */
export function mergeDeviceHistory(live: DeviceInfo[], history: DeviceHistoryEntry[]): DeviceInfo[] {
  const liveSerials = new Set(live.map((d) => d.serial))
  const aliasOf = new Map<string, string>()
  const orderOf = new Map<string, number>()
  for (const h of history) {
    if (h.alias && h.alias.trim()) aliasOf.set(h.serial, h.alias)
    if (typeof h.order === 'number') orderOf.set(h.serial, h.order)
  }
  const liveMerged: DeviceInfo[] = live.map((d) => ({ ...d, alias: aliasOf.get(d.serial) ?? null }))
  const known: DeviceInfo[] = history
    .filter((h) => !liveSerials.has(h.serial))
    .map((h) => ({
      serial: h.serial,
      state: 'offline' as const,
      model: h.model,
      device: null,
      product: null,
      transport: h.transport,
      alias: h.alias ?? null,
      known: true
    }))
  const merged = [...liveMerged, ...known]
  const ordered = merged.filter((d) => orderOf.has(d.serial))
  ordered.sort((a, b) => (orderOf.get(a.serial) as number) - (orderOf.get(b.serial) as number))
  const rest = merged.filter((d) => !orderOf.has(d.serial))
  return [...ordered, ...rest]
}

/** 自动重连的候选裁剪结果（纯函数产物，便于单测与日志） */
export interface ReconnectPlan {
  /** 真正需要 adb connect 的地址 */
  targets: DeviceHistoryEntry[]
  /** 被跳过的地址及原因（写日志/排障用） */
  skipped: { serial: string; reason: string }[]
}

/**
 * 从历史里挑出「真正值得自动重连」的 tcpip 地址。
 *
 * 为什么需要裁剪：历史是按 serial 累加的，而同一台手机常常留下**一串**地址——
 * 换端口（`IP:5555` / `IP:5556`）、换网段（LAN `192.168.11.x` 与 EasyTier/VPN `10.126.126.x`）
 * 各存一条。全量重连的后果：① 启动/每 30s 打一堆注定失败的 connect（每个 10s 超时）
 * ② 同一台机被连上多条，用户选到虚拟网那条时投屏会明显掉帧（视频绕了一圈）。
 *
 * 裁剪规则（保守，宁多连不少连）：
 *  1. 同一 IP 只留一个端口：优先 5555（adb 默认），否则留 lastSeen 最新的；
 *  2. 同一台设备（`model` 相同 **且** IP 末段相同——如 `PLF110` + `.110`）只留一条，
 *     优先**物理网卡网段**，其次 lastSeen 最新；
 *  3. `model` 为空的历史条目无法判断是否同机，一律保留（不做猜测）。
 *
 * @param history   全部历史设备
 * @param live      当前在线的 serial（已在线的不用重连）
 * @param physical  物理网卡网段前缀（`192.168.11` 这种三段形式，来自 physicalSubnets()）
 */
export function pickReconnectTargets(
  history: DeviceHistoryEntry[],
  live: Iterable<string>,
  physical: string[]
): ReconnectPlan {
  const liveSet = new Set(live)
  const skipped: { serial: string; reason: string }[] = []
  const physSet = new Set(physical)
  const prefixOf = (serial: string): string => serial.split(':')[0].split('.').slice(0, 3).join('.')
  const ipOf = (serial: string): string => serial.split(':')[0]
  const portOf = (serial: string): number => Number(serial.split(':')[1] || 0)
  const onPhysical = (serial: string): boolean => physSet.has(prefixOf(serial))
  /** 「同一台机」的判定键：`model` + IP 末段（PLF110 + .110）。model 为空时返回空串（不猜） */
  const deviceKey = (serial: string, model: string | null): string => {
    const m = (model ?? '').trim()
    if (!m) return ''
    return `${m}#${ipOf(serial).split('.').pop() ?? ''}`
  }

  // 「这台机已经在线」按 **IP** 判断，不是按 serial：在线的是 IP:5555，
  // 而历史里可能还留着同 IP 的 5556（换过端口），按 serial 过滤会把它当成离线设备去连。
  const liveIps = new Set([...liveSet].filter((s) => /^[0-9.]+:\d+$/.test(s)).map(ipOf))
  // 同一台机走另一条网络在线时（LAN 在线、EasyTier 离线那条），也不该再去连它：
  // 连上只会多出一条同机设备，用户还可能选到虚拟网那条（投屏绕远路）。
  const liveKeys = new Set(
    history
      .filter((h) => liveSet.has(h.serial))
      .map((h) => deviceKey(h.serial, h.model))
      .filter(Boolean)
  )

  // 只考虑 tcpip（serial 形如 IP:port）且该 IP / 该设备当前没有在线连接的
  const tcp = history.filter((h) => {
    if (!/^[0-9.]+:\d+$/.test(h.serial)) {
      if (!liveSet.has(h.serial)) skipped.push({ serial: h.serial, reason: '不是 tcpip 地址（USB/模拟器无需重连）' })
      return false
    }
    if (liveSet.has(h.serial)) return false
    if (liveIps.has(h.serial.split(':')[0])) {
      skipped.push({ serial: h.serial, reason: '同一 IP 已有在线连接（只是端口不同）' })
      return false
    }
    const key = deviceKey(h.serial, h.model)
    if (key && liveKeys.has(key)) {
      skipped.push({ serial: h.serial, reason: '同一台设备已在别的地址上线' })
      return false
    }
    return true
  })

  // 规则 1：同一 IP 只留一个端口
  const byIp = new Map<string, DeviceHistoryEntry[]>()
  for (const h of tcp) {
    const ip = ipOf(h.serial)
    const list = byIp.get(ip)
    if (list) list.push(h)
    else byIp.set(ip, [h])
  }
  const perIp: DeviceHistoryEntry[] = []
  for (const [ip, list] of byIp) {
    if (list.length === 1) {
      perIp.push(list[0])
      continue
    }
    const sorted = [...list].sort((a, b) => {
      const pa = portOf(a.serial) === 5555 ? 0 : 1
      const pb = portOf(b.serial) === 5555 ? 0 : 1
      if (pa !== pb) return pa - pb
      return (b.lastSeen ?? 0) - (a.lastSeen ?? 0)
    })
    perIp.push(sorted[0])
    for (const s of sorted.slice(1)) {
      skipped.push({ serial: s.serial, reason: `同一 IP ${ip} 已有 ${sorted[0].serial}，端口重复` })
    }
  }

  // 规则 2：同一台设备（model + IP 末段相同）只留一条，物理网段优先
  const byDevice = new Map<string, DeviceHistoryEntry[]>()
  const noModel: DeviceHistoryEntry[] = []
  for (const h of perIp) {
    const key = deviceKey(h.serial, h.model)
    if (!key) {
      noModel.push(h)
      continue
    }
    const list = byDevice.get(key)
    if (list) list.push(h)
    else byDevice.set(key, [h])
  }
  const targets: DeviceHistoryEntry[] = [...noModel]
  for (const list of byDevice.values()) {
    if (list.length === 1) {
      targets.push(list[0])
      continue
    }
    const sorted = [...list].sort((a, b) => {
      const pa = onPhysical(a.serial) ? 0 : 1
      const pb = onPhysical(b.serial) ? 0 : 1
      if (pa !== pb) return pa - pb
      return (b.lastSeen ?? 0) - (a.lastSeen ?? 0)
    })
    targets.push(sorted[0])
    for (const s of sorted.slice(1)) {
      skipped.push({
        serial: s.serial,
        reason: `同一台 ${sorted[0].model ?? '设备'} 已有 ${sorted[0].serial}（优先物理网段）`
      })
    }
  }

  targets.sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))
  return { targets, skipped }
}
