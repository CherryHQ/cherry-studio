-- Phase 2A + 5A + 6I + 8C + Slow-Query Indexes (regenerated cleanly on top of 0073)
ALTER TABLE `agent` ADD `group_id` text REFERENCES `group`(`id`) ON DELETE SET NULL;--> statement-breakpoint
CREATE INDEX `agent_group_id_idx` ON `agent` (`group_id`);--> statement-breakpoint
ALTER TABLE `agent_session_message` ADD `siblings_group_id` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Phase 5A: Atomic cutover from legacy assistant/topic/message tables into unified
-- agents / system-workspace agent_sessions / agent_session_messages.
-- Designed to avoid 0042 bottlenecks: single-pass set inserts, monolithic window
-- fts_rowid assignment with FTS triggers dropped during bulk load, and zero redundant rewrites.

CREATE TEMP TABLE `cutover_group_map` (
	`old_id` text PRIMARY KEY NOT NULL,
	`new_id` text NOT NULL,
	`target_entity_type` text NOT NULL
);
--> statement-breakpoint
INSERT INTO `cutover_group_map` (`old_id`, `new_id`, `target_entity_type`)
SELECT
	`g`.`id`,
	lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
		substr(lower(hex(randomblob(2))), 2) || '-' ||
		substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
		lower(hex(randomblob(6))),
	CASE `g`.`entity_type` WHEN 'assistant' THEN 'agent' ELSE 'session' END
FROM `group` AS `g`
WHERE `g`.`entity_type` IN ('assistant', 'topic');
--> statement-breakpoint
INSERT INTO `group` (`id`, `entity_type`, `name`, `order_key`, `created_at`, `updated_at`)
SELECT
	`gm`.`new_id`,
	`gm`.`target_entity_type`,
	`g`.`name`,
	`g`.`order_key`,
	`g`.`created_at`,
	`g`.`updated_at`
