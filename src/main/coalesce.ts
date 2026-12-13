/**
 * 「同一时刻只跑一次 + 请求合并」的执行器（设备表刷新用）。
 *
 * 背景：`adb devices -l` 的刷新有十几个并发触发点（track-devices 推送、启动时的
 * 自动重连、`devices:list` / `devices:refresh`、各种操作后的刷新）。之前每个调用
 * 各自 await 一次，响应**可能乱序回来**：一条「connect 之前发出、connect 之后才返回」
 * 的旧结果会把新结果覆盖掉，`lastDevicesJson` 也跟着变回旧值；而 adb 之后不会再推
 * 变更事件（设备其实早已连上），UI 就**永久停在离线**，直到用户手动点一下刷新/重连。
 *
 * 本类保证：
 *   1. 同一时刻只有一次 `run()` 在跑（不会有两个 adb 进程的响应互相覆盖）；
 *   2. run 期间到来的请求合并成「跑完再补一轮」，最多补 `maxRounds` 轮
 *      （避免 track-devices 高频推送时无限自转）；
 *   3. 每个 `request()` 都会 resolve，且拿到的是**某次真实 run** 的结果
 *      （绝不会是构造时的初始值，也不会因为 run 抛错而挂住）；
 *   4. `run()` 抛错时保留上一次成功的结果，不让调用方拿到空值。
 *
 * 纯逻辑、不碰 I/O —— 便于单测（见 `.workbuddy/scripts/verify-device-refresh.cjs`）。
 */
export class CoalescingRunner<T> {
  private busy = false
  private dirty = false
  private waiters: ((value: T) => void)[] = []
  private last: T

  constructor(
    private readonly run: () => Promise<T>,
    initial: T,
    private readonly maxRounds = 2
  ) {
    this.last = initial
  }

  /** 最近一次成功的结果（从未成功过则为构造时的初始值） */
  get current(): T {
    return this.last
  }

  /** 请求一次刷新；已有刷新在跑时不会另起一次，而是跟着下一轮一起更新 */
  request(): Promise<T> {
    return new Promise<T>((resolve) => {
      this.waiters.push(resolve)
      this.dirty = true
      void this.drain()
    })
  }

  private async drain(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      for (let round = 0; round < this.maxRounds; round++) {
        if (!this.dirty || this.waiters.length === 0) break
        this.dirty = false
        const waiters = this.waiters
        this.waiters = []
        try {
          this.last = await this.run()
        } catch {
          /* 保留上一次成功结果：轮询类刷新失败不该把 UI 清空 */
        }
        for (const w of waiters) w(this.last)
      }
    } finally {
      this.busy = false
      // 补的轮次都跑完还有人在等（极端高频）：用当前结果收尾，绝不让请求悬着
      if (this.waiters.length > 0) {
        const rest = this.waiters
        this.waiters = []
        for (const w of rest) w(this.last)
      }
    }
  }
}
