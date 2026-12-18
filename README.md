# QZRS Scrcpy

一个现代、独立的 PC 端 Android 投屏与控制客户端。基于 Electron + React + TypeScript，**按 scrcpy 5.0.1 的开源协议规范独立实现了 PC 端**（未复用 scrcpy 客户端源码，设备端复用官方 scrcpy-server），UI 经过重新设计，支持多设备群控、键鼠操作、截屏录屏、剪贴板同步、按键映射、脚本自动化、文件传输与 ADB 终端。

> 工作链路：`adb push → adb forward → app_process 启动官方 scrcpy-server → 三路 socket（video/control）→ WebCodecs 解码 H.264`。

## 功能特性

| 分类 | 能力 |
|------|------|
| 投屏 | H.264/H.265 视频流，WebCodecs 硬件解码，低延迟镜像。设置里可开启「画面随窗口自适应缩放」（等比缩放 + 完整可见，窗口模式和全屏都生效、**画面不会被拉长或拉宽**；关闭则回到原行为：窗口模式按解码分辨率显示、全屏铺满整个窗口） |
| 音频 | 转发设备声音到电脑（opus，WebCodecs `AudioDecoder` + WebAudio 播放）。**默认开启**，需 Android 11+；选「系统输出」会同时静音设备外放 |
| 控制 | 鼠标点击/拖拽 = 触摸，右键 = 返回，中键 = 主页，滚轮 = 滑动，键盘 = 按键 |
| 群控 | 多设备同时连接，一键广播控制指令。**宫格视图**：多台设备画面并排铺开（`2×2`/自动分列），点某格聚焦它（键盘/手柄只作用于聚焦格），再点「宫格」退回单屏 |
| 手柄 | 工具栏「手柄模拟」把手柄当**虚拟 Xbox 360 手柄**投给手机（scrcpy UHID，设备端内核级注册，摇杆/扳机是真正的 axis 事件，不是按键注入）。状态变化才发报告，静止零流量；关掉即刻在手机上移除该设备 |
| 无线调试 | 「无线连接」面板按页签分成**无线调试 / 局域网扫描 / USB 转无线**三块，默认停在「无线调试」。顶部常驻**使用配对码配对设备**卡片（Android 11+）：手机一进入「使用配对码配对设备」弹窗，mDNS 就会广播 `_adb-tls-pairing._tcp`，面板 2.5s 内自动识别 IP 与配对端口，你只输 6 位配对码，点一次「配对并连接」即可；配对后要用的**连接端口**（无线调试页顶上那个随机端口）也从 `_adb-tls-connect._tcp` 自动取（同 IP 优先，手机有 LAN + VPN 两条路时按 mDNS 实例名里的 serial 认出是同一台手机），取不到才手填，失败原因翻译成人话（配对码失效 / 端口不通 / adb 太老）。**配对码是一次性的**：配对成功但没连上（典型是手机走 EasyTier/VPN，组播过不来、mDNS 查不到连接端口）时，面板会记住这台手机已配对，按钮变成「连接」并直接亮出「连接端口」输入框（照着手机「无线调试」页面顶部那行填 5 位端口），不会再拿旧配对码去重配报「配对码不对或已失效」；要重配点「重新配对」。另外 `adb connect` 失败时退出码也是 0，连接结果一律用「输出文案 + 设备表真实状态（state === device）」双确认，不会再出现「提示已连接、列表还是灰的」。如果端口填对了、TCP 也连到了手机，但手机在 TLS 握手时回了 `certificate_unknown`（adb 只报 `failed to connect to ...`，配对记录失效/对不上本机密钥），面板会直接提示去手机「无线调试 → 已配对的设备」取消配对后点「重新配对」，不再让人反复试端口；已配对时地址栏只显示 IP（不再显示配对弹窗那个一次性的配对端口）。配对卡里的**地址栏始终是可编辑的输入框**：自动识别只是把 IP 和配对端口填进去，不会锁成不可改的只读文本，也不会在 2.5s 轮询时覆盖你改过的值；改成别的手机 IP 后会出现「恢复自动识别」一键切回，已配对过的 IP 重开对话框仍会自动填上（方便手机走 VPN 时手动换 IP 直连） |
| 设备发现 | **mDNS 自动发现**（`adb mdns services`）：无线调试的设备会广播 `_adb-tls-connect._tcp`，端口是**随机的**（实测 38127），端口扫描永远扫不到、历史也记不住 —— 面板里直接列出并一键连接。另配局域网 5555 端口扫描：快扫（物理网卡 + 回环，~0.85s）/ 深度扫描（全部网卡网段 + 设置里手填的额外网段）。跨 VLAN、设备挂在另一台路由器下时，可在设置里填任意 CIDR 或单 IP（最多 4096 个地址）。历史 tcpip 设备启动时自动重连，且**会先裁剪重复地址**：同一 IP 只留 5555 端口、同一台机在 LAN 与虚拟网（VPN/EasyTier）各留一条时优先物理网段，避免对一串注定失败的地址逐个超时、也避免投屏绕虚拟网掉帧 |
| 屏幕 | 截屏、录屏（screenrecord）、旋转 |
| 剪贴板 | 双向同步 / 手动发送粘贴 |
| 按键映射 | 自定义键盘 → tap/swipe/keycode 映射，可视化录制 |
| 脚本自动化 | 用 JS 编写 tap/swipe/stick/text/key/wait/setClipboard/waitImage/findTemplates/findColor/getPixelColor/ocrText 动作序列自动执行；`findTemplates` 一次列出屏幕上**所有**相同目标（一排按钮/多个血条，按相似度排序并去重）；支持多指并行（`touchDown/tap/swipe/stick` 末参传 `id` 指定手指，可「按住开火+连跳」「按住摇杆+翻滚」）、**定时启动**（每隔 N 分钟 / 每天 HH:MM 到点自动跑，跳过与补跑策略明确）、循环重播（可选跑满 N 轮自动停）、脚本复制/导入/导出、运行日志落盘（`logs/scripts/`）、全局停止热键，以及**会话断线自动重连并重跑**（[脚本编写指南](docs/script-guide.md)）。`ocrText` 用本地 PaddleOCR 模型识别屏幕文字，模型按需下载、**不进安装包**。另有 **Python 脚本桥**：设置里开启后，外部 Python 脚本（仅标准库）可通过本地 HTTP 接口对当前投屏会话发送点按/滑动/按键/文本/截屏指令，并支持**多指并行触摸**（按住开火的同时点跳跃），与 JS 引擎共用同一条 scrcpy 控制链路（仅监听 127.0.0.1 + Token 鉴权，客户端库与示例在 `%APPDATA%\qzrs-scrcpy\data\bridge\`，[Python 桥文档](docs/python-bridge.md)） |
| 工具 | ADB Shell 终端、文件推送/拉取（设备文件管理器里可浏览/上传/下载/**新建文件夹**/**重命名**（行内改，回车即生效）/删除，支持**批量多选**后一次性移动/复制/删除，删除一律二次确认；**按文件名搜索**：输入即时过滤当前目录，回车再含子目录搜（`find`，上限 300 条，结果标出所在目录）；APK 后面带**安装**小按钮，一点装到手机，失败原因翻译成人话（签名冲突/空间不足/架构不匹配…））；**把文件直接拖进投屏画面 = 推到手机的 `/sdcard/Download`**（与官方 scrcpy 的拖放上传一致，支持多文件与文件夹，APK 也走这条路） |
| 设置 | 分辨率/码率/帧率、编码器、主题、常亮/触摸显示等 |

## 技术栈

- **Electron 44** + **electron-vite 5** + **Vite 7**
- **React 19** + **TypeScript 7**
- **WebCodecs `VideoDecoder`**（H.264 Annex-B → AVCC，avcC description）
- **WebCodecs `AudioDecoder`**（opus + `OpusHead` description）+ **WebAudio** 时间轴排程播放
- 协议层为独立实现（`src/main/session.ts`、`src/main/protocol.ts`、`src/renderer/src/decoder/h264.ts`），协议规范来自开源项目 [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy)

## 环境要求

- Windows 10/11（macOS / Linux 亦可运行，路径逻辑已跨平台）
- Node.js ≥ 20
- 本机 `adb`（已加入 PATH，或在设置中指定路径，或在 `C:\platform-tools\adb.exe`）
- Android 设备已开启「开发者选项 → USB 调试」

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 开发模式启动
npm run dev

# 3. 生产构建
npm run build
# 产物在 out/ 目录，可用 electron out/main/index.js 或打包工具运行

# 4. 打包两种产物（输出到 ../release/，含 adb / scrcpy / scrcpy-server）
npm run dist
#   安装版   QZRS Scrcpy Setup <version>.exe
#   绿色版   win-unpacked/（免安装目录）
```

