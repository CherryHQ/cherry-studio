CREATE TABLE `mcp_tool_override` (
	`server_id` text NOT NULL,
	`tool_name` text NOT NULL,
	`enabled` integer,
	`auto_approve` integer,
	PRIMARY KEY(`server_id`, `tool_name`),
	FOREIGN KEY (`server_id`) REFERENCES `mcp_server`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `plugin` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `mcp_server` ADD `is_session` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `plugin_component` ADD `enabled` integer DEFAULT true NOT NULL;