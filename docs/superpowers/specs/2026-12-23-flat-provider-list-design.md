# Flat provider list in Model Services settings

Show one row per matching provider, even when multiple providers share a preset. Remove group headers, indentation and expansion state. Reuse the flat list and its existing ordering: enabled providers first, saved order within each status. Do not keep providers with the same preset adjacent; that would prevent independent placement.

Keep selection, search, filters and the details pane unchanged. Offer the existing add-another action on each eligible preset row. No stored data changes are needed.

Verify with two providers sharing a preset and a third between them: all three must be directly selectable in order. Dragging one must not move the other as a block. Check search, status filtering, add-another and failed reorder recovery against the existing flat-list behavior.
