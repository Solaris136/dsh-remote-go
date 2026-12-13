# dsh-remote-go 实现
> 面向维护者：模块划分、连接管线、数据与测试。产品设计见 [design.md](design.md)，协议见 [api.md](api.md)。本文只引用**符号名**，不引用行号。

## 1. 仓库结构
```text
dsh-remote-go
├─ index.js                  loader 入口（手写 shim：再导出 dist/index.js）
├─ dist/                    构建产物（`pnpm build` 生成，不进版本库；package.json 的 exports 指向这里）
│  ├─ index.js              包入口：再导出 dist/src/index.js
│  ├─ client.js             浏览器半端 bundle（单文件，window.__ModuleLoader__ 注册）
│  └─ src/**/*.js           Host 半端模块（由 src/**/*.ts 编译）
├─ cordis.patch.yml         bundle 的 profile patch
├─ vendor/                  ssh2 的单文件 bundle（运行时零依赖；js-yaml 只是 devDependency）
├─ package.json             dsh.bundle.patch + dsh.client（web / immediately / inject）
├─ src/
│  ├─ index.ts              Host 插件入口：挂 API 与同源远端代理、注册模型工具、初始化 service、探测本机版本
│  ├─ tools.ts              模型工具注册：只读的 remote_hosts_list + 按需解锁入口 remote_tools
│  ├─ tools-report.ts       remote_host_report：diagnose 十项体检 + 连接日志（白名单投影）
│  ├─ tools-exec.ts         remote_exec：复用活连接的远端命令（读模式允许列表、写模式配置开关）
│  ├─ tool-shared.ts        三个工具共用的投影、脱敏与错误词汇（唯一出口）
│  ├─ admission.ts          DSH 准入装配：把 `ctx.get('connection').requestRejection` 变成每请求闸门
│  ├─ api.ts                本地 HTTP 路由与准入（契约实现；SSE 转发给 events.ts）
│  ├─ events.ts             两条 SSE 通道：状态订阅者、日志订阅者与游标重放、上限与心跳
│  ├─ request-trust.ts      本地 API 与同源代理共用的 Host/Origin 栅栏（单一实现）
│  ├─ proxy/                浏览器半端的同源远端代理（前缀 HTTP + 每主机 WebSocket + cookie jar）
│  ├─ service.ts            公共 facade：装配 ctx（依赖 + 可变状态）并委托给下面 6 个协作者
│  ├─ connect/              连接管线：目标解析 → transport → probe → 托管 Node → 启动/收养（含「存活但没接管成功」的提问）→ 隧道 → 校验；本地重启与远端重挂也在这里
│  ├─ host-registry.ts      主机 CRUD、设置、快照、key-file 浏览与 ssh 别名发现
│  ├─ host-lifecycle.ts     重连（快速 + 弱网慢速两段）/空闲计时器、轻量心跳与「连续三次失败」确认、一次性动作令牌、唯一 teardown 路径、shutdown
│  ├─ connect-progress.ts   日志环、日志通道的合帧入口（150ms）、进度码与 npx 行解析
│  ├─ prompts.ts            指纹确认与远端实例决定（手工 DSH 冲突 / 接管或杀掉重启）的用户 rendezvous
│  ├─ host-runtime.ts       每主机 runtime 对象的唯一形状（建/用分开）
│  ├─ host-view.ts          每主机对客户端的只读视图（HostView 投影）
│  ├─ runtime/              会话状态机：`events.ts`（31 个事件与只读 `EventScope`）、`rules.ts`（每事件一条 guard/apply/effects 规则表与纯辅助）、`fsm.ts`（`transition()` 引擎、`SessionState`/拒绝类型与 `writeBack`）
│  ├─ connect-log.ts        连接日志：每次连接的重置与边界行、失败分解、环形缓冲下限、日志尾与可见状态
│  ├─ diagnostics.ts        10 项诊断检查表（只读投影，不新建连接）
│  ├─ ssh.ts                ssh2 封装：指纹策略、认证回退、exec、forwardOut
│  ├─ ssh-config.ts         ~/.ssh/config 解析与别名发现
│  ├─ known-hosts.ts        known_hosts 只读解析 + OpenSSH SHA256 指纹
│  ├─ local-ssh.ts          读取本机 ~/.ssh 材料（只读）
│  ├─ probe.ts              远端环境探测（单条 POSIX sh，key<TAB>value）
│  ├─ bootstrap.ts          npx 预检：环境判定、固定命令模板、版本回读
│  ├─ node-runtime.ts       托管 Node：engines.node 下限解析、下载校验、安装/复用
│  ├─ remote-web/           远端 dsh web 启动/停止/收养、启动脚本与 URL 解析、重挂时的状态重读与 run registry 重写
│  ├─ remote-proc.ts        进程扫描、foreign DSH、探活与 token 交换、监听端口与端口归属 pid
│  ├─ remote-path.ts        远端绝对路径校验/命名、本地文件名清洗
│  ├─ remote-files.ts       远端路径校验、单文件/文件夹下载入口
│  ├─ local-download.ts     本机落盘：唯一文件/目录、流式写入、重名自动改名
│  ├─ download-jobs.ts      Host 侧下载任务：准备、进度节流、TTL/取消/容量上限
│  ├─ tunnel.ts             本地回环 TCP ↔ SSH forwardOut
│  ├─ store.ts              hosts/settings/secrets 持久化与内存缓存
│  ├─ atomic-json.ts        原子 JSON 写（tmp + wx + fsync + rename 重试）
│  ├─ settings.ts           设置与主机条目的默认值/校验/清洗
│  ├─ secrets.ts            DSH 凭据存储适配（`<owner>/<id>` 记录键；密码不落 hosts.json）
│  ├─ layout.ts             远端目录布局（~/.dsh 与插件状态目录）
│  ├─ version.ts            版本解析/比较/Node 门槛
│  ├─ local-version.ts      本机 DSH 版本探测（env → clientModules → package.json）
│  ├─ errors.ts             分类错误（中英双语、下一步、技术细节）
│  ├─ redact.ts             诊断脱敏
│  ├─ key-files.ts          用户主目录内的私钥文件浏览
│  ├─ constants.ts          默认值/常量
│  └─ util.ts               通用工具（时间、延迟、日志级别、文本）
├─ locale/{zh,en}.json      插件市场显示元数据
├─ test/unit/               node:test 单元测试
├─ test/integration/        模拟远端集成 + 浏览器/桌面验收
├─ test/helpers/            共享测试工具（source-scan 等）
├─ e2e/sim/                 本机模拟远端主机（真实 SSH + HTTP stub）
├─ e2e/remote/              真实主机验收说明（无自举脚本）
└─ scripts/                 仓库规范 / 构建 / 打包 / 语法检查
```

