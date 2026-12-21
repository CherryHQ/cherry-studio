-- Keep the exact deletion count local to the upgrade connection for optional compaction.
CREATE TEMP TABLE agent_history_cleanup (removed INTEGER NOT NULL);
--> statement-breakpoint
DELETE FROM agent_session_message_part
WHERE NOT EXISTS (SELECT 1 FROM agent_session_message m WHERE m.id = agent_session_message_part.message_id)
   OR NOT EXISTS (SELECT 1 FROM agent_session s WHERE s.id = agent_session_message_part.session_id);
--> statement-breakpoint
INSERT INTO agent_history_cleanup VALUES (changes());
--> statement-breakpoint
DELETE FROM agent_session_tool_output
WHERE NOT EXISTS (SELECT 1 FROM agent_session_message m WHERE m.id = agent_session_tool_output.message_id)
   OR NOT EXISTS (SELECT 1 FROM agent_session s WHERE s.id = agent_session_tool_output.session_id);
--> statement-breakpoint
UPDATE agent_history_cleanup SET removed = removed + changes();
--> statement-breakpoint
DELETE FROM agent_session_context_checkpoint
WHERE NOT EXISTS (SELECT 1 FROM agent_session_context c WHERE c.id = agent_session_context_checkpoint.context_id)
   OR NOT EXISTS (SELECT 1 FROM agent_session_message m WHERE m.id = agent_session_context_checkpoint.message_id);
--> statement-breakpoint
UPDATE agent_history_cleanup SET removed = removed + changes();
