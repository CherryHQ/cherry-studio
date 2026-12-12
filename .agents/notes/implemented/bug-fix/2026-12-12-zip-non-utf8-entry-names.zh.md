# Agent Note: 拒绝文件名不是 UTF-8 的 ZIP 压缩包

Status: implemented

[English](2026-12-12-zip-non-utf8-entry-names.md) | 中文

## Problem

在系统区域设置不是 UTF-8 的 Windows 上，压缩工具可能按系统代码页写入条目名（例如 zh-CN 上的 GBK），既不设置 UTF-8 标志，也不添加 Unicode 路径扩展字段。[zipSafety.ts](../../../../src/main/utils/zipSafety.ts) 使用 node-stream-zip 1.15.0 读取压缩包，它把每个条目名都按 UTF-8 解码，并用以名称为键的对象保存条目。无效的字节序列会变成 U+FFFD，因此形状相同的名称会解码成同一个字符串，这些条目最后只剩一个。经由 `extractSafeZip` 的 Skill 和插件 ZIP 导入因此会以乱码文件名“成功”，并静默丢失文件。

## Decision

只要任一解码后的条目名包含 U+FFFD，`extractSafeZip` 就在解压任何内容之前拒绝该压缩包。错误信息会标明压缩包的类型，并提示用户用 UTF-8 文件名重新创建压缩包。该检查在路径包含检查和折叠路径冲突检查之前执行，因此被拒绝的压缩包不会创建目标目录。

## Alternatives considered

- 通过 node-stream-zip 的 `nameEncoding` 选项按旧代码页解码名称：该选项对每个条目使用同一个解码器，并忽略 UTF-8 标志，因此必须逐个压缩包猜测代码页（GBK、Shift-JIS、CP437 等）。猜错时会在没有任何提示的情况下写出错误的文件名，比明确失败更糟。
- 换用能暴露原始文件名字节的 ZIP 库：这会改写所有 Skill、插件和 MCP 包导入共用的解压路径，超出了缺陷修复的范围。
- 只在解码后的名称发生冲突时拒绝：没有冲突的压缩包仍会解压出乱码文件名。

## Consequences

以前能导入但文件名乱码、甚至缺失文件的旧代码页压缩包，现在会失败并给出可操作的提示。只含 ASCII 文件名或文件名为有效 UTF-8 的压缩包不受影响。真正包含 U+FFFD 的 UTF-8 文件名也会被拒绝；Skill 或插件包中预计不会出现这种名称。如果用户确有需要，可以另行实现旧文件名的解码。

## Verification

- Regression — `src/main/utils/__tests__/zipSafety.test.ts` 构造一个文件名为 GBK 编码、既无 UTF-8 标志也无 Unicode 路径字段的压缩包，并断言 `extractSafeZip` 拒绝它且不创建目标目录；在修复前的代码上，该 promise 会正常 resolve。