FROM `cutover_group_map` AS `gm`
INNER JOIN `group` AS `g` ON `g`.`id` = `gm`.`old_id`;
--> statement-breakpoint
INSERT OR IGNORE INTO `agent` (
	`id`,
	`type`,
	`name`,
	`description`,
	`instructions`,
	`model`,
	`plan_model`,
	`small_model`,
	`group_id`,
	`disabled_tools`,
	`configuration`,
	`order_key`,
	`created_at`,
	`updated_at`,
	`deleted_at`
)
SELECT
	`a`.`id`,
	'pi-durable',
	`a`.`name`,
	`a`.`description`,
	`a`.`prompt`,
	`a`.`model_id`,
	NULL,
	NULL,
	`gm`.`new_id`,
	json(
		'["read","write","edit","bash","powershell","codemode"' ||
		CASE WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.enableBrowser') = 0 THEN ',"mcp__browser"' ELSE '' END ||
		CASE WHEN NOT (json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.enableWebSearch') = 1) THEN ',"mcp__cherry-tools__web_search","mcp__cherry-tools__web_fetch"' ELSE '' END ||
		CASE WHEN NOT (json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.enableGenerateImage') = 1) THEN ',"mcp__cherry-tools__generate_image"' ELSE '' END ||
		']'
	),
	CASE
		WHEN NOT json_valid(`a`.`settings`) OR COALESCE(json_extract(`a`.`settings`, '$.replyLanguage.mode'), 'off') NOT IN ('custom', 'inherit')
		THEN json_set(
			json_patch(
				json_object('prompt_mode', 'instructions-only'),
				json_object(
					'avatar', nullif(trim(`a`.`emoji`), ''),
					'temperature', CASE WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.temperature') BETWEEN 0 AND 2 THEN json_extract(`a`.`settings`, '$.temperature') END,
					'enable_temperature', CASE WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.enableTemperature') = 1 THEN json('true') WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.enableTemperature') = 0 THEN json('false') END,
					'top_p', CASE WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.topP') BETWEEN 0 AND 1 THEN json_extract(`a`.`settings`, '$.topP') END,
					'enable_top_p', CASE WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.enableTopP') = 1 THEN json('true') WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.enableTopP') = 0 THEN json('false') END,
					'max_tokens', CASE WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.maxTokens') >= 1 THEN CAST(json_extract(`a`.`settings`, '$.maxTokens') AS INTEGER) END,
					'enable_max_tokens', CASE WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.enableMaxTokens') = 1 THEN json('true') WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.enableMaxTokens') = 0 THEN json('false') END,
					'reasoning_effort', CASE WHEN json_valid(`a`.`settings`) THEN nullif(trim(COALESCE(json_extract(`a`.`settings`, '$.reasoning_effort'), '')), '') END,
					'reasoning_summary', CASE WHEN json_valid(`a`.`settings`) THEN nullif(trim(COALESCE(json_extract(`a`.`settings`, '$.reasoning_summary'), '')), '') END,
					'service_tier', CASE WHEN json_valid(`a`.`settings`) THEN nullif(trim(COALESCE(json_extract(`a`.`settings`, '$.service_tier'), '')), '') END,
					'mcp_mode', CASE WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.mcpMode') IN ('auto', 'manual', 'disabled') THEN json_extract(`a`.`settings`, '$.mcpMode') END,
					'max_tool_calls', CASE WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.maxToolCalls') >= 1 THEN min(1000, CAST(json_extract(`a`.`settings`, '$.maxToolCalls') AS INTEGER)) END,
					'enable_max_tool_calls', CASE WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.enableMaxToolCalls') = 1 THEN json('true') WHEN json_valid(`a`.`settings`) AND json_extract(`a`.`settings`, '$.enableMaxToolCalls') = 0 THEN json('false') END,
					'context_settings', CASE WHEN json_valid(`a`.`settings`) AND json_type(`a`.`settings`, '$.contextSettings') = 'object' THEN json(json_extract(`a`.`settings`, '$.contextSettings')) END
				)
			),
			'$.language',
			NULL
		)
		ELSE json_patch(
			json_object('prompt_mode', 'instructions-only'),
			json_object(
				'avatar', nullif(trim(`a`.`emoji`), ''),
				'temperature', CASE WHEN json_extract(`a`.`settings`, '$.temperature') BETWEEN 0 AND 2 THEN json_extract(`a`.`settings`, '$.temperature') END,
				'enable_temperature', CASE WHEN json_extract(`a`.`settings`, '$.enableTemperature') = 1 THEN json('true') WHEN json_extract(`a`.`settings`, '$.enableTemperature') = 0 THEN json('false') END,
				'top_p', CASE WHEN json_extract(`a`.`settings`, '$.topP') BETWEEN 0 AND 1 THEN json_extract(`a`.`settings`, '$.topP') END,
				'enable_top_p', CASE WHEN json_extract(`a`.`settings`, '$.enableTopP') = 1 THEN json('true') WHEN json_extract(`a`.`settings`, '$.enableTopP') = 0 THEN json('false') END,
				'max_tokens', CASE WHEN json_extract(`a`.`settings`, '$.maxTokens') >= 1 THEN CAST(json_extract(`a`.`settings`, '$.maxTokens') AS INTEGER) END,
				'enable_max_tokens', CASE WHEN json_extract(`a`.`settings`, '$.enableMaxTokens') = 1 THEN json('true') WHEN json_extract(`a`.`settings`, '$.enableMaxTokens') = 0 THEN json('false') END,
				'reasoning_effort', nullif(trim(COALESCE(json_extract(`a`.`settings`, '$.reasoning_effort'), '')), ''),
				'reasoning_summary', nullif(trim(COALESCE(json_extract(`a`.`settings`, '$.reasoning_summary'), '')), ''),
				'service_tier', nullif(trim(COALESCE(json_extract(`a`.`settings`, '$.service_tier'), '')), ''),
				'mcp_mode', CASE WHEN json_extract(`a`.`settings`, '$.mcpMode') IN ('auto', 'manual', 'disabled') THEN json_extract(`a`.`settings`, '$.mcpMode') END,
				'max_tool_calls', CASE WHEN json_extract(`a`.`settings`, '$.maxToolCalls') >= 1 THEN min(1000, CAST(json_extract(`a`.`settings`, '$.maxToolCalls') AS INTEGER)) END,
				'enable_max_tool_calls', CASE WHEN json_extract(`a`.`settings`, '$.enableMaxToolCalls') = 1 THEN json('true') WHEN json_extract(`a`.`settings`, '$.enableMaxToolCalls') = 0 THEN json('false') END,
				'context_settings', CASE WHEN json_type(`a`.`settings`, '$.contextSettings') = 'object' THEN json(json_extract(`a`.`settings`, '$.contextSettings')) END,
				'language', CASE
					WHEN json_extract(`a`.`settings`, '$.replyLanguage.mode') = 'custom'
						AND trim(COALESCE(json_extract(`a`.`settings`, '$.replyLanguage.language'), '')) != ''
					THEN json_extract(`a`.`settings`, '$.replyLanguage.language')
				END
			)
		)
	END,
	`a`.`order_key`,
	`a`.`created_at`,
	`a`.`updated_at`,
	`a`.`deleted_at`
