import { useCallback, useEffect, useRef, useState } from 'react'
import type { LanScanResult, MdnsDiscoveryResult } from '@shared/types'
import { useApp } from '../store'
import {
  effectiveLinkPort,
  findLinkFor,
  forgetPairedIp,
  pairAddrReady,
  parsePairedIps,
  pickPairingHint,
  rememberPairedIp
} from '../pairing'
import { IconClose, IconWifi, IconUsb, IconRefresh, IconLock } from './icons'

/** 顶部三个页签：无线调试（Android 11+，mDNS 自动发现 + 配对码）/ 局域网扫描 / USB 转无线 */
type Tab = 'wireless' | 'lan' | 'usb'

/** 已配对过的手机 IP 存在哪个 localStorage 键（配对码一次性，已配对的手机只需连接） */
const PAIRED_IPS_KEY = 'qzrs.pairedIps'

/**
 * 无线连接对话框（v1.7.4 重新整理）。
 *
 * 旧版把 6 块内容平铺在一个 440px 的弹窗里（mDNS 列表、折叠的配对向导、地址输入、
 * 5555 扫描、USB 转无线、已连接无线设备），最关键的「使用配对码配对设备」反而藏在
 * 「展开配对向导」按钮后面，而且连接端口默认写死 5555 —— Android 11+ 无线调试的
 * 连接端口是随机的，配对成功也连不上。
 *
 * 现在：
 *   - 三个页签分流，默认停在「无线调试」；
 *   - 配对卡常驻「无线调试」页签顶部，标题就用手机上的菜单名「使用配对码配对设备」；
 *   - 地址/端口全部自动识别（mDNS 的 `_adb-tls-pairing._tcp` + `_adb-tls-connect._tcp`），
 *     用户只需要输 6 位配对码，点一次「配对并连接」；
 *   - 识别不到才出现「手动填写地址」；连接端口收进「高级」折叠区；
 *   - 删掉与左侧设备列表重复的「已连接的无线设备」。
 */