`src/`、`index.ts`、`client/src/` 是唯一的手写源码（TypeScript）。`pnpm build` 先用锁定的 `tsc` 把
`index.ts` / `src/**/*.ts` 编译到 `dist/`，再由 `scripts/build-client.mjs` 生成 `dist/client.js`；
客户端样式表是一个 `const CSS = ` 模板字面量，放在 `client/template.js` 的 bundle 标记之前（与拼进来的
模块同处 factory 作用域，`lib.dom` 不再把它看成全局 `CSS`），`client/src/styles.ts` 只保留读取它的
`PanelStyleSheet()`；
根目录的 `index.js` 是一行再导出 `dist/index.js` 的 shim（DSH 链接式安装直接打开 `<plugin>/index.js`，
不走 exports）；`package.json` 的 `exports` 与它一致，所以链接式安装与 npm 安装加载的是同一份构建产物。
仓库根目录不产生 `index.js` / `client.js` / `src/**/*.js` 副本，发布也不需要 `prepack`/`postpack` 的
stage/unstage 步骤；`dist/` 已被 `.gitignore` 忽略。`pnpm test` / `gate` / `verify` 会先构建，测试直接用
`node --test test/unit/*.test.ts` 跑 TypeScript 源码。

依赖方向单向：`index → service`；`service` 建好 `ctx` 后委托 `host-registry` / `connect/` / `host-lifecycle` / `connect-progress` / `prompts`。`connect/ → host-lifecycle / prompts / connect-progress`，`host-lifecycle` 不依赖 pipeline（重连由 pipeline 发起），`prompts`/`connect-progress` 是叶子；低层模块不反向依赖 `service`，`api.ts` 只依赖 `service` 的公开方法与 `errors`/`util`（Host/Origin 栅栏与同源代理共用 `request-trust.ts`，不复制实现）。`host-runtime.ts` 是 runtime 形状的唯一来源，`host-view.ts` 是 `HostView` 的唯一投影，日志尾长度与可见状态由 `connect-log.ts` 决定；三者都不做 I/O，新增字段或视图只改一处。

`src/runtime/` 是状态机的两半：`rules.ts` 持有 `Record<EventType, Rule>` 规则表（31 个事件的 guard/apply/effects）与 `move`/`epochAfter`/`progressOf` 等纯辅助，`fsm.ts` 是 `transition()` 引擎、`SessionState`/`RefusalReason` 类型、`stillWanted`/`isActivityCurrent` 与 `writeBack`。两个文件都在 600 行以内，所以 P7 的 `scripts/architecture-budget.json` 不再有 `fileLength` 例外（表在 `runtime/rules.ts`，引擎在 `runtime/fsm.ts`）。

## 2. Host 入口与装配
`src/index.ts#apply(ctx, config)`：解析 `$DSH_HOME` 与插件状态目录 → `HostStore` → `SecretStore`（没有 `credentials` 服务时降级为仅内存）→ `RemoteGoService`（注入 store/home/logger/secrets/本地版本/指纹确认超时）→ 组装准入函数 `admit` → `createApi({ service, getOrigin, admit, logger, diagnostics })` 在 `ctx.effect` 内挂到 `webServer` 的 `/dsh-remote-go/api` 前缀 → `createRemoteProxy({ webServer, getOrigin, admit, resolveHost: service.webViewTarget })` 挂到 `/dsh-remote-go/remote/` 前缀，并在 service 的每次 `state` 上 `proxy.sync(service.hostIds())`（保持每主机一条升级路由）→ 异步 `service.init()` + `detectLocalVersion`/`detectLocalEnginesNode`（读不到版本记 warn）→ 卸载时 `api.dispose()`、`proxy.dispose()`、`service.shutdown()`、注销两条路由。

`admit = createAdmission(ctx, logger)`（`admission.js`）是**两条路由唯一的准入入口**：`ctx.get('connection')?.requestRejection(req)`，返回内核的拒绝状态（401 浏览器会话未认证/失效，403 Host 或 Origin 不通过）或 `undefined` 表示放行。三条约束固定在这里，不在 `api.js`/`proxy/` 里各写一份：

- **`connection` 是 optional，且必须用 `ctx.get` 读**。Cordis 对插件 fiber 未 inject 的服务直接 `ctx.connection` 会抛错（`cannot get property "connection" without inject`），旧内核也可能没有这个服务；`ctx.get('connection')` 与 `SecretStore` 读 `credentials` 走同一条路径。服务缺失时 `admit` 返回 `undefined`，API 回落到 `x-dsh-remote-go` 标识头 + 同源栅栏，代理回落到 Host/Origin 栅栏——插件在旧内核上仍可用，不会因为准入不可用而全站 403。
- **服务存在时每条请求先过准入，再进路由分发**。HTTP 侧拒绝时直接回该状态 + `{ ok:false, error:ErrorView }`；升级侧拒绝时回 `HTTP/1.1 <code>` 后关闭 socket（升级错误只能写在 socket 上）。
- **准入抛错按拒绝处理**（回 500 + `internal`，不落到 `invalid-input`），绝不因为检查本身失败而放行；`ctx.get` 本身抛错则只记 warn 并按「服务缺失」降级（那次读取无法判断请求本身）。三条分支由 `admit` 的单测覆盖。

`/health` 是唯一豁免：它是契约里的存活探针、不返回状态数据，因此不要求浏览器会话，但仍过 Host/Origin 栅栏（见 [api.md](api.md)）。`optional = ['connection','credentials']` 只声明可选依赖，不是访问凭据；其余依赖都是 node 内置模块或本仓库模块，发布包 `dependencies: {}`。

模型工具在同一条 `ctx.effect` 里装配：`registerHostTools(ctx, { service, logger, exec: { allowWrite } })`（`tools*.ts`）。**`tools` 不进 `inject`**：它是可选服务，注册**总是**走 `ctx.inject(['tools'], (scoped) => registerOn(scoped, scoped.tools, …))`——cordis 在服务缺失时 park 那个子 fiber，服务出现**或被替换**时重新 apply，所以缺 `tools` 的宿主不会把整个插件停在 state 0（那会连主机条与 HTTP API 一起不可用），服务晚到或重载也不会永久丢工具；`ctx.inject` 返回的是 **fiber 不是 disposer**，本模块返回的清理函数对它调 `dispose()`（并在抛错时记 warn，`index.js` 的卸载还额外 try/catch 包一层，保证 proxy / api / SSH / 路由的清理照跑）。老内核没有 `ctx.inject` 时退回 `ctx.get('tools')`，取不到就记一条 info 并跳过注册；定义被内核拒绝时只记一条 warn，其余工具照常注册。默认可见的只有解锁入口 `remote_tools`：三个工具放在一个按 agent 求值的源里，0.3.0 的根注册表经 `ctx.tools.include(source)` 每次查询带着查看方 agent 调 `get` / `getAll`，未解锁时既不进声明也不进分发；没有 `include` 的旧内核退回每步评估的 `ToolRegistrationOptions.when`。`include` 被拒绝时失败关闭（只留入口）。解锁状态按 agent 记在 `WeakSet`（外加一个有界 Session id 集合）里，不落盘。工具没有主机增删改 / 连接 / 断开——那是主机条的事。唯一能改远端的是 `remote_exec`，它复用已认证的 SSH 连接（`runtime.ssh.exec`），读模式走只读程序允许列表，写模式要求插件配置 `exec.allowWrite` 与调用参数 `confirm` 同时成立，两处都不依赖 DSH 的审批 ask。它只注册在 Host 半端，`package.json` 的 `dsh.client` 与远端都没变。