> **不再提供便携版**（单文件 exe）。它在运行中无法替换自己，自更新对它天然不成立；
> 而安装版与绿色版目录结构相同，两者都能走同一套增量自动更新。

## 在 GitHub 上编译（免本地环境）

仓库内置了 GitHub Actions 工作流 [`.github/workflows/build.yml`](.github/workflows/build.yml)，
不用配本地 Node / 依赖，直接在网页上就能出包：

| 触发方式 | 行为 |
|----------|------|
| push 到 `main` | 自动类型检查 → 编译 → 打包两种产物 → 上传为可下载产物 |
| **Actions → Build → Run workflow**（手动） | 随时重编；可填「产物名后缀」（如本地序号 `011`） |
| 打 `v*` 标签（如 `git tag v1.0.0`） | 额外自动创建 GitHub Release 并附上全部产物 |

每次构建产出两种，按需取用：

| 产物 | 文件名 | 说明 |
|------|--------|------|
| **安装版** | `QZRS-Scrcpy-Setup-<编号>.exe` | 标准安装向导，可自选安装目录、自动建桌面/开始菜单快捷方式 |
| **绿色版** | `QZRS-Scrcpy-Green-<编号>.zip` | 免安装目录，解压即用 |

两者都支持**增量自动更新**（设置 → 软件更新）。另有 `update.json`（更新清单）与
`QZRS-Scrcpy-Delta-*.bin`（差量包，只在有上一版可作基准时生成），供客户端自动更新使用。

