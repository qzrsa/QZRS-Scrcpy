/**
 * 模板匹配（waitImage / findTemplate 核心）：灰度 NCC，score 语义为 0..1（1 = 完全一致）。
 *
 * 小搜索空间全分辨率穷举；大空间走金字塔：
 *   半分辨率步长 3 粗扫 → 半分辨率步长 1 精修（消网格量化误差）→ 全分辨率精修。
 * 纯函数，输入是灰度像素数组。
 */

export interface GrayImage {
  /** 行优先灰度像素（0..255） */
  data: Uint8Array
  width: number
  height: number
}

/** RGBA → 灰度（BT.601 加权） */
export function toGray(rgba: Uint8Array, width: number, height: number): GrayImage {
  const out = new Uint8Array(width * height)
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    out[i] = (rgba[p] * 299 + rgba[p + 1] * 587 + rgba[p + 2] * 114) / 1000
  }
  return { data: out, width, height }
}

/** 2×2 盒滤波降采样（金字塔粗扫用） */
export function downsample2(src: GrayImage): GrayImage {
  const w = src.width >> 1
  const h = src.height >> 1
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    const r0 = (y * 2) * src.width
    const r1 = r0 + src.width
    for (let x = 0; x < w; x++) {
      const a = src.data[r0 + x * 2]
      const b = src.data[r0 + x * 2 + 1]
      const c = src.data[r1 + x * 2]
      const d = src.data[r1 + x * 2 + 1]
      out[y * w + x] = (a + b + c + d) >> 2
    }
  }
  return { data: out, width: w, height: h }
}

/**
 * 单候选位置的 NCC：对 (ox,oy) 起、按预生成采样点（模板内行列坐标）取点，
 * 一次循环累加 ΣS、ΣS²、Σ(T·S)，窗口统计与互相关项用同一批采样点，
 * 分母 = sqrt((ΣS²/n-μs²)·σt²)（μt/σt 为同批采样点的模板统计）。
 */
function nccSampled(
  screen: GrayImage,
  ox: number,
  oy: number,
  rows: Int32Array,
  cols: Int32Array,
  tVals: Float64Array,
  n: number,
  muT: number,
  sigmaT: number
): number {
  let s1 = 0
  let s2 = 0
  let st = 0
  const sw = screen.width
  for (let i = 0; i < n; i++) {
    const s = screen.data[(oy + rows[i]) * sw + ox + cols[i]]
    const t = tVals[i]
    s1 += s
    s2 += s * s
    st += s * t
  }
  const muS = s1 / n
  const varS = s2 / n - muS * muS
  if (varS < 1e-6) return 0 // 均匀色块区域无法定位
  const cov = st / n - muT * muS
  const denom = Math.sqrt(varS) * sigmaT
  if (denom < 1e-6) return 0
  return cov / denom
}

/** 预生成某抽样步长下的模板采样点（模板内行列坐标）与统计 */
function buildSampling(tpl: GrayImage, stride: number): { rows: Int32Array; cols: Int32Array; tVals: Float64Array; n: number; muT: number; sigmaT: number } {
  const rows: number[] = []
  const cols: number[] = []
  const vals: number[] = []
  for (let ty = 0; ty < tpl.height; ty += stride) {
    for (let tx = 0; tx < tpl.width; tx += stride) {
      rows.push(ty)
      cols.push(tx)
      vals.push(tpl.data[ty * tpl.width + tx])
    }
  }
  const n = vals.length
  let mu = 0
  for (const v of vals) mu += v
  mu /= n
  let vr = 0
  for (const v of vals) vr += (v - mu) * (v - mu)
  return {
    rows: Int32Array.from(rows),
    cols: Int32Array.from(cols),
    tVals: Float64Array.from(vals),
    n,
    muT: mu,
    sigmaT: Math.sqrt(Math.max(1e-6, vr / n))
  }
}

export interface MatchResult {
  /** 匹配中心点（大图坐标系） */
  x: number
  y: number
  /** 归一化相似度 0..1（1 = 逐像素完全一致） */
  score: number
}

