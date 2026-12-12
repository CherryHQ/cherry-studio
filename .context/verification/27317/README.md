# Evidence for CherryHQ/cherry-studio#27317

Captured from a real Electron build of `fix/27317-zh-agent-name-placeholder`
(head `985c4f12d7`) with `app.language = zh-CN`, an isolated dev profile, and
the same Playwright driver for both revisions: launch → dismiss the privacy
dialog → agent library → 添加智能体 → read the `名称` input placeholder.

| File | Revision | Shows |
| --- | --- | --- |
| `before-name-field.png` | base values from `94d9d3fa02` | `名称` placeholder `给 Agent 起个名字` |
| `after-name-field.png` | this PR | `名称` placeholder `给智能体起个名字` |
| `before-dialog.png` | base values from `94d9d3fa02` | full `新建智能体` dialog |
| `after-dialog.png` | this PR | full `新建智能体` dialog |
