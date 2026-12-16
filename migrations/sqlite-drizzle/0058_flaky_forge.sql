CREATE TABLE `mcp_event_cursor` (
	`schedule_id` text PRIMARY KEY NOT NULL,
	`server_id` text,
	`server_key` text NOT NULL,
	`cursor` text,
	`recent_event_ids` text,
	`pending_batch` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`schedule_id`) REFERENCES `job_schedule`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`server_id`) REFERENCES `mcp_server`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `mcp_event_cursor_server_id_idx` ON `mcp_event_cursor` (`server_id`);