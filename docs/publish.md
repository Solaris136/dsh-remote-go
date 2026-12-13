# 发布到 npm 与插件市场
> 目标：把 `dsh-remote-go` 作为标准 DSH bundle 发布到 npm 与插件市场（DSH Plugins 可直接安装）。
> 推荐路径：**推送到 `release` 分支触发 `.github/workflows/release.yml`**（npm 发布走 OIDC 可信发布，不需要 token）；手工发布仅作应急。

## 0. 前置检查
发布前在干净工作区跑与 CI 相同的门禁：
```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run verify   # 仓库规范 + 格式 + 语法 + workflow + 打包 + 覆盖率 + 单测 + 集成
```
端到端（非必需门禁，需要本机浏览器/桌面端）：`pnpm run test:web` / `pnpm run test:desktop`。

运行时 JS 不是仓库里的源码：源码是 `.ts`，产物由 `pnpm build` 生成到 `dist/`（`dist/index.js`、
`dist/client.js`、`dist/src/**/*.js`），不进版本库。仓库根目录只有一个手写的 `index.js`
（一行再导出 `dist/index.js`）：DSH 的 host loader 对链接式安装直接打开 `<plugin>/index.js`，
不经过 package exports，所以这个入口必须存在且随包发布。
`package.json` 的 `exports` 与它一致（`"."` → `./index.js`、`"./client"` → `./dist/client.js`）；
链接式安装（`dsh plugin add /path`）与 npm 安装加载的是同一份构建产物，没有根目录复制，也没有
`prepack`/`postpack` 的 stage/unstage 步骤。`pnpm test` / `pnpm run gate` / `pnpm run verify` 会先自动构建；
`pnpm pack` 由 `prepack` 构建并校验，发布包里的 `dist/` 由这一步产生（`files[]` 命中时 pnpm 不理会 `.gitignore`）。

`package.json` 关键字段（缺一不可）：

| 字段 | 作用 |
|---|---|
| `name` / `version` | npm 包名与精确版本（不可 `private`） |
| `dsh.bundle.patch` | 作为 DSH bundle 被安装/启用的入口 |
| `dsh.client` | 浏览器半端声明（platform: web） |
| `engines.dsh` / `engines.node` | 兼容区间；安装与启动都用运行版本校验 |
| `files[]` | 必须含 `index.js`（loader 入口 shim）、`dist`（`dist/index.js`、`dist/client.js`、`dist/src/**/*.js`）、`locale`、`cordis.patch.yml`、`vendor/THIRD_PARTY_NOTICES.md`、`README.md`、`LICENSE`；`.ts` 源码天然不在包内 |
| `license` / `repository` / `homepage` / `bugs` / `keywords` | 市场展示、收录与问题反馈入口 |
| `packageManager` | 固定 pnpm 版本，CI 与本地一致 |

## 1. 版本与变更
1. 确认 `main` 最新且 CI 全绿。
2. 按 SemVer 更新 `package.json` 的 `version`（预发布可用 `-rc.N`）。
3. 把 `CHANGELOG.md` 中 `## [Unreleased]` 的内容整理进新的 `## [x.y.z] - YYYY-MM-DD` 小节，并更新文件末尾的链接引用。
4. 提交并推送：`chore(release): v<x.y.z>`。
5. 推送到 `release` 分支：`git push origin release`（或把 `main` 合并/快进到 `release` 后再推送）。

`release.yml` 从 `package.json` 读取版本；该版本已存在于 npm 时跳过发布、只补 tag 与 GitHub Release，所以重复推送 `release` 分支是安全的。

## 2. 通过 GitHub Actions 发布（推荐）
推送到 `release` 分支后，[`release.yml`](../.github/workflows/release.yml) 依次：
1. 检出代码、安装依赖（`--frozen-lockfile --ignore-scripts`），用 `pnpm run build:vendor` + `git diff --exit-code -- vendor/`
   确认提交的 vendor 产物可从锁定的 ssh2 重建；安装按 `engines.dsh` 下限（`scripts/harness-version.mjs`）解析出的
   DSH harness 与 Chrome，然后跑与 PR 完全相同的门禁：`pnpm run gate`（仓库规范 / 格式 / 语法 / workflow / 打包 /
   覆盖率）+ 无外部依赖组 `pnpm run test:integration:local` + 严格模式（`DSH_E2E_STRICT=1`）的
   `pnpm run test:integration:external`。CI 另有一条 `newest` 腿装
   `scripts/harness-version.mjs --newest` 钉住的最新已验证版本（当前 `0.3.0-rc.1`），跑同一组外部集成——升 DSH
   兼容声明时，那个常量要和验证一起改。