## 3. 连接管线
入口 `RemoteGoService#connect(id)` 只登记参数（密码、是否保存），交给 `connect/pipeline.js#startConnect`，把 `runtime.connectPromise` 设为 `connectPipeline(ctx, runtime)` 后立即返回；进度全走 `state` 事件。顺序：

```text
1. 清空上次 error/warning/facts/exchange，status = connecting
2. resolveTarget：本机 ssh 材料 → 别名解析 → known_hosts 指纹集合；已保存过密码则从 SecretStore 取回（后台重连无需弹窗）。`HostStore` 载入后 `initRegistry` 还会对有密码认证的主机做一次 `secrets.has`，把 `passwordSaved` 从凭据存储恢复——否则 DSH 重启后 Client 会再次弹密码框，已保存的密码永远不会被尝试
3. openTransport：直接 sshFactory(buildOptions) → connect → captureFingerprint；跳板机先连跳板再 forwardOut(target 22)，通道上建第二条 ssh；onHostKey 进入 prompts.requestHostKey（strict 直接拒绝，否则挂起等 UI）。SSH 握手通过后立即结算密码存储：默认 `secrets.set`（写入凭据存储），`rememberPassword:false` 则 `secrets.remove`——放在这里而不是 connected 之后，后续自举失败也不必重输密码
4. probeRemote：OS/Node/npm/npx/curl/磁盘/凭据/SSH 会话标记 → runtime.facts；ensureRemoteNode 按 engines.node 下限装/复用 ~/.dsh/remote-go/node/v<version>（失败即中止），applyManagedNodeFacts 写回 node/npm/npx 路径
5. 本机版本未知则失败；planNpx 产出固定模板并绑定托管 Node 的 PATH
6. adopt（三态）：读 run registry（dshHome/profile/pid/记录的 port+token/HTTP 探活）→ `adopted`；pid 存活但探针失败/没有 token/非回环 → `stale`，`connect/stale.js#resolveLeftoverInstance` 按主机 `stalePolicy`（默认 ask）向用户要一个答案：`adopt`（8s/15s 放宽时限重探，成功即复用）、`stop`（先 `/proc` 复核身份再停，然后启动新的）、`alongside`（仅版本不一致；保留并另起），`cancel` 以 `remote-dsh-stale` 结束；都没有才 `absent`。版本不符且属于本插件（launch）的实例仍旧先 stop 再另起；版本不符但只是重挂接管的实例现在也走同一个提问，不再静默另起。之后：清掉不可收养的残留实例（用户选过 alongside 的除外）→ resolveForeignConflict 扫描外来 DSH（stop/alongside/cancel）
7. npx 预检（前台，无超时）：verifyNpxVersion 回读必须精确相等；startRemoteWeb：setsid nohup 启动，轮询 `dsh web:` 行取 pid/port/token
8. createTunnel：本地 127.0.0.1:0 → forwardOut(远端 port)
9. waitForRemoteUi（远端 curl）→ exchangeTokenOverTunnel（token→cookie→干净首页）
10. connected：记录 lastOpenedAt/activeHostId，按设置保存 token，挂断线处理器（host-lifecycle.scheduleReconnect）；密码已在第 3 步结算，这里不再重复写入
11. 失败：toErrorView，按 desired 判定「用户取消」/「连接失败」，统一 teardown
```

teardown（`host-lifecycle.js#teardownRuntime`）是唯一收尾路径：取消冲突提示与一次性动作令牌、停止心跳、置 `closing`、取消空闲计时器、按策略停远端、关隧道、释放 SSH、清空 probe/exchange/token/remote；`disconnect`、`removeHost`、连接失败与 `shutdown` 都复用它。

### 3.1 重启与重挂（同一份管线代码）
- `restartHost`：仅 `connected` / `remote-unreachable` 可用；用 runtime 里已记录的 facts 重算 plan，在**同一条 SSH** 上
  **先**走 `resolveForeignConflict`（用户取消时尚未停止任何东西），**再** `stopRemoteWeb` 经授权的 pid →
  `[start]` → `rememberLaunched` → `writeRunRegistry` → 关旧隧道、按新端口 `openTunnel` → `verifyRemoteUi` →
  `markConnected`。kill 授权由 `killAuthorized` 判定：registry 命名 + `runtime.launched`（只由 start 脚本结果 /
  `origin:"launch"` 的 adopt 写入）+ `/proc` starttime 一致 + cmdline/env 的 profile/home 一致，四者缺一不杀；
  `alongsidePids` 永不 kill。动作内创建的隧道由 `finally` 收尾（令牌失效则关闭并清 `remote.localPort`），
  `openTunnelFor` 在 ssh 已释放时直接抛错，不会把 null 传输交给监听器。取消冲突且未停过任何进程时
  `resumeConnected` 回到原连接。
- `reattachHost`：由 watchdog 的「连续三次探活失败」调用；重挂因传输问题失败时交回重连预算自动重拨。`ctx.deps.resolveRemote`（`remote-web.js#resolveRemoteWeb`）
  只接受同时满足「端口属于该 pid」「cmdline 是同一 profile」「environ 的 DSH_HOME 是同一 home」「最新就绪行命中
  同一端口（有 launch token）」的候选；进程扫描路径只用于给出 `no-token` 解释，不产生接管；版本来自 npx pin 或
  被加载包的 `package.json`，证明不了就保持未知且不写进 registry。通过后 `writeRunRegistry(origin:"reattach")`、
  关旧隧道、按新端口重建、换 token、`verifyRemoteUi`、`markConnected`，并写 `runtime.restarts`（诊断导出）。
  重挂失败报 `remote-unreachable`，保留 SSH 与主机配置。
- `stopRemoteHost`：显式关闭远端 DSH（卡片上的「关闭」），同步执行。状态机与 `restartHost` 相同（`connected` / `remote-unreachable`），
  其余与进行中的一次性动作一律抛 `stop-unavailable`（API 409）。授权是 `closeAuthorized`：pid 必须是
  `runtime.remote.pid`、不在 `alongsidePids`、本连接记录过（`runtime.launched` 或 `runtime.bound`）、
  `run/web.json` 仍命名它且 home/profile 一致、`/proc` starttime / cmdline / `DSH_HOME` 再证明一次；任一不满足
  就不 kill 并恢复原状态（`restoreStopState`，失败详情经 `logFailure` 写入连接日志）。pid 已消失时只调
  `clearRunRegistry`（新注入的 `ctx.deps.clearRegistry`，绝不按残留 pid 发信号）。成功路径复用
  `disconnectHost(..., {stopped:true})`：不再 arm 空闲停止、抑制 `keepAlive:"stop"` 的第二次 stop 信号、释放
  SSH，状态落 `disconnected`。
  `rememberBound` 在重挂（`runReattach`）与收养 reattach 记录时写入 `runtime.bound`（pid + starttime + origin），
  它给关闭动作提供身份证明，但**不**写进 `runtime.launched`，所以重启仍然只杀自己启动的进程。
- 两个动作都持有一个**令牌**（`beginLinkWork` / `isLinkWorkCurrent` / `endLinkWork`）：disconnect、SSH `close`
  或新的连接会 `cancelLinkWork`，迟到的旧动作只会打一行 debug 日志，不能写状态。`markConnected` 每次
  `remote.viewRev + 1` 并重启心跳。
