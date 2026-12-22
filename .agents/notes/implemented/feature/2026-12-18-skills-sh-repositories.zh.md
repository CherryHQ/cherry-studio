# Agent Note: 按仓库浏览 skills.sh 和 claude-plugins.dev

Status: implemented

[English](2026-12-18-skills-sh-repositories.md) | 中文

## 问题

热门仓库的重复卡片会占满视口。网站条目缺少[市场约定](../../proposed/feature/2026-11-07-skill-marketplace.md)要求的 GitHub 安装标识。

## 决策

渲染进程在展示分页前将 skills.sh 和 claude-plugins.dev 的可安装结果按来源和仓库分组。打开分组或缺少描述的单项详情时，通过 IPC 请求默认分支的描述文件。展开组内技能时直接显示同一次扫描返回的描述，保留勾选状态。主进程沿用安装器的发现规则并清理临时目录。SWR 按来源和仓库缓存结果，主进程跨来源复用 Git 检出目录。每批仅安装用户从同一来源、同一仓库勾选的条目。

skills.sh 要求描述文件中的名称唯一。claude-plugins.dev 按完整目录定位技能，仅在提交安装成功后上报。两个来源共用同一套展示名称和可选描述的规范化逻辑。仅当文本包含 C1 控制字符且整段 Latin-1 字节可以按 UTF-8 严格解码时才修复文字，保留原有标识。

## 备选方案

预扫描会请求用户从未打开的仓库。按发布者分组会混入无关项目。

## 影响

主进程保留最近一次扫描的检出目录，60 秒内可供一批安装独占复用。批次结束、缓存被替换、过期清理或服务销毁时释放目录。每项独立校验和安装，缺少的文件内容仍可能按需下载。加载更多结果时仓库内的技能计数可能增加。

## 验证

- AC1 — `RegistrySkillsCatalog.test.tsx` 验证跨页合并、过滤网站来源和单项详情。
- AC2 — Electron 打开 anthropics/skills 时先显示 7 项，扫描后显示 20 项。渲染测试覆盖扫描失败后重试。
- AC3 — Electron 验证首屏骨架和多选，`RegistrySkillsCatalog.test.tsx` 验证部分失败后仅重试失败项。
- AC4 — `skillRemoteSource.test.ts` 使用本地 Git 仓库验证扫描与三项安装共享一次显式拉取和一次目录扫描，并覆盖过期重取和批次清理。
- AC5 — `skillRemoteSource.test.ts` 验证共享检出、同名不同目录、拒绝混合来源和安装上报。Electron 中 anthropics/skills 在 Claude 目录里显示 10 项，扫描后显示 20 项。
- AC6 — `skillSearch.catalog.test.ts` 验证搜索和浏览时的解码处理，覆盖无效和混合输入。Electron 中 wps-office 的描述与仓库描述文件一致。
