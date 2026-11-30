import { useCallback, useEffect, useRef, useState } from 'react'
import type { LanScanResult, MdnsDiscoveryResult } from '@shared/types'
import { useApp } from '../store'
import { IconClose, IconWifi, IconUsb, IconPhone, IconRefresh } from './icons'

export function ConnectDialog({ onClose }: { onClose: () => void }): JSX.Element {
  const { devices, refreshDevices } = useApp()
  const [hostPort, setHostPort] = useState('192.168.11.111:5555')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [switching, setSwitching] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  const [deep, setDeep] = useState(false)
  const [scanned, setScanned] = useState<LanScanResult | null>(null)

  // ---- 无线调试配对（Android 11+）----
  // 手机「无线调试 → 使用配对码配对设备」会给出 IP:配对端口 + 6 位配对码；配对只交换密钥，
  // 之后还得用「无线调试」页上的 IP:连接端口 去 connect —— 两个端口都是随机的不一样。
  const [pairOpen, setPairOpen] = useState(false)
  const [pairIp, setPairIp] = useState('')
  const [pairPort, setPairPort] = useState('')
  const [pairCode, setPairCode] = useState('')
  const [linkPort, setLinkPort] = useState('5555')
  const [pairBusy, setPairBusy] = useState(false)
  const [pairStatus, setPairStatus] = useState<{ ok: boolean; text: string } | null>(null)

  // ---- mDNS 自动发现（Android 11+ 无线调试）----
  // 无线调试的端口是随机的（实测 38127），端口扫描扫不到、历史也记不住 —— 只有 mDNS 能发现。
  // 对话框打开期间每 2.5s 刷新一次：用户一在手机上点开「使用配对码配对设备」，
  // 这里就会冒出 `_adb-tls-pairing._tcp`，配对端口可自动填好。
  const [mdns, setMdns] = useState<MdnsDiscoveryResult | null>(null)
  const [mdnsBusy, setMdnsBusy] = useState(false)
  const mdnsRunning = useRef(false)

  const refreshMdns = useCallback(async (): Promise<void> => {
    if (mdnsRunning.current) return
    mdnsRunning.current = true
    setMdnsBusy(true)
    try {
      const r = await window.api.mdnsDevices()
      setMdns(r)
    } finally {
      mdnsRunning.current = false
      setMdnsBusy(false)
    }
  }, [])

  useEffect(() => {
    void refreshMdns()
    const t = window.setInterval(() => void refreshMdns(), 2500)
    return () => window.clearInterval(t)
  }, [refreshMdns])

  const usbDevices = devices.filter((d) => d.transport !== 'tcpip' && d.state === 'device')

  /**
   * 扫描局域网内开放 5555 端口的设备。adb tcpip 模式不发 mDNS 广播，只能扫端口。
   * all=false 扫物理网卡网段 + 本机回环 127.0.0.0/24（快）；
   * all=true 再额外扫虚拟网卡（VMware/VPN）网段 + 设置里手填的「额外扫描网段」。
   */
  const scan = useCallback(async (all = false): Promise<void> => {
    setDeep(all)
    setScanning(true)
    const r = await window.api.scanLanDevices(5555, all)
    setScanned(r)
    setScanning(false)
    if (!r.ok) setMsg(r.message || '扫描失败')
  }, [])

  // 打开对话框时自动扫一次
  useEffect(() => {
    void scan()
  }, [scan])

  const connect = async (): Promise<void> => {
    setBusy(true)
    setMsg(null)
    const r = await window.api.connectDevice(hostPort.trim())
    setMsg(r.ok ? `已连接 ${hostPort.trim()}` : r.message || '连接失败')
    if (r.ok) void refreshDevices()
    setBusy(false)
  }

  const connectIp = async (ip: string): Promise<void> => {
    setBusy(true)
    setMsg(null)
    const r = await window.api.connectDevice(`${ip}:5555`)
    setMsg(r.ok ? `已连接 ${ip}:5555` : r.message || '连接失败')
    if (r.ok) void refreshDevices()
    setBusy(false)
  }

  /** 连接任意 `IP:端口`（无线调试的端口是随机的，不能拼死 5555） */
  const connectHostPort = async (hostPort: string): Promise<void> => {
    setBusy(true)
    setMsg(null)
    const r = await window.api.connectDevice(hostPort)
    setMsg(r.ok ? `已连接 ${hostPort}` : r.message || '连接失败')
    if (r.ok) void refreshDevices()
    setBusy(false)
  }

  /** mDNS 服务名 `adb-R3CWA00ZWZE-5AOqMr` → `R3CWA00ZWZE`（去掉固定前缀与随机后缀） */
  const mdnsLabel = (name: string, host: string): string => {
    const stripped = name.replace(/^adb-/, '').replace(/-[A-Za-z0-9]{4,8}$/, '')
    return stripped || host
  }

  const pairingTarget = mdns?.pairings?.[0] ?? null

  // 手机一进入「使用配对码配对设备」弹窗，就把 IP / 配对端口自动填进向导（用户只需输 6 位码）
  useEffect(() => {
    if (!pairOpen || !pairingTarget) return
    setPairIp((v) => v || pairingTarget.host)
    setPairPort((v) => v || String(pairingTarget.port))
  }, [pairOpen, pairingTarget?.host, pairingTarget?.port])

  const switchWireless = async (serial: string): Promise<void> => {
    setSwitching(serial)
    setMsg(null)
    const r = await window.api.setTcpip(serial, 5555)
    setMsg(r.ok ? `设备已切换无线：${r.message}` : r.message || '切换失败')
    void refreshDevices()
    setSwitching(null)
  }

  /** 展开配对向导时，把已填地址里的 IP 带过去（避免同一个 IP 让用户敲两遍） */
  const togglePair = (): void => {
    setPairOpen((open) => {
      if (!open && !pairIp) {
        const ip = hostPort.trim().split(':')[0]
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) setPairIp(ip)
      }
      return !open
    })
    setPairStatus(null)
  }

  /**
   * 配对 + 连接：先 `adb pair IP:配对端口 配对码` 交换密钥，成功后再用
   * IP:连接端口 走常规 adb connect。两步合成一个按钮，用户不用理解"两个端口"。
   */
  const pairAndConnect = async (): Promise<void> => {
    const ip = pairIp.trim()
    const pp = pairPort.trim()
    const lp = linkPort.trim() || '5555'
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
      setPairStatus({ ok: false, text: '请先填写手机 IP（无线调试页上显示的那个地址）' })
      return
    }
    if (!/^\d{1,5}$/.test(pp)) {
      setPairStatus({ ok: false, text: '请填写配对端口（使用配对码配对设备弹窗里 IP 后面的端口）' })
      return
    }
    if (!/^\d{6}$/.test(pairCode.trim())) {
      setPairStatus({ ok: false, text: '配对码是手机屏幕上的 6 位数字' })
      return
    }
    if (!/^\d{1,5}$/.test(lp)) {
      setPairStatus({ ok: false, text: '连接端口填错了（通常是 5555，或者无线调试页上的端口）' })
      return
    }
    setPairBusy(true)
    setPairStatus(null)
    const target = `${ip}:${lp}`
    try {
      const p = await window.api.pairDevice(`${ip}:${pp}`, pairCode.trim())
      if (!p.ok) {
        setPairStatus({ ok: false, text: `配对失败：${p.message || '未知原因'}` })
        return
      }
      const c = await window.api.connectDevice(target)
      if (!c.ok) {
        setPairStatus({
          ok: false,
          text: `配对成功，但连接 ${target} 失败（${c.message || '无响应'}）。连接端口可能不是 ${lp}，去「无线调试」页看当前端口`
        })
        return
      }
      setHostPort(target)
      setPairStatus({ ok: true, text: `配对成功，已连接 ${target}` })
      setPairCode('')
      // 清掉自动填入的地址：下一台手机进入配对弹窗时会重新自动填
      setPairIp('')
      setPairPort('')
      void refreshDevices()
    } finally {
      setPairBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>无线连接</h2>
          <button className="icon-btn" onClick={onClose}>
            <IconClose width={18} height={18} />
          </button>
        </div>
        <div className="modal-body">
          <div className="field">
            <div className="row between">
              <label style={{ marginBottom: 0 }}>无线调试设备（mDNS 自动发现）</label>
              <button className="btn btn-ghost btn-sm" disabled={mdnsBusy} onClick={() => void refreshMdns()}>
                <IconRefresh width={14} height={14} className={mdnsBusy ? 'spin' : undefined} />
                {mdnsBusy ? '发现中…' : '刷新'}
              </button>
            </div>

            {mdns && !mdns.ok && (
              <div className="hint" style={{ marginTop: 6, color: 'var(--red, #e74c3c)' }}>
                当前 adb 不支持 mDNS 发现（{mdns.message || '未知原因'}），下面的端口扫描仍可用
              </div>
            )}

            {mdns?.ok && mdns.connects.length === 0 && (
              <div className="hint" style={{ marginTop: 6 }}>
                没发现正在广播的设备。手机需为 Android 11+ 并打开<b>无线调试</b>；
                首次连接请点下面的「展开配对向导」。
              </div>
            )}

            {mdns?.ok &&
              mdns.connects.map((s) => {
                const target = `${s.host}:${s.port}`
                const connected = devices.some((d) => d.serial === target)
                return (
                  <div
                    key={target}
                    className="row between"
                    style={{ padding: '8px 0', borderBottom: '1px solid var(--border)' }}
                  >
                    <span className="device-name" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <IconWifi width={14} height={14} /> {mdnsLabel(s.name, s.host)}
                      <span className="hint">{target}</span>
                      <span
                        className="hint"
                        title={
                          s.kind === 'wireless'
                            ? '无线调试的随机端口（端口扫描扫不到，只有 mDNS 能发现）'
                            : '传统 adb tcpip（5555）'
                        }
                        style={{ border: '1px solid var(--border)', borderRadius: 4, padding: '0 4px' }}
                      >
                        {s.kind === 'wireless' ? '无线调试' : 'tcpip'}
                      </span>
                    </span>
                    {connected ? (
                      <span className="hint" style={{ color: 'var(--green)' }}>
                        已连接
                      </span>
                    ) : (
                      <button
                        className="btn btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() => void connectHostPort(target)}
                      >
                        连接
                      </button>
                    )}
                  </div>
                )
              })}

            {pairingTarget && (
              <div className="hint" style={{ marginTop: 8, color: 'var(--green)' }}>
                检测到配对请求 {pairingTarget.host}:{pairingTarget.port}
                {pairOpen ? '，已自动填入配对向导（只需输手机上那 6 位配对码）' : '，点「展开配对向导」即可自动填入'}
              </div>
            )}
          </div>

          <div className="field">
            <div className="row between">
              <label style={{ marginBottom: 0 }}>无线调试配对（首次连接用，Android 11+）</label>
              <button className="btn btn-ghost btn-sm" onClick={togglePair}>
                {pairOpen ? '收起' : '展开配对向导'}
              </button>
            </div>

            {pairOpen && (
              <div
                style={{
                  marginTop: 8,
                  paddingTop: 8,
                  // 底部留白：状态行紧贴下一个 field 的 label 会黏在一起（截图实测）
                  paddingBottom: 10,
                  borderTop: '1px solid var(--border)'
                }}
              >
                <div className="hint" style={{ marginBottom: 8 }}>
                  手机：<b>设置 → 开发者选项 → 无线调试 → 使用配对码配对设备</b>，
                  弹窗里会给出「IP:端口」和 6 位配对码。配对只需做一次，之后直接点上面的「连接」。
                </div>

                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <input
                    className="text-input"
                    style={{ width: 150 }}
                    value={pairIp}
                    placeholder="手机 IP"
                    onChange={(e) => setPairIp(e.target.value)}
                  />
                  <span className="hint">:</span>
                  <input
                    className="text-input"
                    style={{ width: 78 }}
                    value={pairPort}
                    placeholder="配对端口"
                    title="「使用配对码配对设备」弹窗里 IP 后面的端口（随机，每次都不一样）"
                    onChange={(e) => setPairPort(e.target.value.replace(/[^\d]/g, ''))}
                  />
                  <input
                    className="text-input"
                    style={{ width: 96 }}
                    value={pairCode}
                    placeholder="配对码"
                    maxLength={6}
                    inputMode="numeric"
                    onChange={(e) => setPairCode(e.target.value.replace(/[^\d]/g, ''))}
                    onKeyDown={(e) => e.key === 'Enter' && void pairAndConnect()}
                  />
                </div>

                <div className="row" style={{ gap: 6, marginTop: 8 }}>
                  <span className="hint" style={{ whiteSpace: 'nowrap' }}>
                    配对后连接端口
                  </span>
                  <input
                    className="text-input"
                    style={{ width: 78 }}
                    value={linkPort}
                    title="「无线调试」页顶上显示的端口（随机）；很多机型 adb tcpip 后固定 5555"
                    onChange={(e) => setLinkPort(e.target.value.replace(/[^\d]/g, ''))}
                  />
                  <button className="btn btn-primary" disabled={pairBusy} onClick={() => void pairAndConnect()}>
                    <IconWifi width={16} height={16} /> {pairBusy ? '配对中…' : '配对并连接'}
                  </button>
                </div>

                {pairStatus && (
                  <div
                    className="hint"
                    style={{ marginTop: 8, color: pairStatus.ok ? 'var(--green)' : 'var(--red, #e74c3c)' }}
                  >
                    {pairStatus.text}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="field">
            <label>设备地址（IP:端口）</label>
            <div className="row">
              <input
                className="text-input"
                value={hostPort}
                placeholder="例如 192.168.11.111:5555"
                onChange={(e) => setHostPort(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void connect()}
              />
              <button className="btn btn-primary" disabled={busy} onClick={() => void connect()}>
                <IconWifi width={16} height={16} /> 连接
              </button>
            </div>
            <div className="hint">需设备与电脑在同一网络，且已开启无线调试（adb tcpip 5555）</div>
          </div>

          <div className="field">
            <div className="row between">
              <label style={{ marginBottom: 0 }}>局域网设备（扫描 5555 端口）</label>
              <div className="row" style={{ gap: 6 }}>
                <button className="btn btn-ghost btn-sm" disabled={scanning} onClick={() => void scan(false)}>
                  <IconRefresh width={14} height={14} className={scanning && !deep ? 'spin' : undefined} />
                  {scanning && !deep ? '扫描中…' : '重新扫描'}
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={scanning}
                  title="额外扫描 VMware / VPN 等虚拟网卡网段，以及设置里手填的「额外扫描网段」（回环 127.0.0.1 两种模式都会扫），覆盖更全但耗时更长"
                  onClick={() => void scan(true)}
                >
                  <IconRefresh width={14} height={14} className={scanning && deep ? 'spin' : undefined} />
                  {scanning && deep ? '深度扫描中…' : '深度扫描'}
                </button>
              </div>
            </div>

            {scanning && (
              <div className="hint" style={{ marginTop: 6 }}>
                正在{deep ? '深度' : ''}扫描（
                {deep ? '全部网卡网段 + 手填的额外网段 + 127.0.0.1' : '仅物理网卡网段 + 127.0.0.1'}），请稍候…
              </div>
            )}

            {!scanning && scanned?.ok && scanned.ips.length === 0 && (
              <div className="hint" style={{ marginTop: 6 }}>
                未发现设备。确认已开启无线调试（adb tcpip 5555）且同网段；
                跨 VLAN 时在<b>设置 → 额外扫描网段</b>里手动填写。
              </div>
            )}

            {/* settings.json 被手改坏的情况：明确报出来，避免"少扫了一段"却看不出来 */}
            {!scanning && scanned?.ok && scanned.extraErrors.length > 0 && (
              <div className="hint" style={{ marginTop: 6, color: 'var(--red, #e74c3c)' }}>
                设置里的额外扫描网段有 {scanned.extraErrors.length} 条无法解析，已跳过：
                {scanned.extraErrors.map((e) => `${e.raw}（${e.message}）`).join('；')}
              </div>
            )}

            {!scanning && scanned?.ok && scanned.ips.length > 0 && (
              <div style={{ marginTop: 6 }}>
                <div className="hint" style={{ marginBottom: 4 }}>
                  已扫描 {scanned.subnets.length ? scanned.subnets.join('、') : '局域网'}
                  ，发现 {scanned.ips.length} 台
                </div>
                {scanned.ips.map((ip) => {
                  const connected = devices.some((d) => d.serial.startsWith(ip))
                  return (
                    <div
                      key={ip}
                      className="row between"
                      style={{ padding: '8px 0', borderBottom: '1px solid var(--border)' }}
                    >
                      <span className="device-name" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <IconWifi width={14} height={14} /> {ip}:5555
                        {ip.startsWith('127.') && (
                          <span
                            className="hint"
                            title="本机回环地址：来自端口转发 / 内网穿透 / 本机模拟器，不是局域网设备"
                            style={{ border: '1px solid var(--border)', borderRadius: 4, padding: '0 4px' }}
                          >
                            本机
                          </span>
                        )}
                      </span>
                      {connected ? (
                        <span className="hint" style={{ color: 'var(--green)' }}>已连接</span>
                      ) : (
                        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void connectIp(ip)}>
                          连接
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {usbDevices.length > 0 && (
            <div className="field">
              <label>USB 设备切换为无线</label>
              {usbDevices.map((d) => (
                <div key={d.serial} className="row between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                  <span className="device-name" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <IconUsb width={14} height={14} /> {d.model || d.serial}
                  </span>
                  <button className="btn btn-ghost btn-sm" disabled={switching === d.serial} onClick={() => void switchWireless(d.serial)}>
                    {switching === d.serial ? '切换中…' : '切换无线'}
                  </button>
                </div>
              ))}
            </div>
          )}

          {devices.filter((d) => d.transport === 'tcpip').length > 0 && (
            <div className="field">
              <label>已连接的无线设备</label>
              {devices
                .filter((d) => d.transport === 'tcpip')
                .map((d) => (
                  <div key={d.serial} className="row" style={{ padding: '4px 0', color: 'var(--text-dim)' }}>
                    <IconPhone width={14} height={14} /> {d.serial}
                  </div>
                ))}
            </div>
          )}

          {msg && <div className="hint" style={{ marginTop: 8 }}>{msg}</div>}
        </div>
      </div>
    </div>
  )
}
