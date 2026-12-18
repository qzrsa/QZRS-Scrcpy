import type { ScriptSchedule, ScriptScheduleInfo } from '@shared/types'

/**
 * 脚本定时启动。
 *
 * 两种模式：
 *   - interval：每隔 N 分钟（从**开启那一刻/应用启动那一刻**起算，不做整点对齐）。
 *     为什么不对齐：用户说"每 30 分钟跑一次"通常是指"从现在开始每 30 分钟"，
 *     对齐整点会让刚开启的用户干等最多一个周期。
 *   - daily：每天 HH:MM。今天这个点已过就排明天。
 *
 * 到点时如果没有任何会话在投屏 → 跳过并记一行日志，**不补跑**：
 * 补跑会让"错过 6 次"变成一次性连跑 6 遍，更容易出事。
 */

/** `HH:MM` → 当天的分钟数；不合法返回 null */
export function parseHHMM(s: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec((s || '').trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return h * 60 + min
}

/** 配置是否可用（模式相关字段合法） */
export function scheduleValid(s: ScriptSchedule): boolean {
  if (!s || !s.scriptId) return false
  if (s.mode === 'interval') {
    const n = Number(s.everyMinutes)
    return Number.isFinite(n) && n >= 1 && n <= 1440
  }
  if (s.mode === 'daily') return parseHHMM(s.at) !== null
  return false
}

/**
 * 算下一次该跑的时刻（epoch ms）。返回 null = 停用 / 配置不合法。
 *
 * `now` 用本地时区的 Date 计算 —— daily 是"用户手表上的 8 点"，不是 UTC 8 点。
 */
export function computeNextRun(s: ScriptSchedule, now: number = Date.now()): number | null {
  if (!s || !s.enabled) return null
  if (!scheduleValid(s)) return null
  if (s.mode === 'interval') {
    return now + Math.round(Number(s.everyMinutes)) * 60_000
  }
  const mins = parseHHMM(s.at)
  if (mins === null) return null
  const d = new Date(now)
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(mins / 60), mins % 60, 0, 0)
  // 留 1.5s 余量：正好等于 now 时算"已经过了"，排明天，避免同一分钟反复触发
  if (target.getTime() <= now + 1500) target.setDate(target.getDate() + 1)
  return target.getTime()
}

export interface ScriptSchedulerDeps {
  /** 读当前配置 */
  getSchedules: () => ScriptSchedule[]
  /** 到点了：return {ok,message}；message 会进日志 */
  runScript: (scriptId: string, serial: string) => { ok: boolean; message?: string }
  /** 当前正在投屏的设备 serial；'' = 没有会话 */
  activeSerial: () => string
  log: (line: string) => void
  /** 计时器注入（测试用） */
  now?: () => number
}

/** 计时器上限：setTimeout 超过 2^31-1 ms 会立刻触发，24 天以上要分段 */
const MAX_DELAY = 2 ** 31 - 1

