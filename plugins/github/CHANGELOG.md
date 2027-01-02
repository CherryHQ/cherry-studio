# GitHub release history

English | [中文](CHANGELOG.zh.md)

## 1.1.7

- Carry the mergeable and merge state of a worktree's pull request, so a PR with conflicts shows "has conflicts" in the session instead of a success-coloured "In Progress".

## 1.1.6

- Fix opening the pinned commit diff from a PR badge for a logged-in non-default GitHub Enterprise PR when another host is configured as default.
- Clicking a session badge with multiple linked pull requests now opens the pull request list in the right panel instead of jumping straight to the first pull request detail. Single pull request badges continue to open the detail view directly.

## 1.1.5

- Restrict open pull request target branch hints to remotes pointing to the pull request's target repository so fork workspaces do not fall back to a same-named branch on `origin`.

## 1.1.4

- Sync the open pull request's base branch to the Git comparison target automatically without overriding a manual selection, and clear the hint once no open pull request remains.

## 1.1.3

- Pull request badges now show a single status icon. On supported desktops, click a badge to open the pull request in the right panel and see its number and state in the tab. Hover over the badge for check results.

## 1.1.2

- Show list skeletons while pull requests and issues load instead of a generic spinner.
- Show GitHub avatars in pull requests and issues. When an image is unavailable, the user's initial stays visible.
- Keep pull request links in Overview bound to the selected review when other plugins provide commands.

## 1.1.1

- Open a pull request from its entire overview row. Long titles wrap above the PR number and check status. Filtering appears when there are multiple reviews.

## 1.1.0

- Review pull requests and edit issues in the restored inbox and detail views.
- Refresh the affected pull request across open views while keeping unsent drafts.
- Keep review sessions and worktree changes current across windows.

## 1.0.0

- Connect a GitHub CLI account to browse repositories, pull requests and CI checks.
- Bring review context into an agent conversation.
