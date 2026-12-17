在本地 DSH 里用一条 SSH 打开远端 DSH：侧边栏主机条在「本地」与各台主机之间切换，远端界面整窗接管，切回来不重新加载。远端不需要预装 Node，也不用装本插件——插件把 Node 装到 `~/.dsh/remote-go/node`，用 `npx` 拉起与本机同版本的 DSH，数据留在远端自己的 `~/.dsh`。

## 三步用起来

1. 点侧边栏主机条 →「添加主机」，填 SSH 地址或 `~/.ssh/config` 别名，选私钥或密码（密码默认保存）；跳板机与指纹策略在「高级选项」里。
2. 点「连接」。首次连接确认主机指纹，浮窗按阶段打印 SSH → 探测 → 准备运行时 → 启动 → 隧道 → 校验的日志。
3. 连上即整窗接管远端界面。点主机条里的「本地」回去，点已连接的主机再切回来，远端保持热态。

「管理界面」负责编辑、诊断、重连、重启或关闭远端 DSH、清理孤儿实例、删除主机；重启、关闭与清理都会复用当前 SSH 会话，不重新认证。诊断与清理会列出/统计同 profile 与 `DSH_HOME` 的存活插件实例，不会触碰当前实例、保留并存的实例或被复用的 pid。

## 需要知道的

- 远端仅支持 Linux（glibc ≥ 2.28），约 400 MB 可用空间，首次连接要能访问 npm registry 与 nodejs.org / npmmirror.com。
- 远端界面只绑 `127.0.0.1`，经 SSH 隧道访问；本地 API 与代理由 DSH 的路由级 `auth` 准入（Host/Origin 来源检查 + 浏览器会话）。SSH 密码与 launch token 存进 DSH 凭据存储，不写插件文件。
- 三个模型工具 `remote_hosts_list` / `remote_host_report` / `remote_exec` 默认隐藏，先调用 `remote_tools` 解锁，解锁的工具在下一步可用。`remote_exec` 已标为 legacy：写模式默认关闭，需同时设置 `exec.allowWrite` 与 `confirm: true`。只是想让本地会话在远端执行工具时，启用 DSH 自带的 execution host bundle 更合适。

完整说明、远端要求与开发文档见仓库的 README 与 docs/。
