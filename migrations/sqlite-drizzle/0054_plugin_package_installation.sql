CREATE TABLE `plugin_installation` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`source_url` text,
	`commit_sha` text,
	`version` text,
	`digest` text NOT NULL,
	`package_path` text NOT NULL,
	`install_state` text DEFAULT 'installed-enabled' NOT NULL,
	`metadata_json` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `plugin_installation_install_state_idx` ON `plugin_installation` (`install_state`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_mcp_server` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`type` text,
	`description` text,
	`base_url` text,
	`command` text,
	`cwd` text,
	`registry_url` text,
	`args` text,
	`env` text,
	`headers` text,
	`provider` text,
	`provider_url` text,
	`logo_url` text,
	`tags` text,
	`long_running` integer,
	`timeout` integer,
	`dxt_version` text,
	`dxt_path` text,
	`reference` text,
	`search_key` text,
	`config_sample` text,
	`disabled_tools` text,
	`disabled_auto_approve_tools` text,
	`skill_permissions` text,
	`should_config` integer,
	`sort_order` integer DEFAULT 0,
	`is_active` integer DEFAULT false NOT NULL,
	`install_source` text,
	`source_plugin_id` text,
	`is_trusted` integer,
	`trusted_at` integer,
	`installed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "mcp_server_type_check" CHECK("__new_mcp_server"."type" IS NULL OR "__new_mcp_server"."type" IN ('stdio', 'sse', 'streamableHttp', 'inMemory')),
	CONSTRAINT "mcp_server_install_source_check" CHECK("__new_mcp_server"."install_source" IS NULL OR "__new_mcp_server"."install_source" IN ('builtin', 'manual', 'ai_assisted', 'protocol', 'plugin', 'unknown'))
);
--> statement-breakpoint
INSERT INTO `__new_mcp_server`("id", "name", "type", "description", "base_url", "command", "cwd", "registry_url", "args", "env", "headers", "provider", "provider_url", "logo_url", "tags", "long_running", "timeout", "dxt_version", "dxt_path", "reference", "search_key", "config_sample", "disabled_tools", "disabled_auto_approve_tools", "skill_permissions", "should_config", "sort_order", "is_active", "install_source", "source_plugin_id", "is_trusted", "trusted_at", "installed_at", "created_at", "updated_at") SELECT "id", "name", "type", "description", "base_url", "command", NULL, "registry_url", "args", "env", "headers", "provider", "provider_url", "logo_url", "tags", "long_running", "timeout", "dxt_version", "dxt_path", "reference", "search_key", "config_sample", "disabled_tools", "disabled_auto_approve_tools", "skill_permissions", "should_config", "sort_order", "is_active", "install_source", NULL, "is_trusted", "trusted_at", "installed_at", "created_at", "updated_at" FROM `mcp_server`;--> statement-breakpoint
DROP TABLE `mcp_server`;--> statement-breakpoint
ALTER TABLE `__new_mcp_server` RENAME TO `mcp_server`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `mcp_server_name_idx` ON `mcp_server` (`name`);--> statement-breakpoint
CREATE INDEX `mcp_server_is_active_idx` ON `mcp_server` (`is_active`);--> statement-breakpoint
CREATE INDEX `mcp_server_sort_order_idx` ON `mcp_server` (`sort_order`);--> statement-breakpoint
CREATE INDEX `mcp_server_source_plugin_id_idx` ON `mcp_server` (`source_plugin_id`);--> statement-breakpoint
ALTER TABLE `agent_global_skill` ADD `source_plugin_id` text;--> statement-breakpoint
CREATE INDEX `agent_global_skill_source_plugin_id_idx` ON `agent_global_skill` (`source_plugin_id`);