- 心跳的代理/隧道疑似事件有 15s 冷却。恢复阶段先 `tunnelProbe`（`tunnel.js#probeLoopback`，直接请求
  `127.0.0.1:<localPort>`，任何 HTTP 状态都算通）；本地 listener 仍应答就不重建，否则 `repairTunnel`
  重建（同一远端端口、token 不变）：持 link-work 令牌、**先建新 listener 再关旧**、`finally` 在令牌失效时关闭
  自己创建的 listener 并清 `tunnel`/`localPort`；成功后 `viewRev + 1`（桌面载体据此重新取 `open` 并导航，旧
  listener 的 WS/下载会短暂断开），失败保留旧 listener 并按 30s→120s 退避。`teardownRuntime` /
  `shutdownAll` 先 `cancelLinkWork` 再 **await** `runtime.tunnelRepair`，所以 disconnect / removeHost /
  shutdown 不会在 teardown 之后才发布 listener。
- 重挂后点重启：监听者是启动脚本包装进程 spawn 的 DSH 子进程，`launched` 里通常没有它；`runRestart` 会把这个
  「已知、存活、非 alongside」的 pid 合并进 `resolveForeignConflict`（即使 registry pid 原本在扫描 ignore 列表），
  用户选 `stop` / `alongside` 后才 `[start]`，`cancel` 保留原连接；选择 `stop` 记 `stoppedOwn=true`，失败不会
  “恢复”已停掉的实例（N3）。该合并发生在扫描失败分支之前：`findForeign` 失败但 knownProcess 存在时仍会弹冲突，
  只有扫描失败且无已知实例时才继续。`stopWeb` 未确认停止（`ok:false`）时不启动第二个实例，保留原连接、写
  `HostView.warning`，用户可重试或先断开。`await stopWeb` 之后重新检查动作令牌，`resumeConnected` 还要求
  `desired=connected` + SSH 在线 + 隧道非空；disconnect / removeHost 同窗口时迟到的动作只返回，不写状态、不起
  心跳。成功挂载会清掉 `restart-stop` 来源的 warning，`alongside` 提示保留。

## 4. SSH、指纹与运行时
`ssh.js` 封装 ssh2：`hostVerifier` 计算 `SHA256:<base64>`，按 `pinnedFingerprint` → `knownHostFingerprints` → `hostKeyPolicy` 决策；认证回退只有私钥文件 →（密码认证时）密码，不支持 Agent；`exec(command,{timeoutMs,stdin})` 统一返回 `{ code, stdout, stderr }`，`forwardOut` 供隧道与跳板机。`onHostKey` 由 service 提供：`strict` 直接抛 `host-key-unknown`，否则把指纹挂到 runtime 并返回 promise，`confirmFingerprint()` 或 120s 超时后 resolve。

- 本机版本：`local-version.js#detectLocalVersion` 依次 `DSH_VERSION`/`DSH_RUNTIME_VERSION`、`clientModules.graph().release.version`、`@deepseek-ai/dsh/package.json`；目标版本恒等于本机版本。
- `bootstrap.js#planNpx` 只产出 `npx -y @deepseek-ai/dsh@<version>` 固定模板，`verifyNpxVersion` 回读不等即 `version-mismatch`。
- 托管 Node 版本取本机 DSH `engines.node` 下限（`node-runtime.js` 负责下载、SHA-256 校验、解压与复用）；`remote-web.js` 持有全部远端 shell 命令模板：启动脚本写 `logs/web.log` 并读 `dsh web:` 行，`run/web.json` 记录 pid/port/token/version/profile/dshHome/launch 标记。token 从同一行里按允许列表提取（含百分号转义、引号等字符时留空，接管退回到读日志末行），所以接管一个健康实例不再依赖共享日志的最后一行（#103）。