/** 内部候选（坐标 = 左上角，坐标系随阶段而定） */
interface Peak {
  x: number
  y: number
  s: number
}

/**
 * 收一个候选进池子：与已有候选的距离（逐轴）都不超过 dist 时，只留分数高的那个。
 * 池子超过 cap 条时按分数裁掉尾巴（防止噪声图把池子撑爆）。
 */
function pushPeak(peaks: Peak[], x: number, y: number, s: number, dist: number, cap: number): void {
  for (let i = 0; i < peaks.length; i++) {
    if (Math.abs(peaks[i].x - x) <= dist && Math.abs(peaks[i].y - y) <= dist) {
      if (peaks[i].s >= s) return
      peaks.splice(i, 1)
      break
    }
  }
  peaks.push({ x, y, s })
  if (peaks.length > cap) {
    peaks.sort((a, b) => b.s - a.s)
    peaks.length = cap
  }
}

interface Sampling {
  rows: Int32Array
  cols: Int32Array
  tVals: Float64Array
  n: number
  muT: number
  sigmaT: number
}

/**
 * 按采样点预算生成采样网格：模板很大（400×300 这类）时按步长抽稀，
 * 否则半分辨率一级的耗时会被模板面积拖死。小模板（常见 100×80 以下）步长恒为 1。
 */
function sampledFor(tpl: GrayImage, budget: number): Sampling {
  const stride = Math.max(1, Math.round(Math.sqrt((tpl.width * tpl.height) / budget)))
  return buildSampling(tpl, stride)
}

/** 在 (x,y) 的 ±r 邻域（逐像素）里找该采样网格上的最高分；越界自动收缩 */
function refineAround(screen: GrayImage, x: number, y: number, r: number, smp: Sampling, tpl: GrayImage): Peak {
  const x0 = Math.max(0, x - r)
  const y0 = Math.max(0, y - r)
  const x1 = Math.min(screen.width - tpl.width, x + r)
  const y1 = Math.min(screen.height - tpl.height, y + r)
  let best = -2
  let bx = Math.min(Math.max(0, x), screen.width - tpl.width)
  let by = Math.min(Math.max(0, y), screen.height - tpl.height)
  for (let oy = y0; oy <= y1; oy++) {
    for (let ox = x0; ox <= x1; ox++) {
      const s = nccSampled(screen, ox, oy, smp.rows, smp.cols, smp.tVals, smp.n, smp.muT, smp.sigmaT)
      if (s > best) {
        best = s
        bx = ox
        by = oy
      }
    }
  }
  return { x: bx, y: by, s: best }
}

/**
 * 全分辨率穷举的成本预算（候选位置数 × 模板像素数），低于它不走金字塔。
 * 降采样对高频纹理会因相位错位而失真（盒滤波奇偶相位对不上），小图直接
 * 全扫既快又稳；真实截屏（1080×2400 + 100×80 模板 ≈ 18G 次）远超预算才走金字塔。
 */
const EXHAUSTIVE_OPS = 40_000_000

/**
 * 在 screen 里找 tpl 最相似的位置。
 * 返回 null = 尺寸不合法 / 模板过小 / 全图最佳相似度 < minScore。
 */
export function matchTemplate(screen: GrayImage, tpl: GrayImage, minScore: number): MatchResult | null {
  const all = matchTemplateMany(screen, tpl, minScore, 1)
  return all.length > 0 ? all[0] : null
}

/**
 * 找出**全部**（最多 maxResults 个）相似度 ≥ minScore 的位置，按分数从高到低。
 *
 * 用途：界面上有多个相同按钮（背包格子、一排关闭叉、多个敌人血条）时，
 * 单结果版只能给你"最像的那个"，用户没法知道还有几个、分别在哪。
 *
 * 去重规则（NMS）：两个候选的**中心**距离小于模板短边的一半就算同一个目标 ——
 * 同一目标的相邻几个像素会都超过阈值，不去重会返回一堆坐标几乎相同的点。
 * 所以 maxResults 是"不同目标数"，不是"超过阈值的像素数"。
 */