2. 从 `package.json` 读取版本；`npm view <name>@<version>` 已存在则跳过发布（只补 tag / Release）。
3. `pnpm pack` 后对 tarball 再校验（`pack:check:tarball`）：`pack` 的 `prepack` 会先 `pnpm build` 并跑
   `verify-artifacts`，所以 tarball 里的 `dist/` 一定是本次构建产物，且不含任何 `.ts`；入口是根目录的
   `index.js`（手写 shim，再导出 `dist/index.js`），客户端入口由 `exports["./client"]` 指向 `dist/client.js`。
4. `npm publish --access public`：npm CLI 用工作流的 OIDC 身份完成认证（`id-token: write`），provenance 自动生成，**不需要任何 token**。
5. 自动创建并推送 `v<x.y.z>` 标签，`gh release create` 生成 notes 并附上 `.tgz`。

需要的一次性配置（在 npmjs.com 上）：

| 位置 | 填写 |
|---|---|
| 包 → Settings → Trusted publishing → GitHub Actions | Organization or user：`Solaris136`；Repository：`dsh-remote-go`；Workflow filename：`release.yml`；Allowed actions：勾 `npm publish` |

注意：
- 保存后 npm 不校验；仓库/文件名写错只会在第一次 CI 发布时报 `ENEEDAUTH`。
- 新建的信任关系必须在 **2 天内**完成一次成功发布，否则过期；过期后删掉重建。
- 工作流里**不要**设置 `NODE_AUTH_TOKEN`，否则会与 OIDC 认证冲突。

`workflow_dispatch` 可手动触发一次（在默认分支上运行，已发布版本会自动跳过发布）。

## 3. 手工发布（应急）
```bash
npm login                                    # 一次性；npm 要求发布必须 2FA
pnpm run verify                              # 门禁
npm publish --dry-run                        # 预演（不上传）
npm publish --access public --otp=<动态码>   # 正式发布
```
> - npm 全局要求「创建/发布包必须 2FA」，包级设置只能选「允许 token」或「禁止 token」，两者都要 2FA，无法关闭。
> - 本地手工发布没有 provenance，也不会创建 GitHub Release；除应急外请走 §2。
> - 新包若走 `npm stage publish`，会先公开一个 `0.0.0-stage` 占位版占名，真正的版本要在 npmjs.com 的 Staged Packages 里批准后才上线。

发布后验证安装：
```bash
dsh plugin --profile web add dsh-remote-go@<version>
pnpm pack
dsh plugin --profile web add ./dsh-remote-go-<version>.tgz
```

## 4. 插件市场
`dsh-remote-go` 已收录进社区市场（`dshmarket`，列表来自
**[awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)**），
在 DSH 的 **Plugins** 里能直接搜索安装。条目的版本跟随 npm 发布，标题与描述来自本仓库
`locale/zh.json` / `locale/en.json` 的 `meta`。

需要更新条目的标题、描述或分类时，向该仓库提 PR：

1. Fork 该仓库，按现有格式修改 `dsh-remote-go` 条目（名称、一句话描述、npm 包名、仓库链接、分类/标签）；
2. 提交 PR（一个条目即可；站点与市场会自动同步，通常 1 天内生效）。

> 本仓库是插件本身，不是市场应用；不要向市场应用仓库提交插件代码。

## 5. 发布物内容与安全性
- tarball 只含运行时文件（`dist/` 下的 `index.js`、`client.js`、`src/**/*.js`，以及 `vendor/ssh2.bundle.cjs`、
  `vendor/THIRD_PARTY_NOTICES.md`、`locale/`、`cordis.patch.yml`、`README.md`、`LICENSE`），不含测试、E2E、
  构建输入（`vendor/ssh2-entry.mjs`）、研究资料与任何 `.ts` 源码（`scripts/pack-check.mjs` 校验）。
- 运行时依赖为空（`dependencies: {}`）；`ssh2` 以 vendored bundle 随包发布，安装不拉取任何依赖。
- 无 postinstall / build 脚本，安装不会执行任意代码；Host 半端只用 Node 内置模块 + vendored `ssh2`，不 import DSH 内部包；launch token 与 SSH 密码默认只在内存，保存时写入 DSH 凭据存储（取消「记住密码」则不落盘），私钥只读取不上传（详见 README 安全节）。

## 6. 发布后检查清单
- [ ] npm 页面展示 README、LICENSE、keywords 正确
- [ ] GitHub Release 已生成，notes 与 `CHANGELOG.md` 一致，附带 `.tgz`
- [ ] `dsh plugin --profile web add dsh-remote-go@<version>` 在全新 profile 安装成功
- [ ] 首次连接向导可完成：指纹确认 → 远端环境探测 → 托管 Node 准备 → npx 预检 → 远端 DSH 接管整窗
- [ ] 断线重连、诊断、设置可用
- [ ] 市场条目可解析、可一键安装
- [ ] 升级后回滚路径：`dsh plugin --profile web add dsh-remote-go@<旧版本>` 可用
