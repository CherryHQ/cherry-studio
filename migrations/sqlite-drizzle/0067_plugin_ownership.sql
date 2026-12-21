PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_plugin_component` (
	`id` text PRIMARY KEY NOT NULL,
	`plugin_id` text NOT NULL,
	`kind` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`component_key` text NOT NULL,
	`target_id` text NOT NULL,
	`relative_path` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "plugin_component_kind_check" CHECK("__new_plugin_component"."kind" IN ('skill', 'mcp', 'mini_app'))
);
--> statement-breakpoint
INSERT INTO `__new_plugin_component`("id", "plugin_id", "kind", "enabled", "component_key", "target_id", "relative_path", "created_at", "updated_at") SELECT "id", "plugin_id", "kind", "enabled", "component_key", "target_id", "relative_path", "created_at", "updated_at" FROM `plugin_component`;--> statement-breakpoint
DROP TABLE `plugin_component`;--> statement-breakpoint
ALTER TABLE `__new_plugin_component` RENAME TO `plugin_component`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `plugin_component_plugin_kind_key_unique` ON `plugin_component` (`plugin_id`,`kind`,`component_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `plugin_component_kind_target_unique` ON `plugin_component` (`kind`,`target_id`);--> statement-breakpoint
CREATE TABLE `__new_plugin_installation` (
	`id` text PRIMARY KEY NOT NULL,
	`source_url` text,
	`commit_sha` text,
	`version` text,
	`digest` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`id`) REFERENCES `plugin`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_plugin_installation`("id", "source_url", "commit_sha", "version", "digest", "created_at", "updated_at") SELECT "id", "source_url", "commit_sha", "version", "digest", "created_at", "updated_at" FROM `plugin_installation`;--> statement-breakpoint
DROP TABLE `plugin_installation`;--> statement-breakpoint
ALTER TABLE `__new_plugin_installation` RENAME TO `plugin_installation`;--> statement-breakpoint
ALTER TABLE `mcp_server` DROP COLUMN `disabled_tools`;--> statement-breakpoint
ALTER TABLE `mcp_server` DROP COLUMN `disabled_auto_approve_tools`;