## 5. 本地 HTTP API 与同源远端代理
`api.js`：`webServer.register({ kind:'prefix', path:API_PREFIX, auth: (request) => request.url.pathname === API_HEALTH_PATH ? 'anonymous' : 'required', handler })`——`auth` 是 DSH 0.3 起的路由级鉴权（默认 `required`），只给 `/health` 放行，旧内核忽略该字段；每条请求再过 `admit`（§2，`/health` 除外），再按路由走 `authorize()`（`x-dsh-remote-go: 1` + Host 自检 + Origin 同源 + 拒绝 cross-site）或两条 SSE 路由（`/events`、`/events/logs`）的 `authorizeOrigin()`（EventSource 不能加头，Host 自检与同源栅栏照旧）；`/health` 免会话、但同样过 Host/Origin 栅栏。Host 自检就是 `request-trust.js#sameServerHost`（与代理侧同一份实现）：Host 必须指向本机监听 origin，loopback 拼写互换，省略默认端口按协议折算——DNS rebinding 下攻击页的 `Host` 是攻击者域名，这一条是唯一能拦下它的检查，`/events` 只有这一道。解析器需要改写的 authority 一律拒绝（`user@host`、反斜杠、`#`/`?`、尾点 `127.0.0.1.`、补零端口 `:057442` 等），因为浏览器只会送出序列化后的 authority，而按改写结果比对会把 `attacker.example@127.0.0.1:port` 当成回环。`getOrigin()` 在监听尚未绑定（或内核没有该方法）时返回 null，此时 Host 自检跳过、保留旧行为：受支持的 `engines.dsh` 范围都提供 `webServer.getOrigin`，这一边界只为不让内核差异把插件变成全 403。`Origin` 同源比较用 `request-trust.js#sameServerOrigin`（回环拼写互换、默认端口折算），不是字符串相等：用 `http://localhost:<port>` 打开 GUI 与内核给出的 `127.0.0.1:<port>` 是同一个 origin，字符串比较会把这类用户的写请求全判成 403。请求体上限 1 MiB，超出先回 **413**（JSON `ErrorView`）再结束，不 `req.destroy()`（否则客户端只看到 `ECONNRESET`）；错误统一 `{ ok:false, error:ErrorView }`，`invalid-input`→400、其余业务错误→409、`internal`→500，且 `ErrorView` 在 `toErrorView` 里统一脱敏并限长（审计 §A）；连接日志在 `appendConnectLog` 写入时脱敏并 `headTail` 限长（`remote-web.js` 的 `onLine` 首行就是带 token 的 launch URL，`HostView.logs` / SSE / 诊断导出读的都是这个 ring，所以 `/state` 与 `/events` 不含 token）；SSE 拆成两条通道（`events.js`）：状态通道在 `service.on('state')` / `service.on('download')` / `service.on('remote-unreachable')` 上广播完整快照（`hosts[].logs` 恒为 `[]`），连接先推一帧、15s 一次 `ping`；日志通道在 `service.on('logs')` 上按每台日志可见主机合帧（150ms），帧带 `hostId`/`attempt`/`seq` 与 `id:`，`Last-Event-ID` 可续传、不可续即 `reset` 重放尾部。两条通道各有 8 个订阅者的独立上限（第 9 个踢各自集合里最旧的）、慢消费者与超过 1 MiB 的帧直接丢弃，日志帧另有 64 KiB / 120 行/帧的上限。重启 / 关闭两个一次性动作的路由同样挂在同一 dispatcher 之后，自动继承 `admit`，不单独放行。路由与字段见 [api.md](api.md)；`/diagnostics/self` 额外返回 Host 入口、`engines.node` 与 client-module 图行（`home`/`stateDir` 已脱敏），用于验收/排障。下载任务由 `download-jobs.js` 管理：`POST /downloads` 启动、`/status` 轮询、`DELETE` 取消；Host 用同一条 SSH/SFTP 连接把文件或文件夹**流式写入用户选择的本地目录**，不返回二进制字节、不打包 ZIP、不在远端落盘（取消会清理由本次任务创建的文件/目录）。`destination` 由 `local-download.js#destinationPolicy` 校验：必须在用户主目录下，且不是系统 / 自启动（`Startup`、`autostart`、`systemd`、macOS `Library/LaunchAgents` 等）/ 凭据（`.ssh`、`.gnupg`）/ 登录脚本与配置（`.bashrc`、`.profile`、`.xsessionrc`、`.config`、`.local` 等）目录；**远端命名的最终路径**（`base/<远端名>`）再跑一次同一策略并拒绝受保护位置的上级目录（`assertCandidateAllowed`），拒绝时零写入。`POST /downloads` 在 `service.startRemoteDownload` 里同步校验 destination（坏路径直接 400，不创建任务、不占 job 槽）。主机 `id` 只由 `store.js#upsertHost` 签发，客户端传来的未知或畸形 id 一律换成新的 `h_*`；`POST /local-version` 只在探测失败时接受回填，且不低于 `engines.dsh` 下限。
`proxy/` 是浏览器半端的远端界面承载面（契约「远端界面同源代理」）：`parseViewPath` 把
`/dsh-remote-go/remote/<hostId>/<rest>` 拆成主机与上游路径；`handle` 与 `handleUpgrade` 都先过 `admit`
（代理后面是一台已连接主机的**远端会话 cookie**，只有通过 DSH 准入的调用方才能用它），再过
`request-trust.js#trustedRequest` 的同源栅栏（Host/Origin 同源、非 cross-site）；请求经 `upstreamHeaders`
**按白名单**只转发 `accept*`（含 `accept-encoding`）/ `content-*` / `range` / `if-*` / `cache-control` /
`user-agent` / `x-requested-with`（升级另加 WebSocket 握手头），本机会话的 `authorization` / `cookie` / `x-dsh-*` 与
`forwarded` / `x-forwarded-*` / `sec-fetch-*` 一律丢弃；随后把 `Host`/`Origin` 改写为该主机的
回环 authority、并用 per-host jar 注入远端 cookie（jar 限 64 条 / 值 4 KiB，`Secure` cookie 不入明文 jar）；
响应经 `storeCookies` 收走 `Set-Cookie`、`responseHeaders` 去掉逐跳字段与 `X-Frame-Options`、按名丢弃
`clear-site-data` / `access-control-*` / `refresh` / `content-location` / `report-to` / `nel` /
`permissions-policy` / `alt-svc`、只从 CSP 移除 `frame-ancestors`（`withoutFrameAncestors`），并把指回远端的
`Location` 折回前缀（其它绝对地址与含反斜杠的相对引用直接丢弃，`safeLocation`）。上游 30s 内没有响应头即 502
并销毁上下游连接（`upstreamTimeoutMs`：`http.request` 的 `timeout`，升级路径用 `net.connect({ timeout })`
加握手计时器），已建立的响应流不再受该超时约束。WebSocket 只处理远端唯一的路由
`/api/remote.mux`：`sync(hostIds)` 为每台配置主机注册一条精确升级路由，升级握手保留 `Connection`/`Upgrade`
并注入 jar cookie；**101 响应头同样过 `responseHeaders`**（`filterResponseHead`，只解析响应头、之后的帧原样流转），
否则远端的 `Set-Cookie` 与策略头会借着握手绕过响应策略；远端结束时关闭浏览器侧 socket。
`resolveHost` 由 `service.webViewTarget(id)` 提供，只对 `connected` 且有隧道的 runtime 返回
`{ localPort, remotePort }`；因此断开即失配、无需额外清理。代理在 `dispose()` 时注销全部升级路由、销毁升级
socket 并清空 jar。

### `ctx.connection.fetch.register` 的评估结论：不接

issue 给的另一条路是「精确路由改挂 `ctx.connection.fetch.register`」。核对运行中内核（0.2.2-rc.3）的类型声明
与实现后，结论是**不接，准入统一走 `requestRejection`**：

- `fetch.register` 是 **exact Fetch-route registry**（`HostConnectionFetch#register`）：路由形状是
  `{ path, methods, requestBody, fetch(Request) => Response }`，`path` 是共享 `/api` 通道下的**精确路径**。
  它没有前缀匹配，表达不了 `/dsh-remote-go/remote/<hostId>/<rest>` 这种「任意方法 + 任意子路径 + 二进制 /
  SSE 原样转发」的前缀转发。
- 它不接管 HTTP 升级。远端唯一的 WebSocket 是 `/api/remote.mux`，需要「每台已连接主机一条精确升级路由 +
  自定义握手改写」，只能用 `webServer.registerUpgrade`；`fetch: Request => Response` 契约里没有升级 socket。
- 迁过去的代价是把整个传输层塞进一个更窄的接口：cookie jar、逐跳字段过滤、`Host`/`Origin` 改写、CSP
  `frame-ancestors` 移除、`Location` 折回、流式响应都依赖直接操作 `req`/`res` 与原始 socket，同一个请求 /
  响应转换会被迫重写一遍，回归风险远大于收益。
- 内核为「另一条 Web 路由」准备的入口本来就是 `requestRejection`（JSDoc：*Apply Connection's Host/Origin
  checks and browser authentication to another Web route*），语义一致且不用搬传输层。因此本仓库用 `admit`
  统一准入，路由继续挂 `webServer.register` / `registerUpgrade`。

## 6. 持久化
本地 `$DSH_HOME/remote-go/`：

| 文件 | 内容 | 权限 |
|---|---|---|
| `hosts.json` | 主机清单（地址、认证、跳板机、存活策略、残留实例策略 `stalePolicy`、指纹 pin、时间戳） | 0600 |
| `settings.json` | 设置（见契约 SettingsView） | 0600 |
| `secrets.json` | 仅 `saveTokens=true` 时保存的 launch token | 0600 |

全部走 `atomic-json.js`：目录 0700、文件 0600、临时文件 `wx`、fsync、rename 重试、失败清理临时文件。只有**解析失败**（内容不是 JSON）的文件先改名为 `<name>.corrupt-<stamp>` 再回落到默认值；读取错误（EACCES/IO）只回落、不改名（`readJsonFile` 返回 `unreadable` 与 `corrupt` 两种状态，`HostStore.corrupt` 只在后者置位，并随下一次成功写入清除）。`HostStore.corrupt` 经 `HostView.storeCorrupt` / `StateView.storeCorrupt` 与 `/diagnostics/self` 暴露，下一次写入不会覆盖那份字节；`saveSettings` 与**当前值**深合并（不是与默认值），`saveToken` 先 `load()` 再写。密码不进 `hosts.json`：保存时写 DSH 凭据存储，记录键必须是 DSH 的 `<owner>/<id>` 形式（`dsh-remote-go/ssh-password-h-<id>`，两段都只能是小写字母/数字/连字符）——旧的冒号键会在下次启动读取整个凭据文件时被拒绝，连其它插件的凭据一起失效；删除主机或把认证改成密钥时删除该记录。远端 `~/.dsh/remote-go/`：`logs/web.log`、`run/web.json`、`node/`、`downloads/`；远端 DSH 自己的数据始终在 `~/.dsh`，本插件不写它的插件、配置或凭据。

