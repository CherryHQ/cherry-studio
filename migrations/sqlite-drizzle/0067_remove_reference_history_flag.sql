-- Retire the legacy projection_state.referenceHistory flag; handoffStatus and
-- handoffCutoffMessageId now own the one-shot reference-history delivery state.
UPDATE `agent_session_context`
SET `projection_state` = json_remove(`projection_state`, '$.referenceHistory')
WHERE `projection_state` IS NOT NULL
  AND json_extract(`projection_state`, '$.referenceHistory') IS NOT NULL;
