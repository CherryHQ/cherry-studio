# Agent Note: TypeScript 7.1 与 Oxlint 工具链迁移

Status: proposed

[English](2026-12-05-typescript-7-1-toolchain.md) | 中文

## 问题

Cherry Studio 用 tsrs 执行应用的独立类型检查，用 Oxlint 和 `oxlint-tsgolint@7.0.2007` 执行类型感知 lint。ESLint 仍负责检查仓库的架构规则，部分脚本和声明构建仍依赖经典 TypeScript API。这些调用方需要单独验证，因为即使应用类型检查通过，编译器升级也可能改变 lint 诊断或发布的声明。

## 提案

仓库的 lint、自动修复、编辑器 lint 和提交前 lint 入口均使用 Oxlint。优先采用能执行同一约束的内置规则，剩余架构检查由仓库自有的 JavaScript 规则实现。兼容的 ESLint 插件包仍可通过 Oxlint 提供规则实现。旧版系统同步工作流继续允许在维护分支调用 ESLint。保留文件覆盖范围、规则豁免、诊断级别和阻断行为。文件名大小写冲突检查仍属于 lint 门禁。

为已迁移的仓库脚本、直接调用编译器的命令和 watch 命令固定官方 TypeScript 7.1 版本。继续以 Oxlint 的 `oxlint-tsgolint@7.0.2007` 后端作为类型感知 lint 基准，以 tsrs 作为独立类型检查基准。提出变更独立类型检查前，用相同项目对照官方编译器和 tsrs。

将 `i18n:check` 及其主进程翻译键扫描迁移到原生 API。未使用翻译键扫描和硬编码字符串扫描继续使用 `ts-morph@27.0.2` 的 AST API 和它内置的 TypeScript 5.9.2。

采用原生声明生成器，单独验证包的导出和消费者类型检查。迁完一个包里最后的调用方后，移除该包的经典 TypeScript 依赖。保持已发布包的 ESM 和 CJS 导出契约。

## 考虑过的替代方案

升级 ESLint 的实验性原生后端仍需经典 TypeScript，并会引入第二个类型感知 lint 后端。仅为仓库规则保留 ESLint 会增加一套配置和进程启动开销。一次切换所有包的声明生成器会增加定位消费者回归的难度。

## 验收标准

- AC1 — 禁止调用 ESLint CLI 时，仓库 lint、自动修复和提交前 lint 钩子均能成功运行。VS Code 工作区为显式保存选择 `source.fixAll.oxc`并推荐 Oxc 扩展。工作区移除 ESLint 保存操作和扩展推荐。Git 索引在同一目录中包含两个 TypeScript 可解析且主文件名仅大小写不同的文件时，`pnpm lint` 以错误退出并报告两条路径。类型感知 lint 沿用 `oxlint-tsgolint@7.0.2007` 基准，测试用例验证架构限制、合法导入和诊断级别 (verification: lint 维护者检查 VS Code 工作区设置和扩展推荐，阻止 ESLint CLI 后运行上述命令和钩子，在临时 Git 索引中加入冲突并运行 `pnpm lint`，再运行针对性规则测试)
- AC2 — 已迁移的编译器 API 和 CLI 脚本解析到固定的 TypeScript 7.1 包，包括 `i18n:check` 使用的扫描器。相同输入产生相同的生成协议和翻译目录检查结果。未使用翻译键扫描和硬编码字符串扫描继续使用上文指定的 `ts-morph` 内置编译器 (verification: 工具链维护者核对运行时编译器解析并比较已迁移脚本的输出)
- AC3 — 原生声明构建保持 ESM 和 CJS 包的发布入口和消费者类型契约 (verification: 包维护者运行打包及消费者检查)
- AC4 — 冻结安装和现有验证入口解析到预期的工具版本，仍保留的经典编译器依赖均有明确调用方 (verification: 工具链维护者检查锁文件解析、安装和受影响验证项)

## 风险

Oxlint 和 ESLint 的别名及文件通配符解析可能有差异。Oxlint 默认的 CI 命令会把警告视为构建失败，应显式保留警告的既有行为。原生声明输出可能改变推断出的公开类型和声明分块布局。除产物外，还要验证消费者行为和进程退出。
