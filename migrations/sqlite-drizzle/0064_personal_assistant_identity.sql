CREATE TABLE `personal_assistant` (
	`scope` text PRIMARY KEY NOT NULL,
	`agent_id` text,
	`main_session_id` text,
	FOREIGN KEY (`agent_id`) REFERENCES `agent`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`main_session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "personal_assistant_global_scope_check" CHECK("personal_assistant"."scope" = 'global')
);
--> statement-breakpoint
ALTER TABLE `agent_session` ADD `purpose` text DEFAULT 'ordinary' NOT NULL;