> **便携版（单文件 exe）已停止发布**：运行中无法替换自己，没法自更新。
> 装在 `Program Files` 等需要管理员权限的目录时也不能自更新 —— 安装时选用户目录或非系统盘即可。

编号沿用本地约定 `QZRS Scrcpy <8位日期><3位序号>`：手动触发时可自己填序号与本地对齐，
否则用 GitHub 的 run number 自动补零。

**拿到产物**：进入 `Actions` → 点开对应那次 run → 页面底部 `Artifacts` 里下载
`QZRS-Scrcpy-<编号>`，解压后即可使用（adb / scrcpy / scrcpy-server 均已随包附带，无需另装）。

打 `v*` 标签时，两种产物也会出现在仓库的 **Releases** 页面，可直接下载。

> 注①：绿色版 zip 解压后 `QZRS Scrcpy.exe` 直接在当前目录（压缩包是扁平结构），
> 建议先新建一个文件夹再解压。
>
> 注②：绿色版 zip 用连字符命名（`QZRS-Scrcpy-Green-...`）而不是空格，是因为 GitHub
> 会把 Release 资产名里的空格自动替换成点（`QZRS Scrcpy X.zip` → `QZRS.Scrcpy.X.zip`），
> 且该行为无法通过 action 覆盖。

## 连接设备

1. **USB 连接**：数据线连接手机，启动应用后侧栏会出现设备，点击「连接」。
2. **无线连接**：
   - 手机与电脑同一局域网，先在设置里获取设备 IP（`设置 → 关于 → 状态 → IP 地址`），或
   - 应用内「无线连接」面板：输入 `IP:端口` 一键切换设备到 TCP/IP 模式（`adb tcpip 5555`）。
   - **Android 11+ 走「无线调试」更省事**：面板「无线调试」页签会把 mDNS 广播的设备直接列出来点一下就连
     （端口随机，扫不到）；首次连接用页签顶部的「使用配对码配对设备」卡片 —— 手机一打开那个弹窗，
     配对地址和端口就自动识别好，只输 6 位配对码，点「配对并连接」；连上后对话框自动收起。
     如果手机走 VPN / EasyTier（如 `10.126.126.x`）连过来，组播过不了隧道，mDNS 查不到连接端口：
     配对成功后若连不上，面板会提示并把「连接端口」输入框亮出来 —— 按手机「设置 → 开发者选项 → 无线调试」
     页面最上面那行「IP 地址和端口」填 5 位端口再点「连接」即可（已配对的手机不用再输配对码）。