export function matchTemplateMany(
  screen: GrayImage,
  tpl: GrayImage,
  minScore: number,
  maxResults = 10
): MatchResult[] {
  if (tpl.width < 4 || tpl.height < 4) return []
  if (tpl.width > screen.width || tpl.height > screen.height) return []
  if (screen.width < 4 || screen.height < 4) return []
  const cap = Math.max(1, Math.min(200, Math.floor(maxResults)))
  const minDist = Math.max(4, Math.round(Math.min(tpl.width, tpl.height) / 2))
  // 扫阶段保留的候选要比最终上限宽一点：同一目标附近的几个采样点会各留一条，
  // 真正的去重放在最后（精扫之后坐标才准，此时才知道哪两条是同一个目标）。
  const scanCap = Math.max(24, cap * 6)

  const smp1 = buildSampling(tpl, 1)
  const ops = (screen.width - tpl.width + 1) * (screen.height - tpl.height + 1) * tpl.width * tpl.height

  // ---- 小搜索空间：全分辨率穷举（无降采样失真，最稳）----
  if (ops <= EXHAUSTIVE_OPS) {
    const peaks: Peak[] = []
    for (let oy = 0; oy <= screen.height - tpl.height; oy++) {
      for (let ox = 0; ox <= screen.width - tpl.width; ox++) {
        const s = nccSampled(screen, ox, oy, smp1.rows, smp1.cols, smp1.tVals, smp1.n, smp1.muT, smp1.sigmaT)
        // 先过阈值再进候选表：绝大多数位置都不够分，这样省掉池子的循环开销
        if (s >= minScore) pushPeak(peaks, ox, oy, s, minDist, scanCap)
      }
    }
    return finalize(peaks, tpl, minScore, cap)
  }

  // ---- 大搜索空间：金字塔 ----
  const sHalf = downsample2(screen)
  const tHalf = downsample2(tpl)
  if (tHalf.width < 4 || tHalf.height < 4 || tHalf.width > sHalf.width || tHalf.height > sHalf.height) {
    // 模板太小没法降采样 → 全分辨率步长 2 稀疏扫（模板极小，成本可控）
    const peaks: Peak[] = []
    for (let oy = 0; oy <= screen.height - tpl.height; oy += 2) {
      for (let ox = 0; ox <= screen.width - tpl.width; ox += 2) {
        const s = nccSampled(screen, ox, oy, smp1.rows, smp1.cols, smp1.tVals, smp1.n, smp1.muT, smp1.sigmaT)
        if (s >= minScore) pushPeak(peaks, ox, oy, s, minDist, scanCap)
      }
    }
    return finalize(peaks, tpl, minScore, cap)
  }

  /**
   * 粗扫阈值要比用户阈值宽不少：降采样本身损失细节，加上网格把候选量化到整格，
   * 真峰的分数会掉一大截（高频模板错开 1 个半像素能从 1.0 掉到 0.1）。
   * 假峰交给后面逐级精修筛掉，这里宁松勿紧。
   */
  const coarseMin = Math.max(0.2, minScore - 0.6)

  // ---- 金字塔各级（粗 → 细），每级都带自己的采样预算 ----
  const sQuart = downsample2(sHalf)
  const tQuart = downsample2(tHalf)
  const usable = (t: GrayImage, s: GrayImage, min: number): boolean =>
    t.width >= min && t.height >= min && t.width <= s.width && t.height <= s.height

  interface Level {
    /** 全分辨率 → 本级 的降采样倍数 */
    f: number
    s: GrayImage
    t: GrayImage
    smp: Sampling
  }
  const levels: Level[] = [{ f: 1, s: screen, t: tpl, smp: sampledFor(tpl, 8000) }]
  if (usable(tHalf, sHalf, 4)) levels.unshift({ f: 2, s: sHalf, t: tHalf, smp: sampledFor(tHalf, 1200) })
  if (usable(tQuart, sQuart, 6)) levels.unshift({ f: 4, s: sQuart, t: tQuart, smp: sampledFor(tQuart, 130) })

  /**
   * 选**在预算内能承受的最细一级**做逐像素粗扫：
   *   - 级越细，网格量化误差越小（1/4 级量化到 4 个全分辨率像素，1/2 级只到 2 个）；
   *   - 模板小时采样点也少，往往能负担 1/2 级甚至全分辨率，小模板因此受益；
   *   - 模板大时 1/2 级太贵，退到 1/4 级（4×4 盒滤波正好把相关面抹平）。
   * 关键是**级内必须逐像素**（步长 1）：带步长的粗扫会在两次采样之间"跨过"真峰，
   * 高频模板下 1 个网格错位就足以让分数从 1.0 掉到 0.1，真峰在登记阶段就没了。
   */
  const COARSE_OPS = 40_000_000
  let start = 0
  for (let i = levels.length - 1; i >= 0; i--) {
    const L = levels[i]
    const cost = (L.s.width - L.t.width + 1) * (L.s.height - L.t.height + 1) * L.smp.n
    if (cost <= COARSE_OPS) {
      start = i
      break
    }
  }

  // ---- 逐像素粗扫 ----
  const L0 = levels[start]
  let cands: Peak[] = []
  for (let oy = 0; oy <= L0.s.height - L0.t.height; oy++) {
    for (let ox = 0; ox <= L0.s.width - L0.t.width; ox++) {
      const s = nccSampled(L0.s, ox, oy, L0.smp.rows, L0.smp.cols, L0.smp.tVals, L0.smp.n, L0.smp.muT, L0.smp.sigmaT)
      // 坐标一律换算成全分辨率；本级相邻 2 个像素算同一个目标
      if (s >= coarseMin) pushPeak(cands, ox * L0.f, oy * L0.f, s, L0.f, scanCap)
    }
  }

  // ---- 逐级精修：每级窗口只需盖住"上一级 1 个像素 + 取整误差" ----
  for (let i = start + 1; i < levels.length; i++) {
    const L = levels[i]
    const ratio = levels[i - 1].f / L.f // 相邻两级倍数（2）
    const R = i === levels.length - 1 ? 3 : ratio + 2
    const next: Peak[] = []
    for (const c of cands) {
      const r = refineAround(L.s, Math.round(c.x / L.f), Math.round(c.y / L.f), R, L.smp, L.t)
      if (r.s < coarseMin) continue // 上一级里的假峰，换细一级就掉下去了
      pushPeak(next, r.x * L.f, r.y * L.f, r.s, minDist, scanCap)
    }
    cands = next
  }
  return finalize(cands, tpl, minScore, cap)
}

