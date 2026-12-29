ALTER TABLE `agent_session` ADD `delegated_by_session_id` text REFERENCES agent_session(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `agent_session` ADD `is_delegated_subagent` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_session` ADD `subagent_delegation` text;--> statement-breakpoint
CREATE INDEX `agent_session_delegated_by_idx` ON `agent_session` (`delegated_by_session_id`);--> statement-breakpoint
CREATE INDEX `agent_session_is_delegated_subagent_idx` ON `agent_session` (`is_delegated_subagent`) WHERE "agent_session"."is_delegated_subagent" = 1;