## 7. Client 半端
`client.js` 是**单文件、无构建**的浏览器插件：`window.__ModuleLoader__.load({ id, factory(require) })`，只 `require('react')`。

- 注册：只注册 `shell.overlay`（唯一浮层宿主：管理清单 / 向导 / 提示 / 下载卡）与主机条；不注册 `settings.section`、`main` 主面板或侧边栏任何行。主机条：`mountHostRow(win)` 是唯一实现——本地页面直接调用；远端由两个载体分别注入——桌面 guest 里跑 `HOST_ROW_SCRIPT = '(' + mountHostRow.toString() + ')(window)'`，浏览器 iframe 里直接 `mountHostRow(frame.contentWindow)`（同源，无需字符串求值）。每 1.5s（`SWITCHER_TICK_MS`）用 `updateSwitcher` 推状态，按 `[data-window-drag]` 找侧边栏，页面重渲染后行自动回位。
- 远端工具：`mountGuestTools` 在每次远端页面加载后与主机条一起注入，拦截远端文件树右键菜单的下载项，把 `{ action:'download-file', kind, path, name }` 交给同一条 intent 通道；目录菜单没有原生下载项，脚本克隆一个菜单项追加「下载到本地」。桌面 guest 走 `__drgBridgeQueue` 轮询，浏览器 iframe 直接调用 `__drgBridgeSink`。路由到本地后由 `toolStore` 交给浮层里的下载任务。下载卡是右下角的 `DownloadCenter`（可拖动 transform + 视口夹取），`DownloadProgress` 订阅 SSE `download` 帧并在 ready 后调用 `saveAs`；准备阶段提供取消按钮。终端完全交给 DSH 自带的开始页卡片 / `Ctrl+\``，插件不再注入终端脚本或注册 `sidebarRight`。
- 能力桥：`mountCapabilityBridge` 用同一条 intent 通道承载「只有顶层文档才能做」的三件事——`{ action:'open-external', url }`、`{ action:'clipboard-write', text, id }`、`{ action:'notify', tone, code?/text? }`。frame 内：捕获阶段拦 `a[href]`（只认解析后 origin 不同、绝对 http(s)、无凭据；`download` 属性与 `[data-drg-dir-download]` 项直接放行；`button !== 0` 或带 `ctrl/meta/shift/alt` 的点击早退，保留浏览器默认语义）、覆写 `window.open`（http(s) 转 intent 并返回 `null`；`about:blank` 等无 URL 目标仍交浏览器，登录弹窗靠 frame 的 `allow="…popups"`）、覆写 `navigator.clipboard.writeText`（先请顶层写，`__drgCapabilityReply` 回执 `{ id, ok }`；顶层拒绝时用 frame 自己的 `execCommand('copy')` 兜底，两者都失败才 reject 并发 `notify` 让顶层弹 toast）；全部安装成功后才置 `__drgCapabilityBridge`，半安装状态留给下一次加载重试。顶层：`switcher.dispatch` 的 `open-external` 经 `externalUrlOf` 只放行 http(s)，再 `win.open(url,'_blank','noopener,noreferrer')`（成功打开也返回 `null`，所以只有 URL 不合法时才弹 toast）；`clipboard-write` 用既有的 `copyText`（`writeText` 失败仍走 `execCommand`）并在 promise 里回执；`notify` 走 `toolStore.requestNotice` → 浮层 `notify`（已知 code 用本页文案，自由文本带「远端界面：」来源前缀）。浏览器 iframe 直接调用（promise 即回执），桌面 guest 走队列轮询并写回 `__drgCapabilityReply`。
- 存储分区：`mountGuestStorage(win, hostId)` 在浏览器载体每次加载后注入，把 frame 的 `localStorage` 换成带 `drg:<hostId>:` 前缀的 Storage 视图（`length`/`key`/`getItem`/`setItem`/`removeItem`/`clear`），并拦掉不属于本主机命名空间的 `storage` 事件。桌面 guest 有独立 `partition`，不需要这一层。
- 载体选择与窗口池：`carrierSurface()` 决定 `desktop`（有 `window.dshDesktop.browser`）或 `web`（没有桌面桥、且页面是 http/https）；两个后端实现同一组 `create / load / pushRow / waitReady / dispose / poll` 接口，共用 `carrierPool`（每主机一个载体，不设上限）、`showOverlay` 串行队列与 `wanted` 抢占语义。隐藏用 `display:none`；显示走 `revealCarrier`——先透明（`opacity:0` + `pointer-events:none`）挂上，桌面后端再等 `markCarrierReady`（`did-stop-loading`/主帧 `did-fail-load`）与 `GUEST_PAINT_SCRIPT` 两帧（`CARRIER_READY_TIMEOUT_MS` / `CARRIER_PAINT_TIMEOUT_MS` 兜底），`revealToken` 与 `carrierPool.current` 决定这次显示还算不算数，最后才变不透明；浏览器 iframe 自带已绘制内容，立即完成 `waitReady`，只保留同一次一帧过渡。`hideOverlays` 隐藏不销毁，`closeCarrier` 释放。`[data-shell-overlay]` 被抬到远端窗口之上（`.drg-root.drg-overlay` 自身不绘制），所以远端开着时浮窗也在最前。
- 数据：`GET /state` 为唯一真相，`EventSource /events` 推送状态、`EventSource /events/logs` 推送连接日志（按 `(attempt, seq)` 游标合并），状态流失败退化为 3s 轮询、日志流不可用时日志也由该轮询补齐；常驻浮层宿主订阅一次，主机条与浮窗都读它。所有请求经 `apiRequest`，统一加 `x-dsh-remote-go: 1` 与 `credentials:'same-origin'`，错误转 `ErrorView`；i18n 用内置 `zh`/`en` 字典 + 宿主 locale 服务，两侧键集合由单元测试保证一致。`client/src/i18n-dict.ts` 是客户端可见文案的**唯一**来源（`check-repo` 拒绝字典外的中文字面量，例外只有 `errors.ts` 的 `LOCAL_ERRORS` 与序列化进 guest 脚本的那两行，且两侧键集/占位符由 `test/unit/i18n.test.ts` 与编译期的 `DictKey` 一起守住），`locale/*.json` 只承载插件市场元数据（`meta.title` / `meta.description`）、不进 UI，而服务端 `src/**` 的 `{zh,en}` 内联消息是刻意保留的——它们要随 HTTP 响应与 SSE 帧过线，必须由 Host 侧成对给出。
- 桌面接管：`showOverlay` 经 `window.dshDesktop.browser.acquire` 创建 guest，carrier 铺满整窗；`applyGuestCaption` 在每个 `dom-ready`/`did-stop-loading` 注入 `data-windows-titlebar`、高度与 `data-fullscreen`，`syncCarrierCaption` 决定让出标题栏或退回整体下移，并同步 `drg-carrier-grip` 拖拽条与 `html.drg-caption-live`；本地全屏状态由 `watchCaptionState` 的 MutationObserver 推给 guest；每次 `did-stop-loading` 在标题栏之后重注入主机条，`__drgBridgeQueue` 轮询用 `TAKE_INTENTS_SCRIPT` **一次取走并清空**（读/清分两次会吞掉落在中间的 intent），再把点击交回 `switcher.dispatch`。标题栏菜单的起点跟着**画这条带的那一页**走：`installSidebarMirror` 注入 `mountSidebarMirror`（`SIDEBAR_MIRROR_SCRIPT`），装载时返回 `{ collapsed, start }` 并在每次变化时把 `{ action:'caption-sidebar', collapsed, start }` 放进同一条队列——`start` 是 guest 里 DSH 自己解析出的 `--dsh-windows-menu-start`（收起 `84px`、展开为空），所以数值不靠复刻；`applyGuestSidebar` 记进 `entry.sidebarCollapsed` / `entry.sidebarStart`（`dom-ready` 时清空，新文档不继承旧 rail），`ownCaptionBand` 用 `setCaptionMenuStart` 把该值写成 `<html>` 内联变量，读不到时退回 48 / 84px 常量，回本地页时删掉、交还 DSH 自己的 `:has([data-sidebar-collapsed])` 规则（#63）。浏览器接管：`GET /hosts/:id/open` 的 `webUrl` 经 `isValidViewPath` 校验后赋给 iframe，`load` 事件里 `installWebCarrier` 设 `__drgBridgeSink`、调用 `mountHostRow` / `mountGuestTools` / `mountCapabilityBridge` / `mountGuestStorage`；桌面端在 `installGuestTools` 之后跑 `CAPABILITY_BRIDGE_SCRIPT`，安装成功也参与「要不要开始轮询」；没有标题栏与 caption 逻辑。
- API 客户端：`openHost(id)` 同时返回并校验 `url`（桌面回环地址）与 `webUrl`（浏览器同源路径）；只校验存在的字段，旧 Host 的响应不会阻塞桌面路径。
- 重启/重挂的承载：`RemoteView.viewRev` 变化（本地重启 / 远端重挂）后，热窗口重新取 `open`；即使 URL 相同也重新导航。`entry.viewRev` 只在**真正发生导航**后写入，旧 attach 的 URL 不会被重放。
- 主机卡片：已连接时在「断开」旁提供「重启」（`host-restart`）与「关闭」（`host-stop-remote`），
  `restarting-remote` / `stopping-remote` 期间两个按钮都禁用、卡片显示对应进度文案；「关闭」先弹
  `StopRemoteDialog`（一句说明的破坏性确认），确认后走 `api.stopRemote`。重连按钮仍只出现在
  可重试状态（`disconnected` / `error` / `limited`），因为重启/关闭只在 `connected` 与可解释的
  `remote-unreachable` 错误下有效。
