# Agent Note: 启动阶段选择配置目录下的日志路径

Status: implemented

[English](2026-12-14-profile-log-selection.md) | 中文

## 问题

Windows 和 Linux 打包应用可能在日志写入器打开后才选定已有配置目录。该目录可能混有其他程序的日志。Electron 接受新路径后，写入器也可能构造失败。

## 决策

[启动阶段](../../../../src/main/core/preboot/userDataLocation.ts)在日志初始化失败时保留选定的用户目录并恢复原日志路径。[日志服务](../../../../src/main/core/logger/LoggerService.ts)检查当天的文件并构造两个写入器后才替换启动时的写入器。[自动清理](../../../../src/main/services/cacheCleanup/logs.ts)只识别日志根目录下符合 app 和 app-error 轮转命名的文件。

## 考虑过的替代方案

仅检查目录权限会漏掉只读文件和被轮转库解释为模板的路径。单靠日期后缀会匹配其他应用的日志。

## 后果

同步检查可能创建空日志文件，无法阻止检查结束到异步打开之间发生的变更。手动清理范围保持不变。

## 验证

- Regression — 启动测试通过早期创建的日志上下文写入并读取真实轮转文件，覆盖无效路径、日期占位符、只读文件、符号链接和第二个写入器构造失败。缓存清理测试确认保留其他服务及子目录的带日期日志。
