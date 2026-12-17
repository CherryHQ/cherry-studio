-- Normalize historical tier defaults: agents created before tiers were editable received
-- `plan_model`/`small_model` copied from the primary model, where a non-empty tier now
-- means an explicit pin that survives primary changes. Clearing a tier that still equals
-- the primary preserves its current resolution exactly (empty follows the primary) while
-- restoring follow-primary behavior for the next primary change. Deliberate pins made in
-- the editor after this migration are unaffected: they are written after it has run.
UPDATE `agent` SET `plan_model` = NULL WHERE `plan_model` IS NOT NULL AND `plan_model` = `model`;
--> statement-breakpoint
UPDATE `agent` SET `small_model` = NULL WHERE `small_model` IS NOT NULL AND `small_model` = `model`;
