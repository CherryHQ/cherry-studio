CREATE TABLE `mcp_tool` (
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
INSERT INTO `plugin` (`id`, `source`, `enabled`, `created_at`, `updated_at`)
SELECT `id`, `source`, `install_state` = 'installed-enabled', `created_at`, `updated_at`
FROM `plugin_installation`;
--> statement-breakpoint
INSERT OR IGNORE INTO `plugin` (`id`, `source`, `enabled`, `created_at`, `updated_at`)
SELECT `plugin_id`, 'builtin',
       CASE WHEN `plugin_id` IN ('builtin.github', 'builtin.vcs') THEN 0 ELSE 1 END,
       MIN(`created_at`), MAX(`updated_at`)
FROM (
  SELECT `plugin_id`, `created_at`, `updated_at` FROM `plugin_kv`
  UNION ALL
  SELECT `plugin_id`, `created_at`, `updated_at` FROM `plugin_entity_state`
  UNION ALL
  SELECT `plugin_id`, `created_at`, `updated_at` FROM `plugin_secret`
)
WHERE `plugin_id` LIKE 'builtin.%'
GROUP BY `plugin_id`;
--> statement-breakpoint
DELETE FROM `plugin_kv` WHERE `plugin_id` NOT IN (SELECT `id` FROM `plugin`);
--> statement-breakpoint
DELETE FROM `plugin_entity_state` WHERE `plugin_id` NOT IN (SELECT `id` FROM `plugin`);
--> statement-breakpoint
DELETE FROM `plugin_secret` WHERE `plugin_id` NOT IN (SELECT `id` FROM `plugin`);
--> statement-breakpoint
INSERT INTO `mcp_tool` (`server_id`, `tool_name`, `enabled`, `auto_approve`)
SELECT `server_id`, `tool_name`, MIN(`enabled`), MIN(`auto_approve`)
FROM (
  SELECT `s`.`id` AS `server_id`, `item`.`value` AS `tool_name`, 0 AS `enabled`, NULL AS `auto_approve`
  FROM `mcp_server` `s`, json_each(`s`.`disabled_tools`) `item` WHERE `item`.`type` = 'text'
  UNION ALL
  SELECT `s`.`id`, `item`.`value`, NULL, 0
  FROM `mcp_server` `s`, json_each(`s`.`disabled_auto_approve_tools`) `item` WHERE `item`.`type` = 'text'
)
GROUP BY `server_id`, `tool_name`;
--> statement-breakpoint
-- In a saved denylist, an omitted preset tool was explicitly allowed.
WITH preset(name, names) AS (
  VALUES ('@cherry/filesystem', '["write","edit","delete"]'),
         ('@cherry/kling', '["text_to_image","image_to_image","text_to_video","image_to_video","omni_ref_video","motion_control","text_to_audio","audio_edit","draft_to_final_video","element_delete","voice_delete"]')
)
INSERT INTO `mcp_tool` (`server_id`, `tool_name`, `auto_approve`)
SELECT `s`.`id`, `tool`.`value`, 1
FROM `mcp_server` `s` JOIN preset `p` ON `p`.`name` = CASE WHEN `s`.`name` = '@cherry/kling-cn' THEN '@cherry/kling' ELSE `s`.`name` END
JOIN json_each(`p`.`names`) `tool`
WHERE `s`.`install_source` = 'builtin' AND json_type(`s`.`disabled_auto_approve_tools`) = 'array'
ON CONFLICT(`server_id`, `tool_name`) DO UPDATE SET `auto_approve` = 1 WHERE `mcp_tool`.`auto_approve` IS NULL;
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_plugin_component` (
	`id` text PRIMARY KEY NOT NULL,
	`plugin_id` text NOT NULL,
	`kind` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`component_key` text NOT NULL,
	`target_id` text,
	`relative_path` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "plugin_component_kind_check" CHECK("__new_plugin_component"."kind" IN ('skill', 'mcp', 'mini_app'))
);
--> statement-breakpoint
INSERT INTO `__new_plugin_component`("id", "plugin_id", "kind", "enabled", "component_key", "target_id", "relative_path", "created_at", "updated_at")
SELECT c."id", c."plugin_id", c."kind",
       CASE
         WHEN c."kind" = 'mcp' THEN COALESCE((SELECT `is_active` FROM `mcp_server` WHERE `id` = c."target_id"), 0)
         WHEN c."kind" = 'skill' THEN COALESCE((SELECT `is_enabled` FROM `agent_global_skill` WHERE `id` = c."target_id"), 0)
         ELSE 1
       END,
       c."component_key", c."target_id", c."relative_path", c."created_at", c."updated_at"
FROM `plugin_component` c;--> statement-breakpoint
DROP TABLE `plugin_component`;--> statement-breakpoint
ALTER TABLE `__new_plugin_component` RENAME TO `plugin_component`;--> statement-breakpoint
CREATE UNIQUE INDEX `plugin_component_plugin_kind_key_unique` ON `plugin_component` (`plugin_id`,`kind`,`component_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `plugin_component_kind_target_unique` ON `plugin_component` (`kind`,`target_id`);--> statement-breakpoint
INSERT OR IGNORE INTO `plugin_component` (`id`, `plugin_id`, `kind`, `enabled`, `component_key`, `target_id`, `relative_path`, `created_at`, `updated_at`)
SELECT 'backfill-mcp-' || `s`.`id`, `s`.`source_plugin_id`, 'mcp', `s`.`is_active`, `s`.`id`, `s`.`id`, NULL, `s`.`created_at`, `s`.`updated_at`
FROM `mcp_server` `s`
WHERE `s`.`source_plugin_id` IS NOT NULL
  AND EXISTS (SELECT 1 FROM `plugin` `p` WHERE `p`.`id` = `s`.`source_plugin_id`)
  AND NOT EXISTS (SELECT 1 FROM `plugin_component` `c` WHERE `c`.`kind` = 'mcp' AND `c`.`target_id` = `s`.`id`);
--> statement-breakpoint
INSERT OR IGNORE INTO `plugin_component` (`id`, `plugin_id`, `kind`, `enabled`, `component_key`, `target_id`, `relative_path`, `created_at`, `updated_at`)
SELECT 'backfill-skill-' || `s`.`id`, `s`.`source_plugin_id`, 'skill', `s`.`is_enabled`, lower(`s`.`folder_name`), `s`.`id`, NULL, `s`.`created_at`, `s`.`updated_at`
FROM `agent_global_skill` `s`
WHERE `s`.`source_plugin_id` IS NOT NULL
  AND EXISTS (SELECT 1 FROM `plugin` `p` WHERE `p`.`id` = `s`.`source_plugin_id`)
  AND NOT EXISTS (SELECT 1 FROM `plugin_component` `c` WHERE `c`.`kind` = 'skill' AND `c`.`target_id` = `s`.`id`);
--> statement-breakpoint
DROP INDEX `agent_global_skill_source_plugin_id_idx`;--> statement-breakpoint
ALTER TABLE `agent_global_skill` DROP COLUMN `source_plugin_id`;--> statement-breakpoint
DROP INDEX `mcp_server_source_plugin_id_idx`;--> statement-breakpoint
ALTER TABLE `mcp_server` DROP COLUMN `disabled_tools`;--> statement-breakpoint
ALTER TABLE `mcp_server` DROP COLUMN `disabled_auto_approve_tools`;--> statement-breakpoint
ALTER TABLE `mcp_server` DROP COLUMN `source_plugin_id`;--> statement-breakpoint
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
CREATE TABLE `__new_plugin_entity_state` (
	`plugin_id` text NOT NULL,
	`entity_type` text NOT NULL,
	`entity_id` text NOT NULL,
	`namespace` text NOT NULL,
	`key` text NOT NULL,
	`value_json` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`plugin_id`, `entity_type`, `entity_id`, `namespace`, `key`),
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_plugin_entity_state`("plugin_id", "entity_type", "entity_id", "namespace", "key", "value_json", "revision", "created_at", "updated_at") SELECT "plugin_id", "entity_type", "entity_id", "namespace", "key", "value_json", "revision", "created_at", "updated_at" FROM `plugin_entity_state`;--> statement-breakpoint
DROP TABLE `plugin_entity_state`;--> statement-breakpoint
ALTER TABLE `__new_plugin_entity_state` RENAME TO `plugin_entity_state`;--> statement-breakpoint
CREATE INDEX `plugin_entity_state_entity_idx` ON `plugin_entity_state` (`entity_type`,`entity_id`);--> statement-breakpoint
CREATE INDEX `plugin_entity_state_plugin_entity_ns_idx` ON `plugin_entity_state` (`plugin_id`,`entity_type`,`namespace`,`entity_id`);--> statement-breakpoint
CREATE TABLE `__new_plugin_kv` (
	`plugin_id` text NOT NULL,
	`key` text NOT NULL,
	`value_json` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`plugin_id`, `key`),
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_plugin_kv`("plugin_id", "key", "value_json", "revision", "created_at", "updated_at") SELECT "plugin_id", "key", "value_json", "revision", "created_at", "updated_at" FROM `plugin_kv`;--> statement-breakpoint
DROP TABLE `plugin_kv`;--> statement-breakpoint
ALTER TABLE `__new_plugin_kv` RENAME TO `plugin_kv`;--> statement-breakpoint
CREATE TABLE `__new_plugin_secret` (
	`plugin_id` text NOT NULL,
	`key` text NOT NULL,
	`secret_value` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`plugin_id`, `key`),
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_plugin_secret`("plugin_id", "key", "secret_value", "created_at", "updated_at") SELECT "plugin_id", "key", "secret_value", "created_at", "updated_at" FROM `plugin_secret`;--> statement-breakpoint
DROP TABLE `plugin_secret`;--> statement-breakpoint
ALTER TABLE `__new_plugin_secret` RENAME TO `plugin_secret`;--> statement-breakpoint
PRAGMA foreign_keys=ON;