- 「重启」与「重连」都打开这台主机的**连接窗口**：`showConnectWindow(host)` 写 `connectHostId` 并把浮窗切到
  `connect` 视图（`connectHostId` 单独存在，是因为重启的宿主可能不是当前填窗的那台）；进度、阶段与
  `ConnectLog` 都来自同一份 `HostView`，重启时标题换成「正在重启「{name}」的远端 DSH…」。密码认证的「重连」
  先弹密码框，提交后再切到连接窗口；动作结束（`connected` / `error`）后窗口回到主机清单，关窗只清
  `connectHostId`、不中断链路。
- 意图：`panelStore.requestIntent({ kind:'open'|'disconnect'|'manage'|'local' })` 与 `wizardStore.open({ mode, host })` 都由浮层宿主消费；`open` 走 `openHost`（未连接先连，清单留着看进度），`disconnect` 断开并释放窗口、Host 确认后交回本地，`manage` 开清单，`local` 隐藏远端窗口并清 Host 侧 active。意图订阅在挂载时建立，回调读不到最新窗口状态，「窗口在哪台」的收尾一律走 ref 或 `setState(fn)`。
- 安全不变量（测试读源码断言）：客户端自己不开任何窗口——唯一的新窗口调用点是能力桥的 `openExternalUrl`，只接受 http(s) 且先经 `externalUrlOf` 收窄；桌面路径不渲染 iframe；浏览器 iframe 只接受 `/dsh-remote-go/remote/<hostId>/` 形状的同源路径（无绝对 URL、`//`、反斜杠或 `..`）；token/URL 不写 localStorage；桌面只用回环 URL。文件内分区（`//#region`）：常量 → i18n 字典/助手 → 工具 → 错误视图 → API → 图标/原语 → 主机列表 → 连接窗口（进度 + 连接日志）/远端窗口 → 主机条 → 远端下载桥（`mountGuestTools`）→ 能力桥（`externalUrlOf` / `openExternalUrl` / `mountCapabilityBridge` / `mountGuestStorage`）→ 载体池（桌面 guest + 浏览器 frame 两个后端）→ 密钥选择器 → 添加/编辑主机 → 诊断 → 设置 → 密码/冲突 → toast → 浮层宿主（`PluginOverlay`，含可拖动下载卡）→ 样式 → 注册。