FROM `assistant` AS `a`
LEFT JOIN `cutover_group_map` AS `gm`
	ON `gm`.`old_id` = `a`.`group_id` AND `gm`.`target_entity_type` = 'agent';
--> statement-breakpoint
INSERT OR IGNORE INTO `agent_mcp_server` (`agent_id`, `mcp_server_id`, `created_at`, `updated_at`)
SELECT `am`.`assistant_id`, `am`.`mcp_server_id`, `am`.`created_at`, `am`.`updated_at`
FROM `assistant_mcp_server` AS `am`
INNER JOIN `agent` AS `a` ON `a`.`id` = `am`.`assistant_id`;
--> statement-breakpoint
INSERT OR IGNORE INTO `agent_knowledge_base` (`agent_id`, `knowledge_base_id`, `created_at`, `updated_at`)
SELECT `ak`.`assistant_id`, `ak`.`knowledge_base_id`, `ak`.`created_at`, `ak`.`updated_at`
FROM `assistant_knowledge_base` AS `ak`
INNER JOIN `agent` AS `a` ON `a`.`id` = `ak`.`assistant_id`;
--> statement-breakpoint
INSERT OR IGNORE INTO `agent_avatar_file_ref` (`id`, `file_entry_id`, `source_id`, `created_at`, `updated_at`)
SELECT
	lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
		substr(lower(hex(randomblob(2))), 2) || '-' ||
		substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
		lower(hex(randomblob(6))),
	`af`.`file_entry_id`,
	`af`.`source_id`,
	`af`.`created_at`,
	`af`.`updated_at`
