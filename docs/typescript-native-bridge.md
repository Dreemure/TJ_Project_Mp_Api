# TypeScript Native Bridge（TNB）接入记录 —— 小程序后端

> 本文只记录**本服务特有**的部分。机制本身、以及"为什么要用 `overrides` + `catalog` 两处一起改"
> 的完整说明，见 `TJ_Project_Protal/docs/typescript-native-bridge.md`（用户端先做的迁移，写得最细）。
>
> 一句话：`typescript` 被换成 [`typescript-native-bridge`](https://github.com/johnsoncodehk/typescript-native-bridge)，
> 对外保持经典 `typescript` 包的 API，内部检查器换成 **tsgo**（Microsoft 用 Go 重写的 TypeScript 7 内核）。

---

## 1. 怎么装的

`pnpm-workspace.yaml`（**不是** `package.json`）里两处：

```yaml
overrides:
  'typescript': 'npm:typescript-native-bridge@6.0.3-bridge.18.tsgo.7.0.2'

catalog:
  typescript: npm:typescript-native-bridge@6.0.3-bridge.18.tsgo.7.0.2
```

`package.json` 的 `typescript` 声明同步成 `~6.0.0`，与用户端/管理端对齐
（实际解析由 `overrides` 接管，声明值只是保持三端一致）。

⚠️ 版本号必须写**精确值**：带 prerelease 段，不吃 caret / tilde 范围。

---

## 2. 本服务的验证结果（与用户端不同，这里一次就过）

用户端迁移时遇到的最大问题是 **tsgo 与官方 TS 报的诊断不是同一批**
（官方 2 个 vs tsgo 67 个，全部落在 `.vue` 文件里，根因是 `useRequest` 解构 `mutate`
又在 `options` 里自引用造成的循环类型推断）。

**本服务没有这个问题** —— 它是纯 `.ts` 后端（没有 `.vue`、也不用 `useRequest`），
换之前后都是 **0 诊断**。以下是逐项实测记录：

| 步骤 | 命令 / 方法 | 结果 |
|:--|:--|:--|
| ① 解析路径 | `node -e "console.log(require.resolve('typescript'))"` | 指向 `typescript-native-bridge@6.0.3-bridge.18.tsgo.7.0.2` ✅ |
| ② 检查器身份 | `pnpm run typecheck` | stderr 打出 `▎ TNB ACTIVE — typescript is the tsgo-backed fork` ✅ |
| ③ 诊断数 | `pnpm run typecheck` | **0**（换之前的官方 TS 基线也是 0）✅ |
| ④ **负面对照** | 注入 1 个类型错误 | 报出 `TS2322`，EXIT=2 ✅ |
| ⑤ **掩盖检验** | **两个文件各注入 1 个错误** | **两个都报出来了** ✅ |
| ⑥ 构建完整性 | `pnpm run build` | `src/**/*.ts` **39** 个 → `dist/**/*.js` **39** 个，一个不少 ✅ |
| ⑦ 产物语法 | 对全部 39 个产物跑 `node --check` | 语法错误 **0** 个 ✅ |
| ⑧ **产物可运行** | `node dist/index.js` | 配置校验通过 → Redis 已连接 → worker 已就绪 → `/health/live` **200** ✅ |

> **第 ④⑤ 步是必须做的**：光看"0 诊断"无法区分"真的没问题"和"检查器没在干活"。
> 第 ⑤ 步尤其针对 tsgo 的一个已知特性 —— 它有时**一次只报一个文件**的错误，
> 那样"0 诊断"就不可信了。本服务实测**没有**这个掩盖问题（两个文件的错误都报了出来）。

---

## 3. ⚠️ 平台约束（做 CI 与 Docker 时必须遵守）

| 平台 | 支持 | 说明 |
|:--|:--|:--|
| Windows x64 | ✅ | 本机已验证 |
| Linux x64（glibc） | ✅ | 要求 **glibc ≥ 2.35**；GitHub `ubuntu-latest`（24.04）满足 |
| **Alpine / musl** | ❌ | **不支持**（Go 的 `-buildmode=c-shared` 在 musl 上加载即崩） |

**两个直接后果：**

1. **CI 不能用 Alpine 镜像**：类型检查步骤必须跑在 glibc 基础镜像上
   （`ubuntu-latest`，或 `node:24` 这种 Debian 系的镜像）。用 `node:24-alpine` 会直接崩。
2. **Docker 构建阶段同理**：本服务的镜像如果做多阶段构建，
   **构建阶段**（要跑 `tsc`）也得用 Debian 系；只有**运行阶段**才可以用 Alpine
   （运行阶段只需要 Node 跑 `dist/`，不需要 TNB —— 但要注意 `dist/` 必须是
   在目标平台编译/或纯 JS 无平台二进制；本项目 `dist/` 是纯 JS，可以跨平台）。

二进制分发按平台走 optional dependency，`pnpm install` 只拉当前平台那份。

---

## 4. 回滚

删掉 `pnpm-workspace.yaml` 里的 `overrides` 与 `catalog` 两处，再 `pnpm install`。
**不需要改任何源码。** 验证：`node -e "console.log(require.resolve('typescript'))"`
应重新指向官方 `typescript`。

---

## 5. 决策记录

| 问题 | 结论 |
|:--|:--|
| 要不要接入 | **已接入**，与用户端/管理端三端一致 |
| 有没有像用户端那样多出一批诊断 | **没有** —— 纯 `.ts` 后端，换前换后都是 0 |
| 需要改源码吗 | **不需要**（用户端要改 20 处 `formatResult` 泛型，那是 `.vue` + `useRequest` 特有的） |
| 构建产物变了吗 | 39/39 齐全、全部通过语法校验、服务能正常起来 |
| CI 要注意什么 | 见第 3 节：**不能用 Alpine** |
