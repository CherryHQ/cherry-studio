# Git

Clone repositories, switch branches and review local changes without leaving Cherry Studio.

English | [中文](README.zh.md)

## Start with a repository

Install Git on your machine and make sure the `git` command is available to Cherry Studio. Enable the plugin in **Plugins**. Open a local project that already uses Git, or choose **Git** when creating a project to clone a repository.

Use the branch picker to switch branches. To work in parallel, create a separate worktree for a task. Check the branch and working directory before committing changes.

## Review a change

In **Overview**, hover over **Changes** or focus it with the keyboard to see added and removed lines by category. Select the row to open the same comparison in the diff viewer. The comparison can include commits already on your branch.

Choose **Commit** or **Commit & push** from the row’s **…** menu. Cherry sends relative file names, change types and line counts for local edits to your quick model. It uses the default chat model if you have no quick model. You can change the prompt in Git settings. Edit the suggestion or enter your own message. Confirming commits all local changes, including new files. If the push fails, use **Push** to retry with the existing commit.

The plugin uses your local Git configuration and credentials for remote operations. Access to private repositories requires the same permissions as a clone from the terminal.

For pull requests, reviews and CI checks, install the separate GitHub plugin.
