-- Normalize historical tier defaults: agents created before tiers were editable received
-- `plan_model`/`small_model` copied from the primary model, where a non-empty tier now
-- means an explicit pin that survives primary changes. Clearing a tier that still equals
-- the primary preserves its current resolution (empty follows the primary) while restoring
-- follow-primary behavior for the next primary change — except for agents with a session
-- whose model overrides the agent default: such a session resolves a non-empty tier to
-- the agent default, so clearing would silently move its Sonnet/Haiku aliases to the
-- session model. Those agents keep their tiers; the values stay visible and editable in
-- the agent editor. Deliberate pins made in the editor after this migration are
-- unaffected: they are written after it has run.
UPDATE `agent` SET `plan_model` = NULL WHERE `plan_model` IS NOT NULL AND `plan_model` = `model` AND NOT EXISTS (SELECT 1 FROM `agent_session` WHERE `agent_session`.`agent_id` = `agent`.`id` AND `agent_session`.`model` IS NOT NULL AND `agent_session`.`model` <> `agent`.`model`);
--> statement-breakpoint
UPDATE `agent` SET `small_model` = NULL WHERE `small_model` IS NOT NULL AND `small_model` = `model` AND NOT EXISTS (SELECT 1 FROM `agent_session` WHERE `agent_session`.`agent_id` = `agent`.`id` AND `agent_session`.`model` IS NOT NULL AND `agent_session`.`model` <> `agent`.`model`);
