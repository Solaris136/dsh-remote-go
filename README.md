# dsh-remote-go

在本地 DeepSeek Harness（DSH）里，用一条 SSH 打开服务器上的 DSH（类似 VS Code Remote-SSH）。侧边栏顶部的主机条在「本地」和各台远端之间切换，连上后远端界面整窗接管；远端运行时由插件自己准备的 Node + `npx` 拉起，版本与本机一致，数据留在远端用户自己的 `~/.dsh`。

**English** — Open a remote DSH from your local DSH over SSH: one host switcher, the remote UI in the whole window, a plugin-managed Node + npx runtime pinned to the local version, and data kept in the remote `~/.dsh`.

[![CI](https://github.com/Solaris136/dsh-remote-go/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Solaris136/dsh-remote-go/actions/workflows/ci.yml) [![CodeQL](https://github.com/Solaris136/dsh-remote-go/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/Solaris136/dsh-remote-go/actions/workflows/codeql.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![Node](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](#远端要求) [![DSH](https://img.shields.io/badge/dsh-%3E%3D0.4.0--rc.1%20%3C0.5.0-blueviolet.svg)](#远端要求)

## 它做什么

- **主机条**：本地页面和远端页面的侧边栏顶部各有一条。本地那条列出「本地」和所有远端主机，绿点表示已连接；远端页面那条只列出「本地」和当前主机。主机管理只有这一个入口（添加、编辑、诊断、重连、重启 / 关闭、删除），设置面板里不再重复一份。
- **整窗接管，切走不重载**：远端 DSH 的原版界面占满当前窗口——桌面端用 Chromium guest 铺满窗口，本地侧边栏让位；浏览器端（`dsh web`）用同源 iframe，由本机一条只转发已连接主机隧道的反向代理提供页面。每台主机的窗口保持热态，切回来不重新加载，断开或删除才释放。本地只负责连接与承载，不复制远端的会话、工作区或凭据。
- **连接过程可见**：首次连接在浮窗里完成：确认主机指纹、按需输入密码，下方按阶段打印 SSH → 探测 → 准备运行时 → 启动 → 隧道 → 校验的日志并自动跟随；失败时的错误与建议也留在这个窗口里。连上后窗口自动关闭并接管整窗。
- **远端运行时自管**：远端不需要预装 Node，也不用安装本插件。插件把 Node 装到 `~/.dsh/remote-go/node`，再用 `npx` 拉起 `@deepseek-ai/dsh@<本机版本>`（`--port 0`），所以两端版本恒等，不动系统 Node、不需要 root，也不干扰远端其他项目。
- **重启 / 关闭远端 DSH**：已连接的主机卡片上可以直接重启或关闭远端 DSH。重启复用当前 SSH 会话，不重新认证，换新端口与新 token；关闭先弹一句确认，然后停掉本连接管理的远端进程并断开（不自动重连，点「重连」得到全新实例）。「重启」和「重连」都会浮出这台主机的连接窗口，进度与连接日志都在那里。远端自己重启（例如在远端更新插件）时，探活确认后会自动重新接管。
- **远端已有实例时不再自作决定**：远端有一个仍在本插件 profile 上运行的 DSH、但接管探测没能在时限内确认它可用（典型是被 inotify 额度或 CPU 拖慢）时，连接会停下来让你选「接管它（放宽探测时限再试一次）」「杀掉它并重启」「取消」，并可记住这台主机的选择；不会再静默另起一个实例、把旧进程留成没人定位得到的孤儿。
- **弱网也能自己缓过来**：SSH keepalive 容忍约 60 秒的停顿；探活要连续三次失败才判定远端不可用；自动重连在快速退避预算用尽后继续每约 30 秒试一次、最长 10 分钟，连接窗口会显示「链路仍未恢复，N 秒后继续重试」；远端自重启的重挂若因网络问题失败，也会自动重拨，不用手动点「重连」。
- **孤儿实例清理与存活实例诊断**：远端注册表改为每实例一条 `run/instances/<pid>.json`（原子写入，新实例不会覆盖仍存活的旧记录），并记录 pid / port / token / startedAt / startTime / origin。主机卡片上的「清理孤儿实例」按 profile + `DSH_HOME` 比对注册表与 `/proc`/`ps`，逐条列出 pid、启动时间、端口、版本、CPU 与 RSS，勾选后显式终止；正在使用的实例、`alongside` 保留的实例、未带本插件 `DSH_REMOTE_GO_OWNED` 标记且不在注册表里的手工实例，以及 pid 已被复用的记录都不会被触碰。连接诊断新增「远端 DSH 存活实例」一项，显示同 profile + `DSH_HOME` 的存活计数与端口。
- **远端文件下载**：远端 Files 面板右键文件「下载」、右键文件夹「下载到本地」，Host 用同一条 SSH/SFTP 连接流式写入本地目录；不打包 ZIP、不限大小或数量，重名自动加 ` (2)`，保存位置限本机用户主目录。
- **远端端口映射**：每台主机可在高级选项里填写 `portMappings`（例如 `3080:18080, 5432`，即「远端端口[:Windows 本地端口]」，本地端口省略或写 0 会自动分配）。Host 复用同一条 SSH 连接把远端 `127.0.0.1:<remotePort>` 监听到 Windows `127.0.0.1:<localPort>`，连接期间保持、断开或失败时自动全部关闭、重连后自动恢复；映射监听失败会报 `port-map-failed` 并关闭已打开的映射，不会把半开的端口留给用户。主机卡片、`/state` 与连接日志都会显示当前生效的映射。
- **远端界面状态跨重连与重启保留**：每台主机的远端界面 `localStorage` 偏好（对话/侧栏宽度、工作区排序与分组、上次打开的会话等 `dsh.*` 键）按主机保存一份快照，断开重连、远端重启或 Windows DSH 重启后由 Web 载体在页面启动前、桌面载体在加载后恢复，不再回到新建会话页。UI 隧道的 Windows 本地端口也可在高级选项填写 `localPort`（默认 0：首次连接自动分配并记住），重连与本地 DSH 重启沿用同一端口；端口冲突时自动换一个并记住。不同主机、地址、启动 profile 或附着目标的状态相互隔离，删除主机时一并清理。
- **附着已有远端 DSH**：主机的「远端 DSH 来源」可选默认的「由本插件启动」，或附着到远端已运行的 DSH：填远端回环地址的 launch URL（如 `http://127.0.0.1:3080/?token=...`）或填远端日志路径（从日志末行读取 `dsh web: http://127.0.0.1:<port>/?token=...`），或选择「远端命令」并填写一条远端 shell 命令（例如 `dsh_web url --json` 或 `dsh_web url`；stdout 优先解析 `{ ok, url }` JSON 行，否则取最后一个回环 http(s) 地址）。附着模式跳过受管 Node/npx 安装与启动/冲突流程，连接时不启动、不停止远端进程；命令模式在每次连接、断线重连与重启后都会重新执行该命令获取最新 URL 并刷新 token。还可选填远端 `restartCommand` / `stopCommand`（例如 `dsh_web restart` / `dsh_web stop`），此时卡片上的「重启」「关闭远端 DSH」改为经 SSH 执行这些命令，重启成功后重新解析地址并重建隧道、不另起实例，关闭成功后清理本地隧道并清除已保存的 attach token；token 只写入 DSH 凭据存储（或仅本次内存），不写入主机配置、不进日志、不回传 Client；同一套隧道/同源代理与 Host/Origin 检查照常生效。受管启动的远端 web 端口也可通过高级选项 `remotePort` 指定（默认 0 随机）。
- **快捷键、通知与声音跟随焦点侧**：切换到某台远端主机后，键盘焦点与音频归属都交给该远端页面：桌面端主进程捕获的快捷键（搜索 `Ctrl+K`、新建 `Ctrl+N`、侧栏 `Ctrl+B`、设置 `Ctrl+,`、终端 `Ctrl+\`` 等）会按 DSH Web 端的 `web:windows` 绑定映射后交给远端处理（例如 `Ctrl+K → Ctrl+Alt+K`）；远端 Web Notification 仍由 Windows 本机发送一次系统 Toast，本地 DSH 通知正常不受影响。远端页面播放的音频/提示音只在远端聚焦时出声，切回本地、打开本地对话框或切到另一台主机时暂停/挂起并静音远端声音，回到远端时恢复；本地 DSH 的声音不被拦截。
- **Windows 侧接管外链与系统通知**：Windows 桌面端整窗接管远端 DSH 时保留上游默认 caption 机制——有标题栏带时 guest 让出标题栏那一条（`data-windows-titlebar` + `--dsh-windows-titlebar-height`，全屏 `data-fullscreen`），接管层占满窗口并补回标题栏拖拽条与本地菜单跟随，远端页面按 DSH 自己的默认顶栏布局渲染（不再额外固定/抬升 header、视图标签与顶栏工具区，插件页面滚动不被改写），主机切换条仍显示在远端左侧栏顶部。远端页面里的 HTTP(S) 外链交给 Windows 默认浏览器打开（同源路由、修饰键点击、下载控件与登录空白弹窗不拦），Web Notification 由 Windows 本机发送系统 Toast；非 Windows Host 或系统 Toast 不可用时优雅拒绝通知，页面其余功能不受影响。
- **给本地 AI 会话用主机**：注册两个只读模型工具——`remote_hosts_list`（清单、连接状态、SSH 用户与端口）与 `remote_host_report`（单台主机的十一项体检 + 连接日志）。两个工具默认隐藏，只注入解锁入口 `remote_tools`；调用后按会话解锁并在下一步可用。返回值不含密码、token、指纹原文或私钥路径。

### 与 DSH 原生执行主机的关系

DSH 0.4 的官方 **执行主机** bundle（`@deepseek-ai/dsh-client-ui-exec-host`，随附 profile 默认关闭）包含 `dsh-exec-host-ssh` 与 `dsh-exec-host-ssh-config`：它发现 `~/.ssh/config` 里的具体别名，让**本地会话**经 OpenSSH 在远端执行 read/write/edit/bash/glob/grep/skill 并传输文件，文件树、终端和 diff 仍留在本机。0.5.0 因此移除了插件自己的 `remote_exec` 与写模式开关。只需要“本地 AI 用远端机器”时，直接启用这个 bundle 即可；本插件做的是另一件事：把**远端整套 DSH** 打开在窗口里，远端的插件、会话、凭据与终端都属于远端。剩下的 `remote_hosts_list` / `remote_host_report` 只读插件自己管理的主机与连接状态。

## 安装

```bash
dsh plugin --profile web add dsh-remote-go
```

也可以在 **Settings → Plugins** 里从插件市场安装（已收录）；装完刷新页面，侧边栏顶部出现主机条。

## 上手

1. 点主机条 →「添加主机」，填 SSH 地址或 `~/.ssh/config` 别名；选私钥（默认 `~/.ssh/id_rsa`）或密码（默认保存，之后自动复用），可选跳板机。存活策略与指纹策略在「高级选项」里。
2. 点「连接」，首次连接确认主机指纹；插件探测远端、准备 Node、用 `npx` 启动远端 DSH，进度与日志都在连接窗口里。
3. 连上后自动整窗接管。点主机条里的「本地」回去，点已连接的主机再切回来，不重新加载。
4. 「管理界面」里编辑、诊断、重连、重启 / 关闭远端 DSH、删除主机；设置里调 SSH 默认值、自动重连、探活、指纹策略、保存访问令牌、语言、日志级别和远端 `profile`。
5. 悬停已连接的主机点「断开」，只断那一台；远端是否继续运行、关掉本地窗口后是否停止，都由该主机的存活策略决定（默认保留）。

## 远端要求

| 项目 | 要求 |
|---|---|
| 远端系统 | 仅 Linux；Windows / macOS 远端暂不支持 |
| 网络 | 能访问 nodejs.org（或 npmmirror.com）与 npm registry |
| 磁盘 | 约 400 MB 可用空间 |
| 命令 | `curl` 或 `wget`（下载 Node、探活界面） |
| 运行时 | glibc ≥ 2.28；musl（如 Alpine）会明确失败 |
| 本机 | DSH `>=0.4.0-rc.1 <0.5.0`（0.4.0-rc.1 起、0.5.0 前）、Node ≥ 24 |

- 首次连接把 Node 解压到 `~/.dsh/remote-go/node`，并把 `@deepseek-ai/dsh@<本机版本>` 装进远端 npx 缓存，之后走缓存；本机版本必须已发布到 npm。
- 托管 Node 默认 `auto`：按本机 DSH 的 `engines.node` 解析 semver 范围（支持 `||`、`>= > <= < ^ ~ =`、空格 AND、`*`、`latest`），优先复用已安装且满足范围的最高版本；否则优先安装最新预置版本（当前 26.15.1，仅当范围允许），安装或解析失败时回退到已安装且满足范围的版本（例如 24.22.3）。设置 `bootstrap.nodeVersion`（或插件配置中的同名路径）可显式锁定版本，如 `24.22.3`；`auto` / `latest` 或非法值按自动选择，旧配置缺少该字段时默认 `auto`。
- 远端 `~/.dsh` 就是该用户自己的 DSH 主目录，插件不复制、不隔离；插件自己的文件固定在 `~/.dsh/remote-go/`（日志、run registry、托管 Node、下载暂存）。`profile` 默认 `web`，可在设置里改。

## 安全

- 远端界面只绑 `127.0.0.1`，经 SSH 隧道访问；本地不监听公网。浏览器端的同源代理只服务已连接主机的回环隧道、只接受同源请求，远端 cookie 存在 Host 的 per-host jar 里，不交给浏览器。
- SSH 密码与 launch token 默认保存到 DSH 凭据存储（不写插件文件，不进客户端存储），之后包括 DSH 重启后的连接都会自动复用；取消「记住密码」则只用于本次连接并清除已有记录，删除主机或改用密钥认证时也会清除。附着模式 launch URL 中的 token 同样只保存在 DSH 凭据存储（取消附着或删除主机时清除），主机配置中剥离 token 查询参数，日志与状态帧永不回显 token。密码框本身仍按需弹出：已保存的密码由 Host 尝试，只有认证失败才会再问。主机指纹首次确认，变化会强提示。
- 本地 HTTP API 与同源代理只挂在本机 DSH Web 服务上，由 DSH 的**路由级鉴权**先做 Host/Origin 来源检查与浏览器会话认证；`/health` 是唯一的匿名路由，仍过来源检查。
- 诊断导出默认脱敏（token、密码、私钥、家目录）。

## 已知限制

- 远端仅支持 Linux；Node 与 npm 包都要在线下载，没有离线包，也没有系统 Node 兜底。
- 远端界面只能整窗接管，同一时间只显示一台远端；页面经 `file://` 加载且没有桌面桥时无法呈现。
- 不修改远端 DSH 的配置、插件、凭据与会话，也不迁移旧状态目录；远端已有手工启动的 DSH 时，连接会暂停并让你选择停止它、保留它另起一个，或取消。附着模式（url / log）不会停止或重启远端实例，未配置 `restartCommand` / `stopCommand` 时不提供重启/关闭远端按钮；命令模式（command）同样不启动或停止实例，只有显式配置管理命令后才通过该命令重启/关闭。
- 主机管理（增删改、连接、断开）仍只在界面里；只读模型工具只覆盖插件自己的主机清单与连接诊断，在远端执行命令或编辑文件请启用 DSH 0.4 的官方执行主机 bundle（`@deepseek-ai/dsh-client-ui-exec-host`）。
- 浏览器端依赖远端页面使用相对路径；第三方插件硬编码根路径资源时，可能只在桌面端完整可用。
- 刷新本地页面后需要重新点主机条接管（远端任务不受影响）；改 Host 代码要重启本地 DSH，Client 半端随页面刷新加载。
- 系统 Toast 目前只支持 Windows Host；点击 Toast 通过 `dsh://open` 调起并聚焦本地 DSH，不会直接切到发出通知的那台远端主机或会话。通知只展示远端页面传入的标题/正文/标签（已限长并清理控制字符）。
- 快捷键映射依赖 DSH 桌面壳的 `dshDesktop.keyboard` preload 桥与 `webview` 焦点归属检查；没有该桥的旧桌面壳只能转发宿主窗口自己收到的快捷键。映射表按 DSH 默认 `desktop:* → web:*` 绑定维护，用户自定义且两侧不一致的桌面快捷键只能原样转发，`Ctrl+Tab` 不是当前 DSH 的默认绑定。浏览器载体没有静音整个 iframe 的能力，若远端页面在能力桥注入前已创建 AudioContext 且之后不再创建/连接任何节点，则无法枚举并暂停该上下文。

## 开发

需要 Node ≥ 24、pnpm ≥ 11。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run verify   # 构建 + 规范 + 格式 + 语法 + 打包 + 覆盖率 + 单测 + 集成
```

源码是 TypeScript（`index.ts`、`src/**/*.ts`；浏览器半端是 `client/src/**`）：`pnpm build` 把它们编译/打包到
`dist/`（`dist/index.js`、`dist/client.js`、`dist/src/**/*.js`）；根目录的 `index.js` 是手写的一行 shim，
再导出 `dist/index.js`（DSH 对链接式安装直接打开 `<plugin>/index.js`），`package.json` 的 `exports` 与它一致，
所以仓库根目录不产生任何产物副本，发布也不需要根目录复制（没有 `prepack`/`postpack` 的 stage/unstage）。
`dist/` **不进版本库**。`pnpm test` / `pnpm run gate` / `pnpm run verify` 都会先自动构建，`pnpm pack` 由 `prepack`
构建并校验后再打包，所以克隆后不需要手工 `pnpm build`。

| 脚本 | 作用 |
|---|---|
| `pnpm run build` | 清理并重建 `dist/`（锁定的 tsc 编译 Host 半端 + `scripts/build-client.mjs` 生成 `dist/client.js`；`pnpm build` 之外不要手改产物） |
| `pnpm run test:unit` | 单元测试（不需要网络 / SSH） |
| `pnpm run test:integration:local` | 无外部依赖集成：模拟远端、重启、关闭远端 |
| `pnpm run test:integration:external` | 需 DSH harness / 浏览器的集成 |
| `pnpm run sim:remote` | 本机模拟远端主机自检（探针 → 隧道 → HTTP 200） |

本地调试也可以直接安装仓库目录：

```bash
dsh plugin --profile web add /absolute/path/to/dsh-remote-go
```

PR 门禁跑 `pnpm run gate` + 两组集成 + CodeQL；发布流程见 [docs/publish.md](docs/publish.md)。

## 文档

设计 [docs/design.md](docs/design.md) · 代码地图 [docs/implementation.md](docs/implementation.md) · API 契约 [docs/api.md](docs/api.md) · 发布 [docs/publish.md](docs/publish.md) · 远端测试环境 [e2e/remote/README.md](e2e/remote/README.md) · 变更记录 [CHANGELOG.md](CHANGELOG.md)

## License

[MIT](LICENSE) © dsh-remote-go contributors