/** 候选 → 对外结果：按模板大小去重、过滤阈值、按分数降序、换算成中心坐标 */
function finalize(peaks: Peak[], tpl: GrayImage, minScore: number, cap: number): MatchResult[] {
  const hx = Math.floor(tpl.width / 2)
  const hy = Math.floor(tpl.height / 2)
  const minDist = Math.max(4, Math.round(Math.min(tpl.width, tpl.height) / 2))
  const sorted = peaks.filter((p) => p.s >= minScore).sort((a, b) => b.s - a.s)
  const kept: Peak[] = []
  for (const p of sorted) {
    if (kept.some((k) => Math.abs(k.x - p.x) <= minDist && Math.abs(k.y - p.y) <= minDist)) continue
    kept.push(p)
    if (kept.length >= cap) break
  }
  return kept.map((p) => ({ x: p.x + hx, y: p.y + hy, score: Math.max(0, Math.min(1, p.s)) }))
}

/** BGRA（Electron nativeImage.toBitmap 的字节序）→ RGBA */
export function bgraToRgba(bgra: Uint8Array): Uint8Array {
  const out = new Uint8Array(bgra.length)
  for (let i = 0; i < bgra.length; i += 4) {
    out[i] = bgra[i + 2]
    out[i + 1] = bgra[i + 1]
    out[i + 2] = bgra[i]
    out[i + 3] = bgra[i + 3]
  }
  return out
}
