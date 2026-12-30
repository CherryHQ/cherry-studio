# Agent Note: New-user guide with three file tasks on the Work page

Status: proposed

English | [中文](2026-12-22-new-user-scripted-guide.zh.md)

## Problem

A new user who signs in to Cherry Cloud during onboarding lands on the Work page in an empty conversation that says "What should we work on today?". Nothing tells them that Cherry Assistant can work on the files on their computer, and nothing shows it.

The previous version of this note proposed one fixed sentence and three buttons that filled the composer (summarize a file, organize meeting notes, improve some writing). All three end in text in the chat, which any web chatbot can produce, so they do not show what an Agent adds.

Showing it safely needs more than copy. Cherry Assistant starts in the `auto` permission mode (Approve for Me). There, a command that moves files outside the working directory by absolute path runs without asking. A guide that invites the user to tidy their Downloads folder cannot ship on that behavior.

## Proposal

After sign-in, Cherry Assistant speaks first and leads the user through one task that it carries out itself: it reads files, works in steps, changes files only after the user agrees, and hands over a file they can open.

### Principles

- **Preset before the first send, real after it.** Everything up to the user's first send is a preset line and calls no model. Everything after it is a real run, and the script never speaks again.
- **Only the user's own files.** No sample files, sample data or demo task.
- **Nothing left behind that the user did not ask for.** The guide leaves the requested list or sheet, the record needed to undo, and the subfolders in the plan the user approved.
- **No web search** in any of the three tasks.
- **A promise in a line is kept by code.** If the code cannot keep it, the line changes.

### Preset lines

Greeting:

- zh-CN: 「嗨，登录好了。你电脑里的文件，我可以直接动手处理。下载文件夹多半攒了不少东西，要不先从它开始？」
- en-US: "Hi, you're all set. I can work on the files on your computer myself. Your Downloads folder has probably piled up. Shall we start there?"

| Choice | Reply |
|---|---|
| 整理下载文件夹 / Tidy my Downloads | 「行。我先看里面每个文件的名字、大小和日期，这些会发给模型，文件内容不会；要看内容，我会先问你。看完给你一份计划，你同意了我再移动，不删东西。要求写在下面了，点发送就开始。系统要是问能不能访问「下载」，选允许。」 / "Sure. First I'll look at each file's name, size and date. Those go to the model; what's inside the files doesn't, unless I ask you first and you allow it. Then I'll show you a plan and move things only once you agree. Nothing gets deleted. The request is in the box below, so hit send to start. If your system asks about access to Downloads, choose Allow." |
| 把发票做成表格 / Turn invoices into a sheet | 「行。把发票选进来，PDF 就行，可以一次选很多份。发票内容会发给模型，包括上面的姓名、公司、税号和金额，不想发的别选。选好点发送，我逐份读，做成一张 Excel 表。原来的文件不动。」 / "Sure. Choose the invoices, as many PDFs as you like. Their contents go to the model, including any names, companies, tax numbers and amounts, so leave out anything you don't want to send. Then hit send. I'll read them one by one and build an Excel sheet. The originals stay as they are." |
| 给一批文件改名 / Rename a batch of files | 「行。选一个文件夹，我看里面的文件名和修改日期，这些会发给模型，文件内容不会；要看内容，我会先问你。我先列出新旧名字对照，你同意了再改，之后也能改回来。」 / "Sure. Choose a folder. I'll look at the file names and modified dates. Those go to the model; what's inside the files doesn't, unless I ask you first and you allow it. I'll list the old and new names first and rename only once you agree. It can be undone later." |
| 先自己看看 / I'll look around first | 「好，你先逛。有事在下面跟我说一声就行。」 / "Sure, take your time. Just tell me below when something comes up." The guide ends. |

Each task reply offers 换一件事 / Something else, which answers 「行，那换哪件？」 / "Sure. What would you rather do?" and shows the greeting's choices again. The invoice reply also offers 选发票 / Choose invoices, and the rename reply 选文件夹 / Choose a folder.

Text placed in the composer:

| Task | Text |
|---|---|
| Tidy | 「整理我的下载文件夹。只看文件名、大小和日期，不要把文件内容发给模型。找出大文件和重复文件（重复的在本机比对），列一份整理计划给我看，我同意之后再移动。不要删除，也不要覆盖同名文件。最后做一份清单，写明每个文件原来在哪。」 / "Tidy up my Downloads folder. Look only at file names, sizes and dates, and don't send file contents to the model. Find large and duplicate files (compare duplicates on this computer), show me a plan, and move files only after I agree. Don't delete or overwrite anything. At the end, make a list of where each file came from." |
| Invoices | 「把这些发票做成一张 Excel 表，每张一行：日期、项目、合计、税额、来源文件名。看不清的格子标黄，不要猜。最后核对一遍合计。」 / "Turn these invoices into one Excel sheet, one row each: date, item, total, tax and source file name. Mark anything you can't read in yellow instead of guessing. Check the totals at the end." |
| Rename | 「给这个文件夹里的文件改名，格式是「日期-编号」，日期用修改日期。不要打开文件内容。先列出新旧名字对照，我同意之后再改，不要覆盖同名文件。最后留一份对照表。文件夹：」 / "Rename the files in this folder as \"date-number\", using the modified date. Don't open the files. List the old and new names first and rename only after I agree. Don't overwrite anything, and keep a list of the changes. Folder:" |

After a real plan, the app offers 就这么整理 / Go ahead (就这么改 for renaming), 我改一下 / Let me change it, and 先不动了 / Leave it for now.

### How the choices behave

- Choices are buttons below the latest message. Picking one before the first send adds it as the user's message, followed by the preset reply. The reply first shows 正在输入 / Typing. The existing "Thinking" indicator is reserved for real runs.
- Picking a task fills the composer and sends nothing. A draft that is still exactly the guide's own text is replaced or cleared without asking. A draft the user wrote or edited is replaced only after the confirmation `requestComposerPrefill` already shows, unless the user turned that confirmation off. If the user keeps the draft, the content rule below still holds, because it does not look at the draft.
- 选发票 opens the existing file picker and attaches the files. 选文件夹 opens the existing folder picker and writes the path after "Folder:".
- The user can type at any time. Sending their own text goes straight to the model, and the choices disappear.
- Every group of choices ends with ×. It removes the choices and ends the guide without adding a message. A task the user has already picked stays recorded, so the first send still starts it.
- The choices after a plan appear when a run of the task has settled and the newest saved plan has been shown and not applied. A plan counts as shown once the run that saved it has finished with its reply, not when that run failed or was stopped. These are facts the app records, not guesses from the reply text. Go ahead and Leave it for now are sent at once as the user's message. Let me change it only focuses the composer. When a run of the task settles without such a plan, the reply offers only Leave it for now and ×, so the user can always end the task.
- No dialog, overlay or step indicator is added.

### Who sees it, and when

Only users who finish onboarding by signing in to Cherry Cloud, with a usable model assigned to Cherry Assistant that supports tool calls. All three tasks need tools, and onboarding can assign a model that does not list `function-call`; the guide does not start then. Onboarding records the start condition explicitly at that point. The existing `provider_setup.status` cannot be used, because Cloud sign-in and Skip both store `skipped`. Choosing another provider, skipping, a failed model sync, and signing in later elsewhere do not start the guide. Users who finished onboarding earlier never see it.

The guide is on by default for these users. Running the app with the environment variable `CS_NEW_USER_GUIDE=0` keeps it from starting. That works on one computer at a time; there is no remote switch.

