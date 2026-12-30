---
name: cherry-file-tasks
description: '整理下载等文件夹、批量改名、把发票做成 Excel 表时使用。由固定脚本移动和改名：不删除、不覆盖、可以还原。Use to tidy a folder such as Downloads, rename files in bulk, or turn invoices into a spreadsheet.'
---

# 整理文件夹、批量改名、发票表格

移动、改名和写表格全部由脚本 `scripts/file-tasks.mjs` 完成（路径相对本文件所在的目录）。用用户的语言回复。

## 必须遵守

1. 每次只运行一条命令，写成 `bun '<脚本的绝对路径>' <命令>`，路径加单引号。不加 `cd`、`&&`、`;`、`|`、重定向或环境变量。
2. 脚本每行输出一个 JSON，只有计划表例外（见第 4 条）。`next` 给出下一步要写的文件和要运行的命令，照抄，不要改写。
3. 整理和改名只依据脚本输出的名字、大小、日期和是否重复。不要用任何工具或命令打开、读取、搜索、移动、改名或删除用户的文件，也不要自己建文件夹。
4. 整理和改名先给用户看计划：把 `plan` 输出里 `BEGIN` 和 `END` 之间的内容**原样**放进回复，不带这两行。不要增删、改写、合并或重新排序，文件名、反引号和 `␣`、`↵` 这类记号也照抄。用户说中文和英文以外的语言时，只翻译说明文字和表头。前后可以各写一两句自己的话，但不要在里面写文件名。然后**结束这次回复**。用户在下一条消息里同意之后，才运行 `apply`。用户一开始说的「我同意之后再移动」不算同意。
5. 不要读脚本源码，不要自己写脚本或换别的办法代替它。
6. 回复里不要凭记忆写文件名，只用脚本输出里的原文。除此之外只用平常的话，不要把内部字段名写给用户，例如 `remaining`、`duplicates`、`plan` 的编号和 `error` 代码。

## 整理文件夹

1. 扫描。下载文件夹用 `scan --downloads`，不要自己猜它的路径。其他文件夹用 `scan --folder '<绝对路径>'`。
2. 用写文件工具把计划写到 `write_plan_to` 给出的路径：

   ```json
   {
     "task": "tidy",
     "lang": "zh",
     "folders": [
       { "name": "图片", "types": ["jpg", "png"] },
       { "name": "合同", "files": [3, 8] },
       { "name": "重复文件", "duplicates": true }
     ],
     "stay": [12]
   }
   ```

   - `types` 是扩展名，尽量用它分类。`files` 是扫描结果里的编号，只用于按名字就能看出用途的文件。
   - `duplicates` 收走重复的那几份，最早的一份按普通文件处理。扫描发现重复文件时才加。
   - 没有匹配到的文件和 `stay` 里的编号留在原处。分 3 到 8 个子文件夹，名字用用户的语言。`lang` 填 `zh` 或 `en`。
3. 运行 `then_run` 给出的 `plan` 命令。报错就改好 JSON 再运行一次。
4. 按必须遵守第 4 条原样展示计划表，它已经写明数量、大文件、重复文件、留在原处的文件和还剩多少。问用户是否同意，**结束回复**。
5. 用户同意后，运行 `after_the_user_agrees` 给出的命令。应用会自己弹出批准卡片，不用再问。用户要改计划，就重写 JSON，重新运行 `plan`，再给用户看。
6. 说明移动了多少、哪些没移动和原因（只写脚本列出的没移动的文件，不用再列已经移动的），交付 `list` 给出的清单文件，并告诉用户想放回去时说一声就行。
7. 输出里有 `next_round` 时，文件还没处理完。说明还剩多少个，问用户要不要接着做，**结束回复**。用户要继续时，运行 `next_round` 给出的命令，然后从第 2 步开始：每一轮都要重新给用户看计划，等用户同意。

## 批量改名

步骤和整理相同，计划文件写成：

```json
{ "task": "rename", "lang": "zh", "pattern": "{date}-{number}" }
```

- `{date}` 是修改日期（2026-03-01），`{yyyymmdd}` 是 20260301，`{number}` 是当天的编号（01、02……），`{name}` 是原来的名字。扩展名自动保留。
- 模板表达不了时改用 `"names": { "1": "新名字.jpg" }`，键是扫描结果里的编号。
- 不改名的文件写进 `stay`。
- 新旧名字的对照表同样由 `plan` 写好，原样展示。

## 放回原处

用户要还原时，运行 `apply` 输出的 `to_undo`。找不到这条命令时先运行 `status`，它会列出最近的计划。分几轮做的要全部还原时，从最后一轮开始，逐轮运行各自的 `to_undo`。

## 发票表格

1. 运行 `sheet`，得到 `write_rows_to` 和 `then_run`。
2. 逐份读取用户选的发票。PDF 用 `to_markdown` 工具转换后再读。
3. 写入数据，每份发票一行：

   ```json
   {
     "lang": "zh",
     "files": ["a.pdf", "b.pdf"],
     "rows": [
       { "file": "a.pdf", "date": "2026-03-01", "item": "办公用品", "total": 113.0, "tax": 13.0 },
       { "file": "b.pdf", "date": null, "item": "住宿费", "total": 420.0, "tax": 23.77, "unclear": ["total"] }
     ]
   }
   ```

   - `files` 列出全部发票，读不出来的也要有一行，字段写 `null`。
   - `total` 是价税合计，`tax` 是税额合计，`date` 是开票日期。有多个项目时用「、」连起来。
   - 看不清、缺失或前后对不上的字段写 `null`，或把字段名放进 `unclear`。不要猜，也不要用别的数字倒推。表格会把它们标黄。
4. 运行 `then_run`。然后把每一行的日期和金额与发票原文再核对一遍，有错就改 JSON，重新运行。
5. 说明一共多少张、合计和税额、哪几格标黄要用户核对，交付 `file` 给出的表格。`format` 是 `csv` 时说明没有写成 Excel，需要核对的格子列在「需要核对」一列。

## 出错时

| `error` | 怎么做 |
| --- | --- |
| `folder_no_permission` | macOS：请用户打开「系统设置 › 隐私与安全性 › 文件与文件夹」，允许 Cherry Studio 访问这个文件夹，再重试 |
| `folder_not_allowed` | 说明不能整理磁盘根目录、用户主目录、系统文件夹和 Cherry Studio 自己的数据，请用户换一个文件夹 |
| `folder_not_found` | 请用户确认文件夹的位置 |
| `target_exists`、`folder_name_taken`、`bad_name`、`path_too_long`、`extension_changed`、`unknown_file` | 按提示的编号改计划，再运行 `plan` |
| `plan_changed`、`plan_broken`、`plan_not_found` | 重新扫描，重新给用户看计划 |
| `not_available`、`unsupported_volume` 或其他代码 | 说明现在做不了，不要换别的办法 |

`apply` 或 `undo` 中途停下时（`ok` 为 `false`），文件一个都不会丢。告诉用户已经移动了哪些，问用户要继续（`to_continue`）还是放回原处（`to_undo`）。个别文件没有移动时，用平常的话说明原因：`in_use` 正在被使用，`changed` 计划之后有改动，`name_taken` 名字已被占用，`still_downloading` 还在下载，`no_permission` 没有权限，`missing` 已经不在了。
