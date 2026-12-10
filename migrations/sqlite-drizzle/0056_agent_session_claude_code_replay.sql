CREATE TABLE `agent_session_claude_code_replay` (
	`session_id` text NOT NULL,
	`key` text NOT NULL,
	`state` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`session_id`, `key`),
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `agent_session_claude_code_replay` (`session_id`, `key`, `state`, `created_at`, `updated_at`)
SELECT
	c.`session_id`,
	e.`key`,
	CASE e.`type` WHEN 'null' THEN NULL WHEN 'object' THEN e.`value` ELSE json_quote(e.`value`) END,
	c.`created_at`,
	c.`updated_at`
FROM `agent_session_context` c,
	json_each(CASE WHEN json_valid(c.`projection_state`) THEN c.`projection_state` END, '$.claudeCodeReplay') e
WHERE c.`id` = (
	SELECT o.`id`
	FROM `agent_session_context` o
	WHERE o.`session_id` = c.`session_id`
		AND o.`parent_context_id` IS NULL
		AND o.`runtime_kind` = 'claude-code'
		AND CASE WHEN json_valid(o.`projection_state`) THEN json_type(o.`projection_state`, '$.claudeCodeReplay') END = 'object'
	ORDER BY o.`created_at`, o.`id`
	LIMIT 1
);--> statement-breakpoint
UPDATE `agent_session_context`
SET `projection_state` = json_remove(`projection_state`, '$.claudeCodeReplay')
WHERE CASE WHEN json_valid(`projection_state`) THEN json_type(`projection_state`, '$.claudeCodeReplay') END IS NOT NULL;