export class ScriptScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null
  /** scriptId → 下一次触发时刻 */
  private nextAt = new Map<string, number>()
  /** scriptId → 上次排程时的配置指纹（用于判断 interval 参数有没有变） */
  private sigs = new Map<string, string>()
  private started = false

  private static sigOf(s: ScriptSchedule): string {
    return s.mode === 'interval'
      ? `interval:${Number(s.everyMinutes)}:${s.serial ?? ''}`
      : `daily:${s.at}:${s.serial ?? ''}`
  }

  constructor(private deps: ScriptSchedulerDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  start(): void {
    this.started = true
    this.reload()
  }

  stop(): void {
    this.started = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.nextAt.clear()
    this.sigs.clear()
  }

  /**
   * 重新读配置。已经排好的任务**尽量保留原定时刻**（参数没变就沿用），
   * 否则用户每改一次设置（哪怕是改别的字段），interval 任务都会被重置倒计时。
   */
  reload(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const now = this.now()
    const keep = new Map<string, number>()
    const nextSigs = new Map<string, string>()
    for (const s of this.deps.getSchedules()) {
      if (!s || !s.enabled || !scheduleValid(s)) continue
      const fresh = computeNextRun(s, now)
      const prev = this.nextAt.get(s.scriptId)
      const sig = ScriptScheduler.sigOf(s)
      // interval：只有在**配置没变**时才沿用旧时刻（免得用户改个别的设置就把倒计时清零）；
      // 改了间隔时长/目标设备则按新配置重算 —— 旧实现只认 mode==='interval' 就沿用，
      // 导致把「每 30 分钟」改成「每 5 分钟」要等旧的 30 分钟走完才生效。
      // daily：永远用新算的（改了 HH:MM 必须立刻生效）
      const at = s.mode === 'interval' && this.sigs.get(s.scriptId) === sig && prev !== undefined && prev > now ? prev : fresh
      if (at !== null) {
        keep.set(s.scriptId, at)
        nextSigs.set(s.scriptId, sig)
      }
    }
    this.nextAt = keep
    this.sigs = nextSigs
    this.arm()
  }

  /** 排到最早的下一跳 */
  private arm(): void {
    if (!this.started) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    let earliest: number | null = null
    for (const at of this.nextAt.values()) {
      if (earliest === null || at < earliest) earliest = at
    }
    if (earliest === null) return
    const delay = Math.max(0, Math.min(MAX_DELAY, earliest - this.now()))
    this.timer = setTimeout(() => this.tick(), delay)
    // 不要因为一个定时器把 Electron 主进程卡住退出
    const t = this.timer as unknown as { unref?: () => void }
    if (typeof t.unref === 'function') t.unref()
  }

  /** 到点：跑所有该跑的，然后重排 */
  tick(): void {
    if (!this.started) return
    const now = this.now()
    const due: ScriptSchedule[] = this.deps.getSchedules().filter((s) => {
      if (!s || !s.enabled || !scheduleValid(s)) return false
      const at = this.nextAt.get(s.scriptId)
      return at !== undefined && at <= now
    })
    for (const s of due) {
      this.deps.log(`[定时] 到点：${s.scriptId}`)
      this.nextAt.delete(s.scriptId)
      this.sigs.delete(s.scriptId)
      const serial = s.serial || this.deps.activeSerial()
      if (!serial) {
        this.deps.log('[定时] 当前没有正在投屏的设备，本次跳过（不补跑）')
      } else {
        try {
          const r = this.deps.runScript(s.scriptId, serial)
          if (!r.ok) this.deps.log(`[定时] 启动失败：${r.message || '未知原因'}`)
        } catch (err) {
          this.deps.log(`[定时] 启动异常：${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
    // 重排：due 的那些按新 now 重新算
    for (const s of due) {
      const next = computeNextRun(s, this.now())
      if (next !== null) {
        this.nextAt.set(s.scriptId, next)
        this.sigs.set(s.scriptId, ScriptScheduler.sigOf(s))
      }
    }
    // 兜底：配置里有但没排上的（新加的）
    for (const s of this.deps.getSchedules()) {
      if (!s || !s.enabled || !scheduleValid(s)) continue
      if (!this.nextAt.has(s.scriptId)) {
        const next = computeNextRun(s, this.now())
        if (next !== null) {
          this.nextAt.set(s.scriptId, next)
          this.sigs.set(s.scriptId, ScriptScheduler.sigOf(s))
        }
      }
    }
    this.arm()
  }

  /** UI 展示用：每条配置 + 下次运行时间 */
  status(): ScriptScheduleInfo[] {
    return this.deps.getSchedules().map((s) => ({
      ...s,
      scriptName: '',
      nextRunAt: s.enabled && scheduleValid(s) ? (this.nextAt.get(s.scriptId) ?? computeNextRun(s, this.now())) : null
    }))
  }
}
