CREATE TABLE `local_runtime` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`preset_id` text,
	`current_provider_id` text NOT NULL,
	`enabled` integer NOT NULL,
	`default_model` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`current_provider_id`) REFERENCES `agent_provider`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `local_runtime_provider_idx` ON `local_runtime` (`current_provider_id`);--> statement-breakpoint
CREATE INDEX `local_runtime_preset_idx` ON `local_runtime` (`preset_id`);--> statement-breakpoint
INSERT INTO `local_runtime` (
	`id`,
	`name`,
	`preset_id`,
	`current_provider_id`,
	`enabled`,
	`default_model`,
	`created_at`,
	`updated_at`,
	`deleted_at`
)
WITH ranked AS (
	SELECT
		b.`provider_id` AS `provider_id`,
		b.`agent_id` AS `agent_id`,
		b.`enabled` AS `binding_enabled`,
		b.`model` AS `model`,
		a.`name` AS `agent_name`,
		a.`deleted_at` AS `agent_deleted_at`,
		CASE
			WHEN json_valid(a.`configuration`) AND coalesce(json_extract(a.`configuration`, '$.local_profile'), 0) = 1 THEN 0
			ELSE 1
		END AS `is_base`,
		ap.`preset_id` AS `preset_id`,
		ap.`created_at` AS `provider_created_at`,
		ap.`updated_at` AS `provider_updated_at`,
		ROW_NUMBER() OVER (
			PARTITION BY b.`provider_id`
			ORDER BY
				CASE
					WHEN json_valid(a.`configuration`) AND coalesce(json_extract(a.`configuration`, '$.local_profile'), 0) = 1 THEN 1
					ELSE 0
				END ASC,
				CASE WHEN a.`deleted_at` IS NULL THEN 0 ELSE 1 END ASC,
				a.`created_at` ASC,
				b.`agent_id` ASC
		) AS `rn`
	FROM `agent_provider_binding` b
	INNER JOIN `agent` a ON a.`id` = b.`agent_id`
	INNER JOIN `agent_provider` ap ON ap.`id` = b.`provider_id`
)
SELECT
	CASE
		WHEN `preset_id` IS NULL
			AND `is_base` = 1
			AND NOT EXISTS (SELECT 1 FROM `agent_provider` ap2 WHERE ap2.`id` = ranked.`agent_id`)
		THEN `agent_id`
		ELSE `provider_id`
	END AS `id`,
	CASE
		WHEN `is_base` = 1 AND length(trim(`agent_name`)) > 0 THEN `agent_name`
		WHEN `preset_id` IS NOT NULL THEN `preset_id`
		ELSE coalesce(nullif(trim(`agent_name`), ''), 'Custom ACP')
	END AS `name`,
	`preset_id`,
	`provider_id` AS `current_provider_id`,
	CASE
		WHEN `is_base` = 1 AND `agent_deleted_at` IS NULL AND `binding_enabled` = 1 THEN 1
		ELSE 0
	END AS `enabled`,
	`model` AS `default_model`,
	`provider_created_at` AS `created_at`,
	`provider_updated_at` AS `updated_at`,
	CASE
		WHEN `preset_id` IS NOT NULL THEN NULL
		WHEN `is_base` = 1 THEN NULL
		ELSE `provider_updated_at`
	END AS `deleted_at`
FROM ranked
WHERE `rn` = 1;--> statement-breakpoint
UPDATE `agent`
SET `disabled_tools` = json_insert(
	CASE WHEN json_valid(`disabled_tools`) AND json_type(`disabled_tools`) = 'array' THEN `disabled_tools` ELSE '[]' END,
	'$[#]',
	'mcp__browser'
)
WHERE `id` IN (
	SELECT b.`agent_id`
	FROM `agent_provider_binding` b
	INNER JOIN `agent_provider` ap ON ap.`id` = b.`provider_id`
	WHERE b.`browser_control` IN ('disabled', 'readonly') OR (b.`browser_control` IS NULL AND ap.`preset_id` IS NULL)
)
AND NOT EXISTS (
	SELECT 1
	FROM json_each(CASE WHEN json_valid(`agent`.`disabled_tools`) AND json_type(`agent`.`disabled_tools`) = 'array' THEN `agent`.`disabled_tools` ELSE '[]' END)
	WHERE value = 'mcp__browser'
);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_agent_provider_binding` (
	`agent_id` text PRIMARY KEY NOT NULL,
	`runtime_id` text NOT NULL,
	`enabled` integer NOT NULL,
	`model` text,
	FOREIGN KEY (`agent_id`) REFERENCES `agent`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`runtime_id`) REFERENCES `local_runtime`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
INSERT INTO `__new_agent_provider_binding`("agent_id", "runtime_id", "enabled", "model")
SELECT
	b.`agent_id`,
	lr.`id`,
	CASE
		WHEN json_valid(a.`configuration`) AND coalesce(json_extract(a.`configuration`, '$.local_profile'), 0) = 1 THEN b.`enabled`
		ELSE 1
	END,
	b.`model`
FROM `agent_provider_binding` b
INNER JOIN `agent` a ON a.`id` = b.`agent_id`
INNER JOIN `local_runtime` lr ON lr.`current_provider_id` = b.`provider_id`;--> statement-breakpoint
DROP TABLE `agent_provider_binding`;--> statement-breakpoint
ALTER TABLE `__new_agent_provider_binding` RENAME TO `agent_provider_binding`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `agent_provider_binding_runtime_idx` ON `agent_provider_binding` (`runtime_id`);--> statement-breakpoint
UPDATE `agent`
SET `configuration` = json_remove(`configuration`, '$.local_profile')
WHERE json_valid(`configuration`) AND json_extract(`configuration`, '$.local_profile') IS NOT NULL;