## 8. 测试、结构守卫与维护约定
| 层 | 文件 | 覆盖 |
|---|---|---|
| 纯函数 | `util/version/ssh-config/known-hosts/redact/settings/local-version/probe/remote-files/local-download` | 解析、比较、指纹、脱敏（表驱动：端口不算密码、裸 `token=`、`x-*-token`）、校验、远端路径、本机落盘与重名改名、下载目标目录策略（home / 系统 / 自启动 / 凭据） |
| 准入栅栏 | `request-trust`（经 `api` / `remote-proxy` 用例覆盖） | `Host` 同源（loopback 互换、默认端口折算）、`Origin` 同源、`cross-site` 拒绝 |
| 运行时 | `node-runtime/bootstrap/remote-web/remote-proc/tunnel/ssh` | 托管 Node、npx 判定与命令模板、启动/收养、URL/token 握手、隧道、认证与指纹 |
| 同源代理 | `remote-proxy` | 视图路径解析、cookie jar（路径与过期、按 remote authority 重置、64 条上限、`Secure` 不入 jar）、Host/Origin 栅栏、准入拒绝（HTTP 与升级）、请求头白名单（表驱动）、响应头阻止列表（表驱动）、`Location` 折回与绝对地址丢弃、HTTP 转发、升级转发、上游无响应 30s 超时（HTTP 与握手） |
| 服务 | `service/api/store/secrets/password/key-files/host-key/download-jobs/remote-restart/stop-remote` | 连接管线、指纹确认、冲突、重连/存活、重启状态机、关闭远端（状态机 + 归属授权 + registry 清理 + `keepAlive:"stop"` 不重复信号）、kill 授权与 `/proc` 身份校验、重挂后重启冲突、心跳确认、端口重解析与重挂、监听器重建（localProbe/先建后关/viewRev/退避/teardown 等待）、诊断、DSH 准入 / Host 自检 / SSE 鉴权（状态与日志两条通道各 8 个客户端上限）、`ErrorView` 脱敏与限长、状态码映射（400/409/413/500）、`localhost` 与 `127.0.0.1` 等价、畸形 id 与越界 keyfile 的 400、原子写与损坏文件隔离、设置深合并、token 落盘、主机 id 签发、下载任务、密码默认保存 / 重启后恢复 / 取消勾选与删主机时清除 |
| 浏览器 | `client.test.js` / `guards.test.js`（client-styles、client-compat） | 模块格式、slot 注册、双语对齐、安全不变量、两种载体、关键组件、重启/关闭按钮与 viewRev 重导航、CSS 卫生 |
| 模拟远端 | `test/integration/sim.test.js` + `e2e/sim` | 真实 SSH 端点、探针、forwardOut、认证/隧道守卫；远端 stop 真正关闭监听器与 token |
| 重启/重挂端到端 | `test/integration/remote-restart.test.js` | 真实 SSH + 真实隧道：本地重启换端口、远端自重启（stale registry）被重挂并刷新注册表；监听器重建与重挂后重启冲突在单测覆盖（含三种 keepAlive 的 disconnect 窗口与 removeHost/shutdown） |
| 关闭/重连端到端 | `test/integration/stop-remote.test.js` | 真实 SSH + 真实隧道：关闭停掉绑定的 pid、远端不再应答、`run/web.json` 清空，重连起新端口/新 token 且不弹冲突 |
| 按钮真实浏览器 | `test/integration/stop-remote.browser.test.js` | 真实 Chromium：卡片按钮 → 确认框（取消不请求）→ POST → `stopping-remote` 禁用态与进度文案 → 断线卡片可重连 |
| 模型工具 | `tools.ts` / `tools-report.ts` / `tools-exec.ts` | `tools.test.ts`：注册/注销与输出契约、白名单投影（塞入带 password/token/fingerprint/`~/.ssh` 路径的假 host 断言不外泄）、`includeDisconnected` 过滤与计数、投影多一个字段即失败（planted regression）、服务异常转结构化错误、内核拒装不影响插件激活、`when` 门控按 agent 生效；`tools-report.test.ts`：体检投影、指纹/私钥路径抹除、缺方法与未知主机降级、日志条数上限；`tools-exec.test.ts`：只读允许列表与全部拒绝形状、写模式两道开关、输出截断与脱敏、超时是结果字段 |
| 代理端到端 | `test/integration/remote-proxy.test.js` | 隔离 `dsh web` 实例 → 同源代理 → 真实首页 / 插件资源 / WebSocket 升级 |
| 真实浏览器 | `test/integration/web.e2e.js` / `desktop.e2e.js` / `browser-carrier.test.js` | 打包产物装进隔离 `dsh web` / 桌面端 → 主机条浮窗 → 主题；浏览器载体 → 真实远端页面 + 注入主机条 + 本地意图 + 能力桥（真实点击链接触发顶层新标签、frame 内复制写入真实剪贴板并回执、按 hostId 分区的 localStorage） |

五条结构性约定（全部由 `test/unit/guards.test.js` 扫描源码强制；浏览器半端的行为用例在
`test/unit/client.test.js`，两个测试文件共同守住 `client.js`）：

1. `swallow-guard`：任何把未知异常转成 `reason:` 的 `catch` 必须可区分（`internal-error`、error 级日志或重抛）或带 `// swallow-ok: <理由>`；递归扫 `src/**/*.ts`；空 `catch`（裸的或只有注释）另由 `check-repo` 的 `swallow-ok` 规则管，扫描 `src/**/*.ts` 与 `client/src/**/*.ts`，并断言每一半的文件数 > 0。
2. `predicate-guard`：E2E 的等待谓词必须覆盖其后断言读取的字段；允许项必须有理由，条目失效判失败。
3. `e2e-child-process`：所有测试/脚本子进程必须 `windowsHide`。
4. `client-styles`：样式注释必须闭合、界面选择器必须有生效声明块；禁止 `--drg-*` 自有 token 与颜色字面量（含 `var()` 兜底）；对话框 / 菜单 / 输入框必须用宿主 Dialog / MenuSurface / 字段的 token 组合；引用的 `--dsw-*` 必须在白名单里。
5. `client-compat`：`client.js` 只 `require('react')`、不 import Host 半端、不碰 Electron 专属能力；开新窗口只有一个能力桥调用点（先把 URL 收窄成 http(s)），剪贴板写入必须能力检测。

## 9. 维护约定
- 文档引用**符号**，不写行号；重构后跑 `pnpm run verify` 发现断链。
- 新增远端 shell 命令必须走 `remote-web.js` 固定模板，不接受调用方拼接的任意 shell。
- 远端下载只走 `remote-files.js` / `local-download.js` / `download-jobs.js`（绝对路径、文件或文件夹、SFTP）；不要把远端路径拼进 shell，也不要为“方便”开放任意目录浏览端点。不允许给文件大小、文件夹总字节或文件数量设上限：所有内容都从 SFTP 流式写进用户选择的本地目录，不打包 ZIP，也不写远端磁盘。
- 浏览器承载只走 `proxy/`：不代理任意 URL、不读远端 `~/.dsh`、不把远端 cookie 交给浏览器；新增可代理路径必须先落在 `REMOTE_VIEW_PREFIX` 下，并继续要求主机 `connected`。
- 新增可替换外部依赖从 `ServiceOptions` 注入（不要在 `service.js` 里直接 `new`）；新增 runtime 字段先改 `host-runtime.js`，新增对外字段先改 `host-view.js`，不要在管线里临时拼形状。
- 新增设置项同时更新 `settings.js` 的默认值/清洗、`docs/api.md` 的 SettingsView 与 `docs/design.md` 的界面说明；日志 `#log(runtime, level, …)` 的 `level` 是真实级别，信息性 trace 用 `debug`，不要用 `info` 刷屏。
- 重启 / 重挂必须复用已建立的 SSH 会话（不重跑 `[ssh]` / `[probe]` / `[bootstrap]`），只能停止 run registry 指向的本连接 pid；任何拿不准归属的进程都交给 `resolveForeignConflict`，不要用命令行模式匹配去 kill。远端端口是随机的，任何「换端口」路径都必须一起换隧道与 token，并把 `run/web.json` 刷新成真实值。
- 远端 `~/.dsh` 是远端用户自己的数据：本插件的任何代码都不应读写它（版本探测、启动/停止、日志与 run registry 除外），新增功能先确认不越过这条线。
- 新增模型工具或改它的返回字段：先在 `tool-shared.ts` 的共用投影/脱敏出口上改，再改该工具模块的字段白名单与 `output.schema`（`additionalProperties: false`，多一个字段就必须声明；只能用内核支持的 schema 子集 `type/oneOf/properties/required/additionalProperties/items/enum/const`，数值边界写在 `description` 里并由代码夹取），同时补 `test/unit/tools*.test.ts`。**只有 `remote_exec` 可以写远端**，它必须同时保留配置开关与 `confirm`，且不挂 `tools/pre-execute` 的 ask（`approval.policy='never'` 的会话会确定性拒绝）；`parameters` 里不要出现密码 / 私钥内容 / token。