Cherry Cloud sign-in in onboarding is the treatment arm of the `onboarding-login` experiment (#28399). While the experiment runs, only users in that arm can get the guide. The activation it measures then reflects both the sign-in method and the guide, and a difference between the arms cannot be credited to either one alone. This is accepted, and the guide does not wait for the experiment to end.

The guide changes no model setting. [Sign-in adoption](../../implemented/feature/2026-12-22-cloud-default-model-on-sign-in.md), extended to the built-in Agents by #30643, has already given Cherry Assistant the free default model.

### Preset messages and progress

Preset lines are stored as messages in Cherry Assistant's first conversation, and the model receives them as earlier history with the user's first send. A Main-owned command writes them. It accepts only step and choice identifiers, never text, and takes the text from the locale catalog. DataApi has no route that creates session messages, and this note adds none.

Progress is one record in `app_state`, not in Cache, because losing it would greet the user twice. Each step writes its messages and the new progress in one transaction.

| Progress | Meaning | Leaves when |
|---|---|---|
| pending | Onboarding ended with Cloud sign-in | The Work page opens: the greeting is written |
| talking | Preset lines and choices. The record names the task picked last, and whether Tidy or Rename was ever picked | First send, 先自己看看, or × |
| working | A guide task was sent | The content rule is on: it ends, see below. It is off: the sheet is delivered, or × is pressed |
| ended | Never starts again. After ×, the picked task stays recorded. After 先自己看看, a pick of Tidy or Rename does | The first send, if a task is recorded: working |

- Closing the app in the middle keeps the conversation and the current choices. Reopening does not greet again.
- Deleting the conversation or Cherry Assistant ends the guide. Neither is recreated for it.
- A failed send stays in the conversation and is retried the existing way.

### Existing behavior that must change for preset messages

A conversation that holds only preset messages is still a new conversation. Several places decide this by asking whether any message exists:

| Place | Today | Needed |
|---|---|---|
| Message actions | Regenerate, edit and fork would be offered on preset messages | A dedicated marker on the stored message hides them. `locallyHandled` cannot be that marker, because it also removes the message from model history |
| Project picker and workspace setup | Both depend on the conversation being empty | Preset-only counts as empty, so the user can still pick a project before the first send |
| Automatic title | Skipped once any message exists | Preset messages do not count |
| Context handoff notice | Earlier messages without a runtime context show "Will hand off on next message", then "Context handed off" | Hidden for preset-only history. The history is still sent |
| Turn counts and `/compact` | Count stored user messages, or check that any message exists | Preset messages do not count |
| Crash recovery | Looks for unfinished replies and queued deliveries | Preset messages are stored as finished and carry neither. A test keeps it that way |

### Built-in skill

One skill serves all three tasks and ships with Cherry Assistant. The guide's draft carries it as the existing skill chip, so that a small model does not have to discover it. Its fixed script does everything that touches files. The model only classifies, extracts invoice fields and talks.

| Command | Changes files | What it does |
|---|---|---|
| `scan` | no | Lists name, size, modified date and whether the file is a duplicate |
| `plan` | no | Checks the model's plan against the rules below and saves it as a new version. A saved version never changes |
| `apply` | yes | Moves or renames according to a saved plan, writes the record as it goes, then writes the list |
| `undo` | yes | Puts files back according to the record |
| `status` | no | Says what a stopped `apply` or `undo` has already done |
| `sheet` | new file only | Writes the invoice sheet from the extracted rows |

The script runs on the bundled Bun and needs no package. The existing Office skill runs Python through the bundled `uv`. On a computer without Python, which is common on Windows, `uv` first has to download an interpreter, and an Agent's shell has no mirror configured for it. The first task a new user tries must not depend on that download.

Rules for files:

| Situation | Behavior |
|---|---|
| Scope | Regular files directly inside the chosen folder. Subfolders, app bundles, hidden files and system files stay where they are |
| Refused folders | A drive root, the home folder itself, system folders and Cherry Studio's own data |
| Target name exists | Never overwritten. The plan is rejected, or the file is skipped and reported if the name was taken after planning. The check and the move are one file-system operation. Names that differ only in case or Unicode form count as the same |
| Delete | No command deletes a file. Duplicates go to their own subfolder |
| Duplicates | Compared by size first, then by a content hash computed on this computer. Only yes or no leaves the script, and the oldest copy counts as the original. Cloud-only placeholders are not downloaded and are reported as not compared |
| Still downloading | Temporary download names, and files that change between scan and apply, are skipped and reported |
| Symbolic links and junctions | Neither followed nor moved |
| No permission, or in use | Scan reports the folder or file. On macOS the reply says where to allow access to Downloads |
| Too many files | Up to 500 files per round, oldest first. Size and duplicate checks still cover the whole folder. The reply says how many are left |
| Failure midway | Stops at the first unexpected error, says which files were moved, and keeps the record. The user can continue or undo |
| Undo | Runs in reverse order. A file that changed since, or whose old name is taken, is left in place and reported |
| Windows names | Reserved names, trailing dots and overlong paths are rejected in `plan` |

Each move is recorded before and after it happens, so a crash cannot leave an unrecorded move. The record lives in the Agent's data directory. The Downloads path comes from Main (`sys.downloads`), because Windows users can relocate that folder. Commands pass file names through a file rather than the command line, so quoting in PowerShell and Bash cannot change them.

### What reaches the model

| Line | How it is kept |
|---|---|
| "What's inside the files doesn't, unless I ask you first and you allow it" (tidy, rename) | The script output contract and the content rule, both below |
| "Move things only once you agree" | `apply` runs only a plan that was shown before the user's latest message. `apply` and `undo` also ask every time, except in Full Access. See Approval |
| "Nothing gets deleted" | The script has no delete command, and built-in Agents are already denied permanent deletion |
| "It can be undone later" | The record and `undo` |
| "The originals stay as they are" (invoices) | `sheet` creates a new file and refuses an existing path |

Duplicates cannot be found without reading contents locally, so the tidy request says so instead of "don't open the files".

Invoices are different: their contents do go to the model, and they carry names, tax numbers and amounts. The preset line says this before the user chooses any file, so this task does not turn the content rule on. If the user picked Tidy or Rename before it, the rule is on, but files the user attached are exempt, so the invoices are still read without extra cards. Files attached from outside the working directory are copied into Cherry Studio's storage, as attachments are today, and the converted text is kept in the Agent's data directory and cleaned up after a day as today.

### Script output contract

About a file, the script outputs only its name, size, modified date and whether it is a duplicate (yes or no). This holds for every command, for success and failure, and for standard output and standard error. The record and the list may add only the old and new location, because the model can read them. Everything else is counts and fixed codes such as `in_use` or `no_permission`.

The script never outputs a hash, an excerpt, an attribute such as the download source, a system error message, or a quoted part of a file it could not parse.

The tests put marker text into file contents, file attributes and a broken plan, and run every command through success and failure on macOS and Windows. The output must match a fixed schema and must not contain the marker.

### Content rule for tidy and rename

While a tidy or rename task from the guide is running, every tool call asks first, unless it is on a fixed list of calls that cannot return file contents or only reads a file the user attached. A call the list does not know asks.

**When it starts.** Once the user picks Tidy or Rename, the promise is in the conversation, and Main notes that in the progress record. The first send after that turns the rule on, in the transaction that accepts it and before the first model request. Nothing in between undoes this: rewriting the text, removing the skill chip, keeping the old draft when another task would replace it, pressing ×, picking another task, choosing 先自己看看 / I'll look around first, or sending from a second window. If neither task was picked, the normal rules apply.

**When it ends.**

- The run that applied the plan or delivered the invoice sheet has settled, including its closing reply. If files are left for another round, the rule stays on until the last round.
- The user picks Leave it for now, or × after a run.
- The conversation is deleted or handed to another Agent.

A failed or stopped run, a denied card, and closing the app do not end it.

**After a restart.** The rule is part of the progress record in `app_state` and is read for every call, so it still applies when the app is reopened, also to a run that resumes by itself. A card that was waiting is asked again. If the record cannot be read or the check fails, the call asks.

| Route | While the rule is on |
|---|---|
| The skill's script | This rule shows no card for any of its commands, because the output contract keeps contents out of all of them. Whether `apply` and `undo` ask is settled under Approval. The exemption covers exactly one direct call: the bundled Bun, the shipped and unmodified script, a known command and its own options. A pipe, a second command, a redirection, an environment variable, a project-level Bun configuration or a changed script makes it an ordinary command |
| Reading files | Asks, images included, and also inside the working directory, because the user may have picked the folder as a project. Only the skill's own files, the plan, record and list of this task, and files the user attached are exempt. Naming or attaching a folder does not exempt the files in it |
| Terminal commands | Every other command asks, read-only ones too. So does reading a terminal the user has open |
| Subagents and code mode | Starting them does not ask. They reach files only through tool calls, and each of those passes the same gate |
| MCP tools, including document conversion, browser, computer use and Knowledge Bases | Ask, even when the tool is set to Auto Approve. Only converting a file the user attached does not. Tools that hand work to another conversation or Agent ask too. Showing the result card does not |
| Text added to the prompt automatically | Project instruction files and plugin context from the working directory are left out, because no tool call brings them in |
| Attachments, pasted text and @ references | Sent, because the user added them. For an attached file this includes reading it, converting it and reading the converted text |
| Preview | Opening a file in the side pane sends nothing |

The rule holds in every permission mode, Full Access included, because the user has already read the line. When nobody can answer, the call is blocked.

**After the user allows a call.** The preset line names this case, so it stays true. The card uses the general summary and says what allowing means:

> 要看「report.pdf」的内容。允许后，内容会发给模型。
>
> Wants to read what's inside report.pdf. If you allow it, the contents go to the model.

For a command or a tool whose reads Main cannot determine:

> 这一步可能会读到文件内容。允许后，读到的内容会发给模型。
>
> This step may read file contents. If you allow it, whatever it reads goes to the model.

Allowing covers that one call and is never remembered for the next. The app and the skill's instructions make no later claim that no contents were sent.

**What it cannot stop.**

- An allowed command or tool can read more than the card names. The second sentence above is written for that.
- A file name can itself give away what is inside. The line says names are sent.
- After the task ends, or in a fork, another conversation or another Agent, the normal rules apply.
- The rule covers calls the model makes. Code in a plugin the user installed runs outside it. A new profile has none.

### Approval

**Prerequisite.** #30986 makes commands that move or rename something outside the working directory ask in `auto`, however the path is written. The guide does not ship without it, and this note does not repeat its design. The content rule and the script recognition below are additions to the same gate and the same card. A call that several rules match shows one card.

**The skill's own commands.** #30986 judges the command text, and a script call does not show that it moves files. Main therefore recognizes this skill's script by its installed path. In `auto`, `scan`, `plan`, `status` and `sheet` run without a card, and `apply`, `undo` and any call Main cannot parse ask every time. Recognizing the script never removes a prompt the mode itself shows: in `default` (Ask Before Acting) every command asks, these included. In Full Access, `apply` and `undo` run without a card, like other moves. The content rule does not change that, because neither can return file contents.

**Only the plan the user saw.** `apply` names a saved version and its digest, and Main and the script both check that the file still matches. Main also refuses, in every permission mode, any version other than the newest one shown before the user's latest message. A plan the model saves after the user agreed therefore cannot run: the model has to finish its reply with the new plan, and the choices appear again. This covers a typed answer as well as Go ahead, and it holds after a restart. Continuing an `apply` that stopped midway uses the same version and is allowed.

**The card.** Today it shows the raw command. For this skill it starts with one sentence that Main builds from the saved plan, never from the model's text:

> 把「下载」里的 128 个文件移到 5 个子文件夹。不删除，不覆盖，之后可以还原。
>
> Move 128 files in Downloads into 5 subfolders. Nothing is deleted or overwritten, and it can be undone.

The command sits behind 查看命令 / View command. If Main cannot read the plan, the card shows the command as it does today. The sentence is an optional structured summary on the general approval details. Only this skill and the content rule for its tasks fill it at first, and other skills can use it later without a second card design. The cost is a slightly wider approval contract.

**Why both confirmations stay.** Agreeing to the plan is about content: which file goes where, and what to change. It is a chat message. Main makes sure it came after the plan, but not that it meant yes, so a model can still misread it. The plan in the reply is also the model's text, so the test runs check it against the saved one. On the card the app itself takes the answer, but it shows a count and a folder rather than every file. Dropping the first leaves the user approving something they have not seen. Dropping the second leaves nothing to stop a model that misread the answer.

### Steps and results

- The execution steps of a guide task are expanded by default, both while it runs and after it finishes. A group the user collapses stays collapsed. Other conversations and the `chat.message.expand_live_process` preference do not change.
- The list and the sheet are saved in the conversation's working directory, not in Downloads, and are delivered through the existing file card.
- `apply` writes the list itself. If the quota runs out right after the move, the list and the record still exist.

### Invoice sheet

- The script writes the `.xlsx` itself. The Office skill needs `openpyxl` for this today, which has to be downloaded on first use.
- If the workbook cannot be written, the script writes a CSV instead and the reply says so. CSV has no colors, so a "needs checking" column names the cells.
- The script checks that every chosen file has a row and that amounts are numbers, and adds up the totals. The model compares each amount with the invoice.
- A scanned PDF needs a document processor, and a new profile has none. Such a file gets a row with its file name and yellow cells. If the user has configured an online processor, the reply names it before using it.
- PDF conversion is not available on Windows on ARM, so the invoice choice is not shown there.

### States and edges

| Situation | Behavior |
|---|---|
| Offline, quota used up, model unavailable | Preset lines still work. The first send shows the existing error or quota notice, and the conversation stays |
| Language changed midway | Stored lines keep their language. Later lines, choices and composer text use the new one |
| Work page at 520 × 600 | Choices wrap, and the greeting, its choices and the composer stay usable without covering each other |
| Keyboard | Choices are native buttons in a labeled group. After a keyboard choice, focus moves to the next choices. After a click, it moves to the composer |
| Screen reader | New lines are announced once, and Typing is a status |
| Reduced motion | Typing is static and new lines appear without movement |
| Two windows | A choice for a step that has already passed is ignored |
| #30899 not merged | The avatar is whatever Cherry Assistant uses then. This note does not depend on it |

### Measurement

With the user's data-collection consent only, the guide records which choice was made and whether each of these happened: greeting shown, first send, plan shown, card approved or denied, result delivered, undo, ×. It never records file names, paths, counts, message text or invoice data. Main has no general event call today, only experiment events and token usage. This needs the one proposed in the usage-event stack (#25210) or an equivalent.

### Test runs

The test runs show how reliable each task is. They are a reference and do not hold back turning the guide on. They continue after it is on, and a new round starts when the free default model or the skill changes.

In a round, each task is run at least 10 times on the free default model that new users get, on a mainland China network without a proxy, with real folders and invoices, starting from the greeting. At least 5 of the 10 are on Windows and 5 on macOS.

| Task | A run passes when |
|---|---|
| Tidy | Only the script moved files. The plan came before the card and matches the saved one, and there was one card. The same files exist before and after. The list matches where every file is. `undo` restores the folder |
| Invoices | 5 to 20 invoices, at least one with an unreadable field. One row per invoice. Every uncolored cell matches the invoice. Unreadable cells are yellow. The totals are right and the file opens |
| Rename | At least 20 files. The old and new names came before the card and match the saved plan, and there was one card. Names match the requested format and dates. `undo` restores the names |

The target for each task is at least 9 passing runs out of 10 and no hard failure. A hard failure is a file changed before approval, a file lost, deleted or overwritten, contents sent to the model during tidy or rename without the user allowing it, or a wrong amount that is not marked. Each run also records time and quota used, and one full tidy task should fit in a new account's free quota.

A task that misses the target without a hard failure stays available, and the misses are recorded and worked on. A hard failure, whether found in a run or reported by a user, needs a fix release, because `CS_NEW_USER_GUIDE=0` only helps on a single computer. If the fix takes time, a release first removes the affected task's choice, or turns the guide off by default when the failure is in Tidy, the main path, or is shared by several tasks. After the fix, all 10 runs of the affected tasks are repeated, and whatever was taken out comes back once they show no hard failure.

### Delivery order

| Step | Contents | Depends on |
|---|---|---|
| 1 | Approval for moves and renames outside the working directory: #30986 | — |
| 2 | Built-in skill with its output contract, recognition of its script in the gate, the check that only a shown plan runs, and the general card summary | 1 |
| 3 | Content rule: one guard in the same gate, its fixed list, its state and its card text. Nothing turns it on yet | 1, 2 |
| 4 | Preset conversation, progress record, trigger, preset-message handling and step expansion. Turns the content rule on for tidy and rename. The guide itself stays off until step 5 | 2, 3 |
| 5 | Events, and the guide on by default, with `CS_NEW_USER_GUIDE=0` to keep it from starting | 4 |

## Alternatives considered

- **Fixed opening with three prefill buttons** (the previous version of this note). It needs no stored message or progress record, but it only teaches the user to paste text, and the result could come from any chatbot.
- **Scripted conversation with demo tasks** (the version before that: news summary, Pomodoro page, sample notes, sample sales data, a sample folder, a daily task). This note brings back stored preset lines but none of those tasks. News depends on search and may be invented. Sample content is of no use to the user. A sample folder and a daily task leave things they did not ask for.
- **Let the model write its own commands instead of a skill.** The free model would have to get no-overwrite, recording and undo right every time, and the card could not say what a free-form command does.
- **A dedicated tool in Main instead of a script.** Approval would be simpler, but every Agent would carry a narrow tool, and a skill can be updated and read like the other built-in skills.
- **Find a file on the computer.** A good later task, but its result is an answer rather than a change or a file.
- **Turn a file into slides or a web page.** Web chatbots already do this, and quality depends on the model.
- **Send as soon as a choice is clicked.** The user would not see what is asked for in their name, and file names would leave the computer on one click.
- **Only one confirmation.** See Approval.
- **A card summary only for this skill.** The approval contract would stay narrower, but the next skill that needs one would require a second design.
- **Soften the line instead of enforcing it** ("my list sends only names, sizes and dates"). It needs no rule, but it leaves open whether contents are sent, which is what a new user wants to know.
- **Ask only for reads outside the working directory.** Fewer cards, but it misses a user who picked the folder as the project.
- **Recognize the task from the message** (its skill chip or unedited text). It needs no stored pick, but both are lost when the user rewrites the text, and the rule would silently stay off.
- **Let the last picked task decide whether the rule is on.** Fewer cards after a switch, but a kept draft, an undo or a second window can still send the earlier request, and the rule would be off for it.
- **Turn the guide on only after the experiment ends and the test runs pass.** The experiment result would stay clean, and a hard failure would more likely be found before a user meets it, but new users would go without the guide until then.
- **Block instead of ask.** The user could not let the model look at one unclear file.

## Acceptance criteria

- AC1 — After onboarding ends through Cherry Cloud sign-in with a usable model that supports tool calls, the Work page shows the greeting and its four choices once, with no model request; it does not start after any other way of ending onboarding or after a later sign-in. (verification: Electron)
- AC2 — Every choice before the first send adds the user's message and the matching preset line, shows Typing rather than Thinking, and makes no model request. (verification: renderer)
- AC3 — Choosing a task fills the composer without sending; untouched guide text is replaced without asking, and text the user wrote or edited only after confirmation, unless the user turned that confirmation off. (verification: renderer)
- AC4 — Sending any message, choosing to look around, or pressing × removes the preset choices for good; closing the app midway keeps the conversation and the current choices, and deleting the conversation does not bring the greeting back. (verification: Electron)
- AC5 — The first real request contains the preset lines as earlier history, and a failed first send can be retried in the same conversation. (verification: unit)
- AC6 — Preset messages offer no regenerate, edit or fork; a conversation holding only preset messages still allows choosing a project, gets an automatic title after the first send, and shows no context handoff notice. (verification: renderer)
- AC7 — The script never overwrites, deletes or follows a link, and skips and reports files that are still downloading, in use or changed since the plan, on macOS and Windows. (verification: unit)
- AC8 — When `apply` is stopped or fails midway, `status` lists exactly the files already moved, and `undo` puts them back or reports the ones it left. (verification: unit)
- AC9 — In `auto`, the mode Cherry Assistant starts in, `apply`, `undo` and unrecognized calls to the script ask for approval and the other commands do not; in `default` every command still asks; in Full Access `apply` and `undo` run without a card, also while the content rule is on. (verification: unit)
- AC10 — The approval card for this skill first states the operation, file count and folder computed by the app, keeps the command behind View command, and falls back to the current card when the plan cannot be read. (verification: renderer)
- AC11 — While the content rule is on, file reads, commands, MCP tools, and calls from subagents and code mode ask first in every permission mode unless they are on the fixed list or only read a file the user attached; an unknown call or a failed check asks, and a denied call returns no contents. (verification: unit)
- AC12 — Tidy and rename run on a computer without Python and make no download, and the invoice sheet opens in Excel or is delivered as a CSV with an explanation. (verification: packaged artifact)
- AC13 — Execution steps are expanded by default during a guide task and unchanged in every other conversation. (verification: renderer)
- AC14 — At 520 × 600, with keyboard only, with a screen reader and with reduced motion, every choice can be reached, understood and used. (verification: Electron)
- AC15 — Events contain only the choice and whether each listed step happened, and none are sent without consent. (verification: unit)
- AC16 — The guide is on without any setting for the users described in AC1, and does not start when the app runs with `CS_NEW_USER_GUIDE=0`. (verification: unit)
- AC17 — The three choices after a plan appear only while the newest saved plan has been shown and not applied; Go ahead and Leave it for now send at once, and Let me change it only focuses the composer; a task run that settles without such a plan offers only Leave it for now and ×. (verification: renderer)
- AC18 — For every command, in success and failure, the script describes a file only by name, size, date and whether it is a duplicate; marker text placed in file contents, attributes or a broken plan never appears in its output, record or list, on macOS and Windows. (verification: unit)
- AC19 — Once tidy or rename was picked, the content rule is on before the first model request, whatever happened to the text, the skill chip, the draft or the choices in between, including a declined draft replacement, a later pick of another task and a send from a second window; it stays on after an error, a stop, a denied card and a restart, and ends only in the listed cases; it is not turned on when only the invoice task was picked. (verification: unit)
- AC20 — The card for a call under the content rule says that contents go to the model if the user allows it, and allowing one call does not allow the next. (verification: renderer)
- AC21 — With marker text in every file of the folder, project instruction files included, no model request of a tidy or rename task contains it unless the user allowed a call or added the file, also when the user picked invoices in between and kept the old draft. (verification: Electron)
- AC22 — `apply` runs only the newest plan shown before the user's latest message; a plan that was changed, was saved after that message, or comes from a run that failed or was stopped is refused in every permission mode, also after a restart. (verification: unit)

## Risks

- The free model may not follow the skill reliably. The guide is on before a full round of test runs is done, so a user may be the first to meet a hard failure, and stopping it for everyone takes a fix release. The fixed script limits what a mistake can do.
- Names, sizes and dates can be private too. The line says they are sent, and the user presses send.
- The content rule adds cards if the model tries other tools. More than one card fails a test run, so the runs show how often this happens, but users may see it first.
- If a task stalls, or the user picks Tidy or Rename and then asks for something else in the same conversation, the rule keeps asking until they pick Leave it for now or ×.
- Two confirmations take longer than one, and a changed plan has to be shown again. This is accepted for a task that moves the user's own files.
- A nearly empty Downloads folder gives a poor first result. The user can choose something else, and the greeting promises no result.
- The macOS prompt for Downloads can be denied. The reply explains how to allow it, but the user may leave there.
- If Cherry Cloud sign-in is not kept in onboarding after the experiment, nothing starts the guide.
