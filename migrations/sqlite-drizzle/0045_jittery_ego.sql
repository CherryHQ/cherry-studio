PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_agent_session_tool_output` (
	`message_id` text NOT NULL,
	`tool_call_id` text NOT NULL,
	`part_id` text DEFAULT '' NOT NULL,
	`session_id` text NOT NULL,
	`output` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`message_id`, `tool_call_id`, `part_id`),
	FOREIGN KEY (`message_id`) REFERENCES `agent_session_message`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_agent_session_tool_output`("message_id", "tool_call_id", "part_id", "session_id", "output", "created_at", "updated_at") SELECT "message_id", "tool_call_id", '', "session_id", "output", "created_at", "updated_at" FROM `agent_session_tool_output`;--> statement-breakpoint
DROP TABLE `agent_session_tool_output`;--> statement-breakpoint
ALTER TABLE `__new_agent_session_tool_output` RENAME TO `agent_session_tool_output`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `agent_session_tool_output_session_idx` ON `agent_session_tool_output` (`session_id`);