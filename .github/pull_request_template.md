<!-- Template from https://github.com/kubevirt/kubevirt/blob/main/.github/PULL_REQUEST_TEMPLATE.md?-->
<!--  Thanks for sending a pull request!  Here are some tips for you:
1. Consider creating this PR as draft: https://github.com/CherryHQ/cherry-studio/blob/main/CONTRIBUTING.md
-->

### What this PR does

Before this PR:

After this PR:

<!-- (optional, in `fixes #<issue number>(, fixes #<issue_number>, ...)` format, will close the issue(s) when PR gets merged)*: -->

Fixes #

### Why we need it and why it was done in this way

The following tradeoffs were made:

The following alternatives were considered:

Links to places where the discussion took place: <!-- optional: slack, other GH issue, mailinglist, ... -->

### Agent Note / Spec

<!-- Link the note and Spec PR, or write `N/A — <reason>` for a local/mechanical change. -->

Agent Note:

Spec PR:

Acceptance criteria:

### Verification

<!-- List only evidence actually run. Map Spec work to AC IDs; use Regression/N/A for direct fixes or process changes. -->
<!--
For same-repository development PRs, record pnpm check --pr-tests --base <target> with the head, merge base and results. Document a manual check if no tests match.
Summarize results and gaps here. Link the verification PR Artifact for the tested head, including for text-only checks.
Publish after draft creation and refresh after head changes. See .agents/skills/verification/SKILL.md.
In the report, for each material claim, identify what was checked, the revision, replay steps, and the observed result.
For every user-visible change, include labeled before/after screenshots or a video that shows both states. Use the same scenario and relevant settings on the baseline and PR revisions. Use video when still images cannot show the behavior.
For every performance optimization, provide measured baseline and PR results for the claimed improvement under the same workload and environment. Include the revisions, scenario, measurement method, metric and units, before/after values, and delta. Include sample count and statistic for repeated measurements.
If both apply, include both kinds of evidence. Evidence links must be accessible to reviewers.
-->

-

### Breaking changes

<!-- optional -->

If this PR introduces breaking changes, please describe the changes and the impact on users.

### Special notes for your reviewer

<!-- optional -->

### Checklist

This checklist is not enforcing, but it's a reminder of items that could be relevant to every PR.
Approvers are expected to review this list.

- [ ] Branch: This PR targets `main`
- [ ] PR: The PR description is expressive enough and will help future contributors
- [ ] Code: [Write code that humans can understand](https://en.wikiquote.org/wiki/Martin_Fowler#code-for-humans) and [Keep it simple](https://en.wikipedia.org/wiki/KISS_principle)
- [ ] Refactor: You have [left the code cleaner than you found it (Boy Scout Rule)](https://learning.oreilly.com/library/view/97-things-every/9780596809515/ch08.html)
- [ ] Upgrade: Impact of this change on upgrade flows was considered and addressed if required
- [ ] Documentation: A [user-guide update](https://cherryai.com/docs) was considered and is present (link) or not required. Check this only when the PR introduces or changes a user-facing feature or behavior.
- [ ] Self-review: I have reviewed my own code (e.g., via [`/gh-pr-review`](/.claude/skills/gh-pr-review/SKILL.md), `gh pr diff`, or GitHub UI) before requesting review from others

### Release note

<!--  Write your release note:
1. Enter your extended release note in the below block. If the PR requires additional action from users switching to the new release, include the string "action required".
2. If no release note is required, just write "NONE".
3. Only include user-facing changes (new features, bug fixes visible to users, UI changes, behavior changes). For CI, maintenance, internal refactoring, build tooling, or other non-user-facing work, write "NONE".
-->

```release-note

```