export function ConnectDialog({ onClose }: { onClose: () => void }): JSX.Element {
  const { devices, refreshDevices } = useApp()
  const [tab, setTab] = useState<Tab>('wireless')
  const [hostPort, setHostPort] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [switching, setSwitching] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  const [deep, setDeep] = useState(false)
  const [scanned, setScanned] = useState<LanScanResult | null>(null)

  // ---- 使用配对码配对设备（Android 11+）----
  // 手机「无线调试 → 使用配对码配对设备」弹窗里给出 IP:配对端口 + 6 位配对码；
  // 配对只交换密钥，真正连接要用「无线调试」页上那个**随机端口**（与配对端口不同）。
  const [addrManual, setAddrManual] = useState(false)
  const [pairIp, setPairIp] = useState('')
  const [pairPort, setPairPort] = useState('')
  const [pairCode, setPairCode] = useState('')
  const [linkPort, setLinkPort] = useState('')
  const [pairBusy, setPairBusy] = useState(false)
  const [pairStatus, setPairStatus] = useState<{ ok: boolean; text: string } | null>(null)
  /**
   * 已经配对成功的手机 IP 列表（存 localStorage，重开对话框/重启应用仍在）。
   * ★ 配对码是**一次性**的（用掉即失效），而「配对成功」和「连上」是两步：
   *   通道不通 / 连接端口不对时第二步会失败。若还让用户再点一次「配对并连接」，
   *   就会拿已经用过的配对码去重新配对 → 报「配对码不对或已失效」，把人卡死。
   *   记住配对的 IP，之后这台手机只做连接，不再重复配对；要重配点「重新配对」。
   */
  const [pairedIps, setPairedIps] = useState<string[]>(() => {
    try {
      return parsePairedIps(window.localStorage.getItem(PAIRED_IPS_KEY))
    } catch {
      return []
    }
  })
  const updatePairedIps = (next: string[]): void => {
    setPairedIps(next)
    try {
      window.localStorage.setItem(PAIRED_IPS_KEY, JSON.stringify(next))
    } catch {
      /* 存不了只影响下次打开，本次会话照常 */
    }
  }
  /** 配对成功但连不上时：把「连接端口」行高亮并聚焦（引导用户填手机上的随机端口） */
  const [portEditing, setPortEditing] = useState(false)
  const linkInputRef = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    if (!portEditing) return
    linkInputRef.current?.focus()
    linkInputRef.current?.select()
  }, [portEditing])

  // ---- mDNS 自动发现（Android 11+ 无线调试）----
  // 无线调试的端口是随机的（实测 38127），端口扫描扫不到、历史也记不住 —— 只有 mDNS 能发现。
  // 对话框打开期间每 2.5s 刷新一次：用户一在手机上点开「使用配对码配对设备」，
  // 这里就会冒出 `_adb-tls-pairing._tcp`，配对地址自动填好。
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
  const activeTab: Tab = tab === 'usb' && usbDevices.length === 0 ? 'wireless' : tab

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

  // 打开对话框时自动扫一次（结果在「局域网扫描」页签里，后台跑不打扰）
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
  const connectHostPort = async (target: string): Promise<void> => {
    setBusy(true)
    setMsg(null)
    const r = await window.api.connectDevice(target)
    setMsg(r.ok ? `已连接 ${target}` : r.message || '连接失败')
    if (r.ok) void refreshDevices()
    setBusy(false)
  }

  /** mDNS 服务名 `adb-R3CWA00ZWZE-5AOqMr` → `R3CWA00ZWZE`（去掉固定前缀与随机后缀） */
  const mdnsLabel = (name: string, host: string): string => {
    const stripped = name.replace(/^adb-/, '').replace(/-[A-Za-z0-9]{4,8}$/, '')
    return stripped || host
  }

  // ---- 自动识别出来的地址 / 端口（规则见 ../pairing.ts，有真实单测）----
  const { pair: pairingTarget } = pickPairingHint(mdns)
  // mDNS 不可用 / 没发现配对请求时没东西可自动填 → 直接给输入框
  const mdnsBroken = mdns !== null && !mdns.ok
  const manualEffective = addrManual || mdnsBroken

  /** 最近一次配对过的手机 IP：配对弹窗关掉后 mDNS 里就没有 pairingTarget 了，靠它继续连 */
  const lastPairedIp = pairedIps.length ? pairedIps[pairedIps.length - 1] : ''
  const effPairIp = manualEffective ? pairIp.trim() : (pairingTarget?.host ?? lastPairedIp)
  const effPairPort = manualEffective ? pairPort.trim() : (pairingTarget ? String(pairingTarget.port) : '')
  // 连接目标：有配对请求时找它的连接服务；没有（弹窗关了/已配对）就按当前 IP 再找一次
  const linkTarget = pairingTarget
    ? findLinkFor(mdns?.connects ?? [], pairingTarget.host, pairingTarget.name)
    : effPairIp
      ? findLinkFor(mdns?.connects ?? [], effPairIp)
      : null
  const autoLinkPort = linkTarget ? String(linkTarget.port) : ''
  const effLinkPort = effectiveLinkPort(linkPort, linkTarget)
  /** 这台 IP 已经配对过了 → 按钮变成纯「连接」，不再要配对码 */
  const pairedSameIp = effPairIp !== '' && pairedIps.includes(effPairIp)

  /** 自动 → 手动：把当前自动识别到的值抄进输入框，避免用户重敲 */
  const toggleManualAddr = (): void => {
    if (!addrManual) {
      const ip0 = pairingTarget?.host ?? lastPairedIp
      if (!pairIp && ip0) setPairIp(ip0)
      if (!pairPort && pairingTarget) setPairPort(String(pairingTarget.port))
      setAddrManual(true)
    } else {
      setAddrManual(false)
      setPairIp('')
      setPairPort('')
    }
    setPairStatus(null)
  }

  /** 「重新配对」：忘掉这台手机的配对记录，重新要配对码（配对码是一次性的，重配必须拿新码） */
  const rePair = (): void => {
    updatePairedIps(forgetPairedIp(pairedIps, effPairIp))
    setPairStatus(null)
    setPortEditing(false)
    setLinkPort('')
  }

  const switchWireless = async (serial: string): Promise<void> => {
    setSwitching(serial)
    setMsg(null)
    const r = await window.api.setTcpip(serial, 5555)
    setMsg(r.ok ? `设备已切换无线：${r.message}` : r.message || '切换失败')
    void refreshDevices()
    setSwitching(null)
  }

  /**
   * 刚配对成功、但还没拿到连接端口时：立刻再查一次 mDNS，看这台手机的
   * `_adb-tls-connect._tcp` 有没有冒出来（配对后手机通常会立刻广播）。
   * 同 IP 找不到时再按 mDNS 实例名里的 serial 匹配（手机有 LAN + VPN 两条路的情况）。
   */
  const resolveLinkPort = async (host: string, pairName?: string): Promise<string> => {
    try {
      const r = await window.api.mdnsDevices()
      if (r.ok) {
        setMdns(r)
        const hit = findLinkFor(r.connects, host, pairName)
        if (hit) return String(hit.port)
      }
    } catch {
      /* 查不到就走 5555 兜底 */
    }
    return '5555'
  }

  /**
   * 配对 + 连接：先 `adb pair IP:配对端口 6位码` 交换密钥，再用 IP:连接端口 走常规
   * adb connect。两步合成一个按钮，用户不用理解「两个端口」。
   *
   * ★ 配对码是一次性的：这台 IP 已配对过（pairedIps）时跳过配对，只做连接，
   *   否则拿旧码重配只会报「配对码不对或已失效」。
   *
   * 手机走 EasyTier / VPN 时 mDNS 拿不到 `_adb-tls-connect._tcp`（组播不过隧道，
   * 实测单播 mDNS 查询也不回），连接端口无从得知 —— 第二步会失败。失败后改成
   * 「已配对 ✓，填一下连接端口」的引导（portEditing）。
   */
  const pairAndConnect = async (): Promise<void> => {
    const ip = effPairIp
    const pp = effPairPort
    const code = pairCode.trim()
    const alreadyPaired = ip !== '' && pairedIps.includes(ip)
    if (alreadyPaired) {
      // 已配对：只要求 IP 合法；配对端口/配对码都不用再要（手机上的配对弹窗早关了）
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
        setPairStatus({ ok: false, text: '没识别到手机 IP：点「手动填写地址」填上手机 IP' })
        return
      }
    } else if (!pairAddrReady(ip, pp)) {
      const ipBad = !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)
      setPairStatus({
        ok: false,
        text: ipBad
          ? '没识别到手机 IP：先在手机上点开「使用配对码配对设备」，或点「手动填写地址」'
          : '请填写配对端口（手机配对弹窗里 IP 后面的那串数字）'
      })
      return
    } else if (!/^\d{6}$/.test(code)) {
      setPairStatus({ ok: false, text: '配对码是手机弹窗上的 6 位数字' })
      return
    }
    setPairBusy(true)
    setPairStatus(null)
    try {
      if (!alreadyPaired) {
        const p = await window.api.pairDevice(`${ip}:${pp}`, code)
        if (!p.ok) {
          setPairStatus({ ok: false, text: `配对失败：${p.message || '未知原因'}` })
          return
        }
        updatePairedIps(rememberPairedIp(pairedIps, ip))
        setPairCode('')
      }
      // 连接端口：用户手填 > mDNS 自动识别 > 再查一次 mDNS > 5555
      const manualPort = linkPort.trim()
      let port = effLinkPort
      if (!manualPort && !autoLinkPort) port = await resolveLinkPort(ip, pairingTarget?.name)
      const tried: string[] = []
      let target = `${ip}:${port}`
      tried.push(target)
      /** 手机在 TLS 握手时明确拒绝了这台电脑的密钥（adb 只回 `failed to connect to`，不带原因） */
      let certRejected = false
      const isCertReject = (m?: string): boolean => /failed to connect to/i.test(m || '')
      let c = await window.api.connectDevice(target)
      if (!c.ok && isCertReject(c.message)) certRejected = true
      if (!c.ok && !manualPort && port !== '5555') {
        // 用户手填了端口就不瞎试；自动识别的端口失败才兜一下传统 tcpip
        target = `${ip}:5555`
        tried.push(target)
        c = await window.api.connectDevice(target)
        if (!c.ok && isCertReject(c.message)) certRejected = true
      }
      if (!c.ok) {
        if (certRejected) {
          // 端口是通的、TCP 也连上了，但手机回 TLS alert certificate_unknown：
          // 「已配对的设备」里那条记录对不上本机密钥（安卓侧配对残留/密钥变更）→ 只能重配
          setPortEditing(false)
          setPairStatus({
            ok: false,
            text:
              `端口没问题（试过 ${tried.join('、')} 都连到了手机），但手机拒绝了这台电脑的 ADB 密钥` +
              `（配对记录失效）。请到手机「无线调试 → 已配对的设备」点这台电脑右边的齿轮 → 取消配对，` +
              `回来后点「重新配对」，用手机上新的 6 位配对码再配一次。`
          })
          return
        }
        setPortEditing(true)
        setPairStatus({
          ok: false,
          text:
            `${alreadyPaired ? '已配对' : '配对成功 ✓'}，但还没连上（试过 ${tried.join('、')}）。` +
            `连接端口不是配对端口：看手机「无线调试」页面最上面那行「IP 地址和端口」` +
            `（端口是 5 位随机数），填到下面「连接端口」里，再点「连接」。`
        })
        return
      }
      setHostPort(target)
      setPortEditing(false)
      setPairStatus({ ok: true, text: `${alreadyPaired ? '已连接' : '配对成功，已连接'} ${target}` })
      setPairCode('')
      void refreshDevices()
      // 让用户看一眼成功结果再自动收起
      window.setTimeout(onClose, 1100)
    } finally {
      setPairBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal connect-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>无线连接</h2>
          <button className="icon-btn" onClick={onClose}>
            <IconClose width={18} height={18} />
          </button>
        </div>

        <div className="modal-tabs" role="tablist">
          <button
            className={`modal-tab ${activeTab === 'wireless' ? 'active' : ''}`}
            role="tab"
            aria-selected={activeTab === 'wireless'}
            onClick={() => setTab('wireless')}
          >
            无线调试
          </button>
          <button
            className={`modal-tab ${activeTab === 'lan' ? 'active' : ''}`}
            role="tab"
            aria-selected={activeTab === 'lan'}
            onClick={() => setTab('lan')}
          >
            局域网扫描
          </button>
          {usbDevices.length > 0 && (
            <button
              className={`modal-tab ${activeTab === 'usb' ? 'active' : ''}`}
              role="tab"
              aria-selected={activeTab === 'usb'}
              onClick={() => setTab('usb')}
            >
              USB 转无线
            </button>
          )}
        </div>

        <div className="modal-body connect-body">
          {/* ================= 无线调试 ================= */}
          {activeTab === 'wireless' && (
            <>
              <div className="pair-card">
                <div className="pair-card-head">
                  <span className="pair-card-title">
                    <IconLock width={15} height={15} /> 使用配对码配对设备
                  </span>
                  {pairingTarget ? (
                    <span className="pair-pill pair-pill--ok">已识别 {pairingTarget.host}</span>
                  ) : pairedSameIp ? (
                    <span className="pair-pill pair-pill--ok">已配对 {effPairIp}</span>
                  ) : (
                    <span className="pair-pill">等待手机弹窗…</span>
                  )}
                </div>

                <div className="hint pair-steps">
                  {pairedSameIp ? (
                    <>
                      已配对过这台手机，直接点下面的<b>「连接」</b>即可；连不上就看手机
                      <b>「无线调试」</b>页面最上面那行「IP 地址和端口」，把 5 位端口填进「连接端口」。
                    </>
                  ) : (
                    <>
                      手机：<b>设置 → 开发者选项 → 无线调试 → 使用配对码配对设备</b>
                      。弹窗打开后这里会自动识别地址，把弹窗上的 6 位配对码填到下面即可。
                    </>
                  )}
                </div>

                <div className="pair-addr">
                  {manualEffective ? (
                    <div className="row" style={{ gap: 6 }}>
                      <input
                        className="text-input"
                        style={{ width: 150 }}
                        value={pairIp}
                        placeholder="手机 IP"
                        onChange={(e) => setPairIp(e.target.value)}
                      />
                      {/* 已配对的手机只需要 IP：配对端口是配对弹窗里那个一次性端口，这里显示只会添乱 */}
                      {!pairedSameIp && (
                        <>
                          <span className="hint">:</span>
                          <input
                            className="text-input"
                            style={{ width: 78 }}
                            value={pairPort}
                            placeholder="配对端口"
                            title="「使用配对码配对设备」弹窗里 IP 后面的端口（随机，每次都不一样）"
                            onChange={(e) => setPairPort(e.target.value.replace(/[^\d]/g, ''))}
                          />
                        </>
                      )}
                    </div>
                  ) : (
                    <span className={`pair-addr-auto ${pairingTarget || effPairIp ? '' : 'pair-addr-auto--idle'}`}>
                      {pairingTarget
                        ? `${pairingTarget.host}:${pairingTarget.port}`
                        : effPairIp
                          ? `${effPairIp}${pairedSameIp ? '（已配对）' : ''}`
                          : '尚未发现配对请求'}
                    </span>
                  )}
                  {!mdnsBroken && (
                    <button className="link-btn" onClick={toggleManualAddr}>
                      {addrManual ? '用自动识别' : '手动填写地址'}
                    </button>
                  )}
                </div>

                {pairedSameIp ? (
                  <>
                    {/* 已配对过：不再要配对码（用过的码无效），只连；连接端口从这里填 */}
                    <div className="pair-paired-row">
                      <span className="pair-paired-text">✓ 已配对过这台手机，不用再输配对码</span>
                      <button className="link-btn" onClick={rePair}>
                        重新配对
                      </button>
                    </div>
                    <div className={`pair-link-box ${portEditing ? 'pair-link-box--attention' : ''}`}>
                      <div className="pair-link-head">
                        <label htmlFor="pair-link-port">连接端口</label>
                        <span className="hint">
                          {autoLinkPort
                            ? `已自动识别 ${autoLinkPort}`
                            : '未自动识别 → 看手机「无线调试」页顶部'}
                        </span>
                      </div>
                      <div className="pair-code-row">
                        <input
                          id="pair-link-port"
                          ref={linkInputRef}
                          className="text-input pair-link-input"
                          value={linkPort}
                          placeholder={autoLinkPort ? `自动 ${autoLinkPort}` : '手机上的 5 位端口'}
                          maxLength={5}
                          inputMode="numeric"
                          title="「无线调试」页顶上显示的端口（随机）；不是配对弹窗里的端口，也不是固定 5555"
                          onChange={(e) => setLinkPort(e.target.value.replace(/[^\d]/g, ''))}
                          onKeyDown={(e) => e.key === 'Enter' && void pairAndConnect()}
                        />
                        <button
                          className="btn btn-primary"
                          disabled={pairBusy}
                          onClick={() => void pairAndConnect()}
                        >
                          <IconWifi width={16} height={16} /> {pairBusy ? '连接中…' : '连接'}
                        </button>
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="pair-code-row">
                      <input
                        className="text-input pair-code-input"
                        value={pairCode}
                        placeholder="6 位配对码"
                        maxLength={6}
                        inputMode="numeric"
                        aria-label="6 位配对码"
                        onChange={(e) => setPairCode(e.target.value.replace(/[^\d]/g, ''))}
                        onKeyDown={(e) => e.key === 'Enter' && void pairAndConnect()}
                      />
                      <button className="btn btn-primary" disabled={pairBusy} onClick={() => void pairAndConnect()}>
                        <IconWifi width={16} height={16} /> {pairBusy ? '配对中…' : '配对并连接'}
                      </button>
                    </div>

                    <details className="pair-adv">
                      <summary>
                        高级：配对后连接的端口 <b>{effLinkPort}</b>
                        {autoLinkPort && !linkPort.trim() ? '（自动识别）' : ''}
                      </summary>
                      <div className="hint" style={{ marginTop: 6 }}>
                        配对端口 ≠ 连接端口。连接端口是「无线调试」页顶上那个随机端口，正常情况下这里会自动识别；
                        识别不到才需要手填。
                      </div>
                      <input
                        className="text-input"
                        style={{ width: 96, marginTop: 6 }}
                        value={linkPort || autoLinkPort}
                        placeholder="端口"
                        title="「无线调试」页顶上显示的端口（随机）；很多机型 adb tcpip 后固定 5555"
                        onChange={(e) => setLinkPort(e.target.value.replace(/[^\d]/g, ''))}
                      />
                    </details>
                  </>
                )}

                {pairStatus && (
                  <div className={`pair-status ${pairStatus.ok ? 'pair-status--ok' : 'pair-status--bad'}`}>
                    {pairStatus.text}
                  </div>
                )}
              </div>

              <div className="field">
                <div className="row between">
                  <label style={{ marginBottom: 0 }}>已发现的无线设备</label>
                  <button className="btn btn-ghost btn-sm" disabled={mdnsBusy} onClick={() => void refreshMdns()}>
                    <IconRefresh width={14} height={14} className={mdnsBusy ? 'spin' : undefined} />
                    {mdnsBusy ? '发现中…' : '刷新'}
                  </button>
                </div>

                {mdnsBroken && (
                  <div className="hint" style={{ marginTop: 6, color: 'var(--red)' }}>
                    当前 adb 不支持 mDNS 发现（{mdns?.message || '未知原因'}），
                    请用上面的「手动填写地址」，或切到「局域网扫描」
                  </div>
                )}

                {mdns?.ok && mdns.connects.length === 0 && (
                  <div className="hint" style={{ marginTop: 6 }}>
                    没发现正在广播的设备。手机需为 Android 11+ 并打开<b>无线调试</b>；
                    首次连接用上面的「使用配对码配对设备」。
                  </div>
                )}

                {mdns?.ok &&
                  mdns.connects.map((s) => {
                    const target = `${s.host}:${s.port}`
                    const connected = devices.some((d) => d.serial === target)
                    return (
                      <div key={target} className="connect-row">
                        <span className="connect-row-main">
                          <IconWifi width={14} height={14} /> {mdnsLabel(s.name, s.host)}
                          <span className="hint">{target}</span>
                          <span
                            className="connect-badge"
                            title={
                              s.kind === 'wireless'
                                ? '无线调试的随机端口（端口扫描扫不到，只有 mDNS 能发现）'
                                : '传统 adb tcpip（5555）'
                            }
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
              </div>
            </>
          )}

          {/* ================= 局域网扫描 ================= */}
          {activeTab === 'lan' && (
            <>
              <div className="field">
                <div className="row between">
                  <label style={{ marginBottom: 0 }}>扫描局域网 5555 端口</label>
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
                  <div className="hint" style={{ marginTop: 6, color: 'var(--red)' }}>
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
                        <div key={ip} className="connect-row">
                          <span className="connect-row-main">
                            <IconWifi width={14} height={14} /> {ip}:5555
                            {ip.startsWith('127.') && (
                              <span
                                className="connect-badge"
                                title="本机回环地址：来自端口转发 / 内网穿透 / 本机模拟器，不是局域网设备"
                              >
                                本机
                              </span>
                            )}
                          </span>
                          {connected ? (
                            <span className="hint" style={{ color: 'var(--green)' }}>
                              已连接
                            </span>
                          ) : (
                            <button
                              className="btn btn-ghost btn-sm"
                              disabled={busy}
                              onClick={() => void connectIp(ip)}
                            >
                              连接
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              <div className="field">
                <label>手动输入地址</label>
                <div className="row">
                  <input
                    className="text-input"
                    value={hostPort}
                    placeholder="例如 192.168.1.100:5555"
                    onChange={(e) => setHostPort(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void connect()}
                  />
                  <button className="btn btn-primary" disabled={busy} onClick={() => void connect()}>
                    <IconWifi width={16} height={16} /> 连接
                  </button>
                </div>
                <div className="hint">传统 adb tcpip（默认 5555）或已知端口时用；无线调试的随机端口请用「无线调试」页签。</div>
              </div>
            </>
          )}

          {/* ================= USB 转无线 ================= */}
          {activeTab === 'usb' && (
            <div className="field">
              <label>USB 设备切换为无线</label>
              {usbDevices.map((d) => (
                <div key={d.serial} className="connect-row">
                  <span className="connect-row-main">
                    <IconUsb width={14} height={14} /> {d.model || d.serial}
                  </span>
                  <button
                    className="btn btn-ghost btn-sm"
                    disabled={switching === d.serial}
                    onClick={() => void switchWireless(d.serial)}
                  >
                    {switching === d.serial ? '切换中…' : '切换无线'}
                  </button>
                </div>
              ))}
              <div className="hint" style={{ marginTop: 8 }}>
                切换后手机会在 5555 端口监听，回到「局域网扫描」里连接即可。
              </div>
            </div>
          )}

          {msg && <div className="hint connect-msg">{msg}</div>}
        </div>
      </div>
    </div>
  )
}
