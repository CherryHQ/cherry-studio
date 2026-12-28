CREATE TABLE `plugin_component` (
	`id` text PRIMARY KEY NOT NULL,
	`plugin_id` text NOT NULL,
	`kind` text NOT NULL,
	`component_key` text NOT NULL,
	`target_id` text NOT NULL,
	`relative_path` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin_installation`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "plugin_component_kind_check" CHECK("plugin_component"."kind" IN ('skill', 'mcp', 'mini_app'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `plugin_component_plugin_kind_key_unique` ON `plugin_component` (`plugin_id`,`kind`,`component_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `plugin_component_kind_target_unique` ON `plugin_component` (`kind`,`target_id`);--> statement-breakpoint
CREATE INDEX `plugin_component_plugin_id_idx` ON `plugin_component` (`plugin_id`);