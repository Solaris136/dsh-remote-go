# AGENT.md

本文件记录维护这个仓库时必须遵守的操作规则。

## 发布顺序

1. **先合并 `main`**：功能或修复经 PR 合入 `main`，等 required checks 全绿。`main` 受保护，不能直接 `git push`。
2. **再从 `main` 更新 `release`**：`git checkout release && git merge main && git push origin release`，由 `.github/workflows/release.yml` 完成 gate、打包、npm 发布（OIDC）与 GitHub Release。
3. **禁止先发后合**：不要先推 `release` 发布、再补 `main` 合并。0.4.0 发生过一次：npm 已上线，`main` 还没有对应提交，provenance 指向 release 分支的合并提交。
4. **发布后核对**：`npm view dsh-remote-go dist-tags` 的 `latest`、`gh release view v<version>` 的资产，以及 `git diff origin/main origin/release` 为空。
5. **版本号**只改 `package.json`、`src/constants.ts` 和 `CHANGELOG.md`；发布后再改版本必须走新的补丁版本，npm 不接受同一版本重发。

## 验证

- 发布前跑 `pnpm run gate`、`pnpm run test:unit`、`pnpm run test:integration:local`。
- 浏览器/桌面相关改动再跑 `pnpm run test:web`、`pnpm run test:desktop`。
