# Agent Note: Nested assistant groups in Chat

Status: proposed

English | [中文](2026-12-16-nested-assistant-groups.zh.md)

## Problem

Chat can organize assistants into one level of groups. People with many assistants cannot divide a broad group such as Work into smaller folders. `Group` has a type and order key but no parent, and each assistant belongs to at most one group. Topic and session groups share the same service but are not part of this request.

## Proposal

- Add an optional parent reference for assistant groups. Migrate every existing group as a root without changing IDs, membership, names or order. An assistant still belongs to one group or is ungrouped. Topic and session groups remain flat.
- Put parent validation and sibling ordering in the main-process Group service. Use an atomic operation for each move: keep stable IDs, order within the destination parent, reject missing parents, wrong group types, self-parenting and moves into a descendant. Keep duplicate names valid and identify move targets by path and ID. Legacy imports by group name still resolve root groups only.
- In Chat's assistant group view, use the same tree presentation in each layout that displays assistant groups. Show empty folders as destinations. Allow creating at root or inside an existing folder, renaming, expanding or collapsing, reordering siblings, and moving assistants and folders. Offer drag and drop and keyboard-accessible move actions with the same validation. Keep expansion state by stable folder ID and show ancestor paths when needed to distinguish same-name destinations. Existing pinned and ungrouped assistant behavior stays intact.
- Deleting a folder removes only that folder. After confirmation, move its direct assistants and child folders to its parent in the same transaction. At root, direct assistants become ungrouped and child folders become roots. Preserve the child folders' relative order and contents. The action never deletes assistants or their conversations. Describe these effects in the confirmation. Keep folder membership and order consistent in other open Chat windows after any change.

## Alternatives considered

- Encode hierarchy in group names or renderer preferences. This avoids a database migration but makes rename, duplicate names, migration and cross-window moves unreliable.
- Enable nesting for every group type. This widens the change to unrelated Topic and Agent Session views; keep those contracts flat.
- Delete entire subtrees or restrict deletion to empty folders. The first risks losing organization and the second makes people move every item manually. Promote direct children and keep assistants and conversations instead.

## Acceptance criteria

- AC1 — Upgrading a populated database preserves existing assistant groups as roots, including group IDs, assistant membership and order; topic and session grouping and legacy assistant import still behave as before. (verification: unit)
- AC2 — Creating and moving folders across three levels persists sibling order and keeps members with their folder. A missing, cross-type, self or descendant parent is rejected without changing membership or order. (verification: unit)
- AC3 — Every Chat layout that displays assistant groups shows a consistent tree, including empty folders. Users can expand, collapse, create, rename, and move an assistant or a folder with drag and drop or keyboard-accessible actions, including to root. Reopening Chat preserves folder order and expansion. (verification: Electron)
- AC4 — After confirming deletion of a non-empty nested or root folder, only that folder disappears; direct assistants and child folders move to the proposed destinations without losing conversations, descendants, or child order. Another open Chat window shows the same result. (verification: Electron)
- AC5 — At a narrow viewport with long or duplicate folder names, users can distinguish destinations by path, operate the tree without a mouse, and receive localized confirmation or errors. Include a promotion case where duplicate folders share identical ancestor paths (for example, deleting `Work/Archive` promotes `Research` beside an existing `Work/Research`): both must stay distinguishable by tree position or ordinal, and moves must target the stable ID rather than the name. (verification: Electron)

## Risks

- Group data is shared with selectors and catalog management. Consumers that remain flat must show nested folder paths where they select a single assistant group; update and test those reads without expanding their management scope.
- Guard moves in the service as well as the renderer. A stale drag target or concurrent deletion must not produce a cycle or lose an item. Cover existing databases, restored data and multiple windows before marking the spec implemented.