3. 默认测试设备：`192.168.11.111:5555`（Galaxy Z Fold5）。
4. **设备不在本机网段时**：`adb tcpip 5555` 的设备不发 mDNS 广播，只能靠端口扫描发现，
   而扫描范围来自本机网卡，跨 VLAN / 挂在另一台路由器下的设备永远扫不到。
   在 `设置 → 额外扫描网段` 里手填目标网段（`192.168.50` / `10.0.0.0/22` / `192.168.9.7` 单台设备均可，
   合计上限 4096 个地址），然后点「深度扫描」即可。

   为什么快扫不带它：快扫的价值就是 ~0.85 秒秒回，手填网段一旦没人响应会每次拖慢它。

## 协议验证（真机冒烟测试）

根目录 `smoke-test.mjs` 可脱离 GUI 直接对真机验证协议链路：

```bash
node smoke-test.mjs
```

通过时输出 `=== PROTOCOL OK ===`，包含设备名、编码器、分辨率与首帧信息。

### 协议关键约束（踩坑记录）

| 约束 | 说明 |
|------|------|
| **scid 必须 31 位** | 服务端 `Options.java` 用 `Integer.parseInt(hex, 16)`（有符号 32 位）解析，高位为 1 会溢出抛 `NumberFormatException`。客户端必须 `& 0x7FFFFFFF`。 |
| **需按序连 socket** | `DesktopConnection.open()` 按 video→audio→control 顺序阻塞 `accept()`，全部接受后才写设备名。顺序错了会死锁；**没开音频时服务端只 accept 两路**，这时不要多连一路。 |
| **连接顺序** | 先连 video（读 1 字节 dummy 确认存活）→ 若开音频则连 audio（**不读 dummy**，服务端只给第一路写）→ 再连 control → 之后才从 video 读 64 字节设备名。 |
| **音频流头只有 4 字节** | 音频流是 `[4B codecId][12B 帧头 + 负载]`，**没有**视频那 12 字节 session meta（音频不需要分辨率）。采样率/声道由服务端写死 48000/2。 |
| **音频禁用是正常路径** | Android < 11、采集失败或配置错误时，服务端不报错而是往音频流写 4 字节 `00000000`/`00000001`。客户端应只关音频，保持视频继续。 |
| **cleanup 默认 true** | 服务端退出时会自删 `scrcpy-server.jar`，客户端每次会话都需重新 push。 |
| **分辨率 1088 对齐** | 编码器输出高度会向上对齐到 16（如 1920×1088），渲染时裁掉底部多出的行。 |

## 项目结构

```
src/
├── main/            # 主进程：adb 封装、会话、IPC、协议编码、配置存储
│   ├── adb.ts       # adb 命令封装（push/forward/shell/screencap/record…）
│   ├── session.ts   # scrcpy 会话：推流、三路 socket、H.264 帧解析
│   ├── protocol.ts  # 控制消息编码（touch/scroll/keycode，BE 字节布局）
│   ├── ipc.ts       # IPC 通道与 AppManager
│   └── util.ts      # scid 生成、端口、adb/server 路径查找
├── preload/         # 安全桥接（contextBridge）
├── renderer/src/    # React 前端
│   ├── App.tsx      # 主布局
│   ├── components/  # 侧栏/工具栏/镜像/抽屉/各弹窗
│   ├── decoder/h264.ts  # WebCodecs H.264 解码器
│   ├── audio/player.ts  # WebCodecs opus 解码 + WebAudio 排程播放
│   ├── videoFit.ts  # 画布自适应尺寸计算（等比缩放 + 完整可见；设置项可关）
│   └── store.tsx    # 状态管理
└── shared/
    ├── types.ts     # 主/渲染进程共享类型
    └── subnet.ts    # 扫描网段/CIDR 解析（设置页预览与主进程扫描共用一套规则）
```

## 致谢

- [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy)（Apache-2.0）：本项目的设备端直接使用官方 `scrcpy-server`，PC 端协议实现也基于其公开的协议规范——没有这个优秀的开源项目就没有本项目。
- [adb（Android platform-tools）](https://developer.android.com/tools/adb)：设备连接与文件传输基础。

## License

MIT