FROM `assistant_avatar_file_ref` AS `af`
INNER JOIN `agent` AS `a` ON `a`.`id` = `af`.`source_id`
WHERE NOT EXISTS (SELECT 1 FROM `agent_avatar_file_ref` AS `existing` WHERE `existing`.`source_id` = `af`.`source_id`);
--> statement-breakpoint
CREATE TEMP TABLE `cutover_topic_workspace` (
	`topic_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`workspace_path` text NOT NULL,
	`order_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `cutover_topic_workspace` (`topic_id`, `workspace_id`, `workspace_path`, `order_key`, `created_at`, `updated_at`)
SELECT
	`t`.`id`,
	lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
		substr(lower(hex(randomblob(2))), 2) || '-' ||
		substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
		lower(hex(randomblob(6))),
	'system://' || strftime('%Y-%m-%d', `t`.`created_at` / 1000, 'unixepoch') || '/' || `t`.`id`,
	`t`.`order_key`,
	`t`.`created_at`,
	`t`.`updated_at`
FROM `topic` AS `t`
WHERE NOT EXISTS (SELECT 1 FROM `agent_session` AS `s` WHERE `s`.`id` = `t`.`id`);
--> statement-breakpoint
INSERT INTO `agent_workspace` (`id`, `name`, `path`, `type`, `order_key`, `created_at`, `updated_at`)
SELECT
	`tw`.`workspace_id`,
	`tw`.`topic_id`,
	`tw`.`workspace_path`,
	'system',
	`tw`.`order_key`,
	`tw`.`created_at`,
	`tw`.`updated_at`
FROM `cutover_topic_workspace` AS `tw`;
--> statement-breakpoint
INSERT OR IGNORE INTO `agent_session` (
	`id`,
	`owner_session_id`,
	`type`,
	`agent_id`,
	`group_id`,
	`model`,
	`local_model`,
	`name`,
	`is_name_manually_edited`,
	`description`,
	`workspace_id`,
	`task_id`,
	`trace_id`,
	`active_node_id`,
	`last_pos`,
	`order_key`,
	`last_activity_at`,
	`created_at`,
	`updated_at`,
	`deleted_at`
)
SELECT
	`t`.`id`,
	NULL,
	'conversation',
	CASE WHEN `t`.`assistant_id` IS NOT NULL AND `a`.`id` IS NOT NULL THEN `t`.`assistant_id` ELSE NULL END,
	`gm`.`new_id`,
	NULL,
	NULL,
	`t`.`name`,
	`t`.`is_name_manually_edited`,
	'',
	`tw`.`workspace_id`,
	NULL,
	`t`.`trace_id`,
	`t`.`active_node_id`,
	0,
	`t`.`order_key`,
	`t`.`last_activity_at`,
	`t`.`created_at`,
	`t`.`updated_at`,
	`t`.`deleted_at`
FROM `topic` AS `t`
INNER JOIN `cutover_topic_workspace` AS `tw` ON `tw`.`topic_id` = `t`.`id`
LEFT JOIN `agent` AS `a` ON `a`.`id` = `t`.`assistant_id`
LEFT JOIN `cutover_group_map` AS `gm` ON `gm`.`old_id` = `t`.`group_id` AND `gm`.`target_entity_type` = 'session';
--> statement-breakpoint
-- Drop FTS triggers during bulk message insert (boot custom SQL recreates them afterwards).
DROP TRIGGER IF EXISTS `agent_session_message_ai`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `agent_session_message_au`;
--> statement-breakpoint
CREATE TEMP TABLE `cutover_fts_watermark` (
	`max_rowid` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `cutover_fts_watermark` (`max_rowid`)
SELECT COALESCE(MAX(`fts_rowid`), 0) FROM `agent_session_message`;
--> statement-breakpoint
CREATE TEMP TABLE `cutover_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`topic_id` text NOT NULL,
	`root_id` text
);
--> statement-breakpoint
INSERT INTO `cutover_messages` (`id`, `topic_id`, `root_id`)
SELECT
	`m`.`id`,
	`m`.`topic_id`,
	`roots`.`root_id`
FROM `message` AS `m`
INNER JOIN `cutover_topic_workspace` AS `tw` ON `tw`.`topic_id` = `m`.`topic_id`
LEFT JOIN (
	SELECT `topic_id`, min(`id`) AS `root_id`
	FROM `message`
	WHERE `role` = 'root' AND `deleted_at` IS NULL
	GROUP BY `topic_id`
) AS `roots` ON `roots`.`topic_id` = `m`.`topic_id`
WHERE `m`.`deleted_at` IS NULL
	AND NOT EXISTS (SELECT 1 FROM `agent_session_message` AS `asm` WHERE `asm`.`id` = `m`.`id`);
--> statement-breakpoint
-- Defensive synthetic root for any legacy topic containing non-root messages without a root row.
CREATE TEMP TABLE `cutover_synthetic_roots` (
	`topic_id` text PRIMARY KEY NOT NULL,
	`root_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `cutover_synthetic_roots` (`topic_id`, `root_id`, `created_at`, `updated_at`)
SELECT
	`t`.`id`,
	lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
		substr(lower(hex(randomblob(2))), 2) || '-' ||
		substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
		lower(hex(randomblob(6))),
	`t`.`created_at`,
	`t`.`updated_at`
FROM `cutover_topic_workspace` AS `tw`
INNER JOIN `topic` AS `t` ON `t`.`id` = `tw`.`topic_id`
WHERE EXISTS (SELECT 1 FROM `cutover_messages` AS `cm` WHERE `cm`.`topic_id` = `tw`.`topic_id` AND `cm`.`root_id` IS NULL);
--> statement-breakpoint
INSERT INTO `agent_session_message` (
	`id`,
	`session_id`,
	`role`,
	`parent_id`,
	`data`,
	`searchable_text`,
	`status`,
	`fts_rowid`,
	`created_at`,
	`updated_at`
)
SELECT
	`sr`.`root_id`,
	`sr`.`topic_id`,
	'root',
	NULL,
	'{}',
	'',
	'success',
	(SELECT `max_rowid` FROM `cutover_fts_watermark`) + row_number() OVER (ORDER BY `sr`.`topic_id`),
	`sr`.`created_at`,
	`sr`.`updated_at`
FROM `cutover_synthetic_roots` AS `sr`;
--> statement-breakpoint
INSERT INTO `agent_session_message` (
	`id`,
	`session_id`,
	`role`,
	`parent_id`,
	`data`,
	`searchable_text`,
	`status`,
	`siblings_group_id`,
	`model_id`,
	`message_snapshot`,
	`stats`,
	`fts_rowid`,
	`created_at`,
	`updated_at`
)
SELECT
	`m`.`id`,
	`m`.`topic_id`,
	`m`.`role`,
	CASE
		WHEN `m`.`role` = 'root' THEN NULL
		WHEN `parent`.`id` IS NOT NULL THEN `parent`.`id`
		ELSE COALESCE(`cm`.`root_id`, `sr`.`root_id`)
	END,
	CASE WHEN json_valid(`m`.`data`) THEN json_remove(`m`.`data`, '$.parts') ELSE '{}' END,
	`m`.`searchable_text`,
	CASE lower(`m`.`status`)
		WHEN 'pending' THEN 'pending'
		WHEN 'error' THEN 'error'
		WHEN 'paused' THEN 'paused'
		ELSE 'success'
	END,
	`m`.`siblings_group_id`,
	`m`.`model_id`,
	`m`.`message_snapshot`,
	`m`.`stats`,
	(SELECT `max_rowid` FROM `cutover_fts_watermark`) + (SELECT count(*) FROM `cutover_synthetic_roots`) + row_number() OVER (ORDER BY `m`.`created_at`, `m`.`id`),
	`m`.`created_at`,
	`m`.`updated_at`
FROM `cutover_messages` AS `cm`
INNER JOIN `message` AS `m` ON `m`.`id` = `cm`.`id`
LEFT JOIN `cutover_messages` AS `parent` ON `parent`.`id` = `m`.`parent_id` AND `parent`.`topic_id` = `m`.`topic_id`
LEFT JOIN `cutover_synthetic_roots` AS `sr` ON `sr`.`topic_id` = `cm`.`topic_id`;
--> statement-breakpoint
DROP TABLE `cutover_synthetic_roots`;
--> statement-breakpoint
INSERT INTO `agent_session_message_part` (
	`id`,
	`message_id`,
	`session_id`,
	`seq`,
	`type`,
	`payload`,
	`pos`,
	`created_at`,
	`updated_at`
)
SELECT
	lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
		substr(lower(hex(randomblob(2))), 2) || '-' ||
		substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
		lower(hex(randomblob(6))),
	`m`.`id`,
	`m`.`topic_id`,
	CAST(`part`.`key` AS integer),
	coalesce(json_extract(`part`.`value`, '$.type'), ''),
	CASE WHEN `part`.`type` IN ('object', 'array') THEN json(`part`.`value`) ELSE `part`.`value` END,
	NULL,
	`m`.`created_at`,
	`m`.`updated_at`
FROM `cutover_messages` AS `cm`
INNER JOIN `message` AS `m` ON `m`.`id` = `cm`.`id`
CROSS JOIN jsonb_each(`m`.`data`, '$.parts') AS `part`
WHERE json_valid(`m`.`data`) AND json_type(`m`.`data`, '$.parts') = 'array';
--> statement-breakpoint
INSERT INTO `agent_session_message_part` (
	`id`,
	`message_id`,
	`session_id`,
	`seq`,
	`type`,
	`payload`,
	`pos`,
	`created_at`,
	`updated_at`
)
SELECT
	lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
		substr(lower(hex(randomblob(2))), 2) || '-' ||
		substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
		lower(hex(randomblob(6))),
	`m`.`id`,
	`m`.`topic_id`,
	COALESCE((SELECT MAX(`p`.`seq`) + 1 FROM `agent_session_message_part` AS `p` WHERE `p`.`message_id` = `m`.`id`), 0),
	'data-compaction-anchor',
	json_object(
		'type', 'data-compaction-anchor',
		'id', 'migrated-compaction:' || `m`.`id`,
		'data', json_object(
			'status', 'done',
			'phase', 'agent-session',
			'trigger', 'auto',
			'summary', `m`.`compaction_summary`
		)
	),
	NULL,
	`m`.`created_at`,
	`m`.`updated_at`
FROM `cutover_messages` AS `cm`
INNER JOIN `message` AS `m` ON `m`.`id` = `cm`.`id`
WHERE `m`.`compaction_summary` IS NOT NULL
	AND trim(`m`.`compaction_summary`) != ''
	AND NOT EXISTS (
		SELECT 1 FROM `agent_session_message_part` AS `existing`
		WHERE `existing`.`message_id` = `m`.`id` AND `existing`.`type` = 'data-compaction-anchor'
	);
--> statement-breakpoint
CREATE VIRTUAL TABLE IF NOT EXISTS `agent_session_message_fts` USING fts5(
	searchable_text,
	content='agent_session_message',
	content_rowid='fts_rowid',
	tokenize='trigram'
);
--> statement-breakpoint
INSERT INTO `agent_session_message_fts`(`rowid`, `searchable_text`)
SELECT `asm`.`fts_rowid`, `asm`.`searchable_text`
FROM `agent_session_message` AS `asm`
INNER JOIN `cutover_messages` AS `cm` ON `cm`.`id` = `asm`.`id`
WHERE `asm`.`fts_rowid` IS NOT NULL;
--> statement-breakpoint
INSERT OR IGNORE INTO `agent_session_message_file_ref` (`id`, `file_entry_id`, `source_id`, `role`, `created_at`, `updated_at`)
SELECT
	lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
		substr(lower(hex(randomblob(2))), 2) || '-' ||
		substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
		lower(hex(randomblob(6))),
	`ref`.`file_entry_id`,
	`ref`.`source_id`,
	`ref`.`role`,
	`ref`.`created_at`,
	`ref`.`updated_at`
FROM `chat_message_file_ref` AS `ref`
INNER JOIN `cutover_messages` AS `cm` ON `cm`.`id` = `ref`.`source_id`
WHERE `ref`.`role` IN ('attachment', 'author_avatar');
--> statement-breakpoint
INSERT OR IGNORE INTO `pin` (`id`, `entity_type`, `entity_id`, `order_key`, `created_at`, `updated_at`)
SELECT
	lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
		substr(lower(hex(randomblob(2))), 2) || '-' ||
		substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
		lower(hex(randomblob(6))),
	CASE `p`.`entity_type` WHEN 'assistant' THEN 'agent' ELSE 'session' END,
	`p`.`entity_id`,
	`p`.`order_key`,
	`p`.`created_at`,
	`p`.`updated_at`
FROM `pin` AS `p`
WHERE (`p`.`entity_type` = 'assistant' AND EXISTS (SELECT 1 FROM `agent` AS `a` WHERE `a`.`id` = `p`.`entity_id`))
	OR (`p`.`entity_type` = 'topic' AND EXISTS (SELECT 1 FROM `cutover_topic_workspace` AS `tw` WHERE `tw`.`topic_id` = `p`.`entity_id`));
--> statement-breakpoint
INSERT OR IGNORE INTO `entity_tag` (`entity_type`, `entity_id`, `tag_id`, `created_at`, `updated_at`)
SELECT
	CASE `et`.`entity_type` WHEN 'assistant' THEN 'agent' ELSE 'session' END,
	`et`.`entity_id`,
	`et`.`tag_id`,
	`et`.`created_at`,
	`et`.`updated_at`
FROM `entity_tag` AS `et`
WHERE (`et`.`entity_type` = 'assistant' AND EXISTS (SELECT 1 FROM `agent` AS `a` WHERE `a`.`id` = `et`.`entity_id`))
	OR (`et`.`entity_type` = 'topic' AND EXISTS (SELECT 1 FROM `cutover_topic_workspace` AS `tw` WHERE `tw`.`topic_id` = `et`.`entity_id`));
--> statement-breakpoint
DROP TABLE `cutover_messages`;
--> statement-breakpoint
DROP TABLE `cutover_topic_workspace`;
--> statement-breakpoint
DROP TABLE `cutover_fts_watermark`;
--> statement-breakpoint
DROP TABLE `cutover_group_map`;
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
INSERT OR IGNORE INTO `agent_session_message_file_ref`("id", "file_entry_id", "source_id", "role", "created_at", "updated_at")
SELECT cmfr.`id`, cmfr.`file_entry_id`, cmfr.`source_id`, cmfr.`role`, cmfr.`created_at`, cmfr.`updated_at`
FROM `chat_message_file_ref` AS cmfr
WHERE cmfr.`role` = 'tool_output'
  AND EXISTS (SELECT 1 FROM `agent_session_message` AS m WHERE m.`id` = cmfr.`source_id`)
  AND EXISTS (SELECT 1 FROM `file_entry` AS f WHERE f.`id` = cmfr.`file_entry_id`);--> statement-breakpoint
CREATE TABLE `__new_artifact` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text,
	`session_id` text NOT NULL,
	`path` text,
	`file_entry_id` text,
	`title` text NOT NULL,
	`size` integer,
	`reported_at` integer NOT NULL,
	FOREIGN KEY (`agent_id`) REFERENCES `agent`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "artifact_owner_check" CHECK(("__new_artifact"."path" IS NOT NULL AND "__new_artifact"."file_entry_id" IS NULL) OR ("__new_artifact"."path" IS NULL AND "__new_artifact"."file_entry_id" IS NOT NULL))
);--> statement-breakpoint
INSERT INTO `__new_artifact`("id", "agent_id", "session_id", "path", "file_entry_id", "title", "size", "reported_at")
SELECT
  a.`id`,
  CASE
    WHEN a.`agent_id` IS NOT NULL AND EXISTS (SELECT 1 FROM `agent` AS ag WHERE ag.`id` = a.`agent_id`) THEN a.`agent_id`
    WHEN s.`agent_id` IS NOT NULL AND EXISTS (SELECT 1 FROM `agent` AS ag WHERE ag.`id` = s.`agent_id`) THEN s.`agent_id`
    ELSE NULL
  END,
  a.`session_id`,
  a.`path`,
  a.`file_entry_id`,
  a.`title`,
  a.`size`,
  a.`reported_at`
FROM `artifact` AS a
INNER JOIN `agent_session` AS s ON s.`id` = a.`session_id`
WHERE a.`session_id` IS NOT NULL
  AND a.`path` IS NOT NULL
  AND a.`file_entry_id` IS NULL;--> statement-breakpoint
INSERT OR IGNORE INTO `__new_artifact`("id", "agent_id", "session_id", "path", "file_entry_id", "title", "size", "reported_at")
SELECT
  a.`id`,
  CASE
    WHEN s.`agent_id` IS NOT NULL AND EXISTS (SELECT 1 FROM `agent` AS ag WHERE ag.`id` = s.`agent_id`) THEN s.`agent_id`
    ELSE NULL
  END,
  s.`id`,
  NULL,
  a.`file_entry_id`,
  a.`title`,
  a.`size`,
  a.`reported_at`
FROM `artifact` AS a
INNER JOIN `agent_session` AS s ON s.`id` = a.`topic_id`
WHERE a.`topic_id` IS NOT NULL
  AND a.`file_entry_id` IS NOT NULL
  AND a.`path` IS NULL;--> statement-breakpoint
DROP TABLE `artifact`;--> statement-breakpoint
ALTER TABLE `__new_artifact` RENAME TO `artifact`;--> statement-breakpoint
CREATE UNIQUE INDEX `artifact_session_path_uq` ON `artifact` (`session_id`,`path`);--> statement-breakpoint
CREATE INDEX `artifact_agent_reported_idx` ON `artifact` (`agent_id`,`reported_at`);--> statement-breakpoint
CREATE INDEX `artifact_file_entry_idx` ON `artifact` (`file_entry_id`);--> statement-breakpoint
DROP TABLE `prompt_binding`;--> statement-breakpoint
CREATE TABLE `__new_prompt` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`order_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);--> statement-breakpoint
INSERT INTO `__new_prompt`("id", "title", "content", "order_key", "created_at", "updated_at") SELECT "id", "title", "content", "order_key", "created_at", "updated_at" FROM `prompt`;--> statement-breakpoint
DROP TABLE `prompt`;--> statement-breakpoint
ALTER TABLE `__new_prompt` RENAME TO `prompt`;--> statement-breakpoint
CREATE INDEX `prompt_order_key_idx` ON `prompt` (`order_key`);--> statement-breakpoint
UPDATE `ai_usage_record`
SET `source_type` = 'agent'
WHERE `source_type` = 'assistant'
  AND EXISTS (SELECT 1 FROM `agent` WHERE `agent`.`id` = `ai_usage_record`.`source_id`);--> statement-breakpoint
UPDATE `ai_usage_record`
SET `message_kind` = 'agent-session'
WHERE `message_kind` = 'chat'
  AND EXISTS (SELECT 1 FROM `agent_session_message` WHERE `agent_session_message`.`id` = `ai_usage_record`.`message_id`);--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_ai`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_ad`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_au`;--> statement-breakpoint
DROP TABLE IF EXISTS `message_fts`;--> statement-breakpoint
DROP TABLE `chat_message_file_ref`;--> statement-breakpoint
DROP TABLE `assistant_avatar_file_ref`;--> statement-breakpoint
DROP TABLE `assistant_mcp_server`;--> statement-breakpoint
DROP TABLE `assistant_knowledge_base`;--> statement-breakpoint
DROP TABLE `message`;--> statement-breakpoint
DROP TABLE `topic`;--> statement-breakpoint
DROP TABLE `assistant`;--> statement-breakpoint
DELETE FROM `pin` WHERE `entity_type` IN ('assistant', 'topic');--> statement-breakpoint
DELETE FROM `entity_tag` WHERE `entity_type` IN ('assistant', 'topic');--> statement-breakpoint
DELETE FROM `group` WHERE `entity_type` IN ('assistant', 'topic');--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
DROP INDEX `agent_knowledge_base_kb_id_idx`;--> statement-breakpoint
CREATE INDEX `agent_knowledge_base_reverse_idx` ON `agent_knowledge_base` (`knowledge_base_id`,`agent_id`);--> statement-breakpoint
DROP INDEX `agent_mcp_server_mcp_id_idx`;--> statement-breakpoint
CREATE INDEX `agent_mcp_server_reverse_idx` ON `agent_mcp_server` (`mcp_server_id`,`agent_id`);--> statement-breakpoint
CREATE INDEX `agent_session_agent_order_idx` ON `agent_session` (`agent_id`,`order_key`,`id`);--> statement-breakpoint
CREATE INDEX `agent_session_ordinary_order_idx` ON `agent_session` (`task_id`,`order_key`,`id`) WHERE "agent_session"."task_id" IS NULL AND "agent_session"."deleted_at" IS NULL;
