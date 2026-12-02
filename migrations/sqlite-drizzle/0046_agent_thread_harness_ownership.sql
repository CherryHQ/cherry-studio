CREATE TABLE `agent_session_context_checkpoint` (
	`context_id` text NOT NULL,
	`message_id` text NOT NULL,
	`checkpoint` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`context_id`, `message_id`),
	FOREIGN KEY (`context_id`) REFERENCES `agent_session_context`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `agent_session_message`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_session_context_checkpoint_message_idx` ON `agent_session_context_checkpoint` (`message_id`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_agent_session_context` (
	`id` text PRIMARY KEY NOT NULL,
	`parent_context_id` text,
	`spawn_tool_call_id` text,
	`session_id` text NOT NULL,
	`backend_id` text NOT NULL,
	`native_thread_id` text,
	`local_model` text,
	`binding_state` text DEFAULT 'pending' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`handoff_cutoff_message_id` text,
	`handoff_status` text DEFAULT 'none' NOT NULL,
	`anchor_message_id` text,
	`checkpoint_mapping` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`parent_context_id`) REFERENCES `agent_session_context`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`backend_id`) REFERENCES `agent_runtime_backend`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "agent_session_context_binding_state_check" CHECK("__new_agent_session_context"."binding_state" IN ('pending', 'bound')),
	CONSTRAINT "agent_session_context_bound_identity_check" CHECK("__new_agent_session_context"."binding_state" != 'bound' OR "__new_agent_session_context"."native_thread_id" IS NOT NULL),
	CONSTRAINT "agent_session_context_status_check" CHECK("__new_agent_session_context"."status" IN ('pending', 'active', 'reclaimable')),
	CONSTRAINT "agent_session_context_active_identity_check" CHECK("__new_agent_session_context"."status" != 'active' OR "__new_agent_session_context"."native_thread_id" IS NOT NULL),
	CONSTRAINT "agent_session_context_handoff_status_check" CHECK("__new_agent_session_context"."handoff_status" IN ('none', 'pending', 'delivered')),
	CONSTRAINT "agent_session_context_handoff_cutoff_check" CHECK("__new_agent_session_context"."handoff_status" != 'pending' OR "__new_agent_session_context"."handoff_cutoff_message_id" IS NOT NULL)
);
--> statement-breakpoint
INSERT INTO `__new_agent_session_context`("id", "parent_context_id", "spawn_tool_call_id", "session_id", "backend_id", "native_thread_id", "local_model", "binding_state", "status", "handoff_cutoff_message_id", "handoff_status", "anchor_message_id", "checkpoint_mapping", "created_at", "updated_at") SELECT "id", "parent_context_id", "spawn_tool_call_id", "session_id", "backend_id", "native_thread_id", "local_model", "binding_state", 'pending', NULL, 'none', "anchor_message_id", "checkpoint_mapping", "created_at", "updated_at" FROM `agent_session_context`;--> statement-breakpoint
DROP TABLE `agent_session_context`;--> statement-breakpoint
ALTER TABLE `__new_agent_session_context` RENAME TO `agent_session_context`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `agent_session_context_backend_idx` ON `agent_session_context` (`backend_id`);--> statement-breakpoint
CREATE INDEX `agent_session_context_backend_status_idx` ON `agent_session_context` (`backend_id`,`status`);--> statement-breakpoint
CREATE INDEX `agent_session_context_session_status_idx` ON `agent_session_context` (`session_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_context_child_uniq` ON `agent_session_context` (`parent_context_id`,`native_thread_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_context_anchor_uniq` ON `agent_session_context` (`session_id`,`anchor_message_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_context_native_uniq` ON `agent_session_context` (`session_id`,`backend_id`,`native_thread_id`);--> statement-breakpoint
ALTER TABLE `agent_session_message` ADD `context_id` text REFERENCES agent_session_context(id);--> statement-breakpoint
CREATE INDEX `agent_session_message_context_idx` ON `agent_session_message` (`context_id`);--> statement-breakpoint
UPDATE `agent_session_context`
SET `status` = CASE
	WHEN EXISTS (
		SELECT 1 FROM `agent_runtime_backend` b
		WHERE b.`id` = `agent_session_context`.`backend_id`
			AND (CASE WHEN json_valid(b.`locator`) = 1 THEN json_extract(b.`locator`, '$.kind') END) = 'pi'
	) THEN 'reclaimable'
	WHEN `parent_context_id` IS NULL AND (
		`anchor_message_id` IS NULL
		OR NOT EXISTS (
			SELECT 1 FROM `agent_session_message` m
			WHERE m.`id` = `agent_session_context`.`anchor_message_id`
				AND m.`session_id` = `agent_session_context`.`session_id`
		)
	) THEN 'reclaimable'
	WHEN `binding_state` = 'bound' AND `native_thread_id` IS NOT NULL THEN 'active'
	ELSE 'pending'
END;--> statement-breakpoint
UPDATE `agent_session_context`
SET
	`handoff_cutoff_message_id` = `anchor_message_id`,
	`handoff_status` = CASE
		WHEN `status` = 'pending' AND NOT EXISTS (
			SELECT 1 FROM `agent_session_message` m
			WHERE m.`session_id` = `agent_session_context`.`session_id`
				AND m.`input_context_id` = `agent_session_context`.`id`
		) THEN 'pending'
		ELSE 'delivered'
	END
WHERE (
		CASE WHEN `checkpoint_mapping` IS NOT NULL AND json_valid(`checkpoint_mapping`) = 1
		THEN json_extract(`checkpoint_mapping`, '$.referenceHistory') END
	) = 1
	AND `anchor_message_id` IS NOT NULL
	AND EXISTS (
		SELECT 1 FROM `agent_session_message` m
		WHERE m.`id` = `agent_session_context`.`anchor_message_id`
			AND m.`session_id` = `agent_session_context`.`session_id`
	);--> statement-breakpoint
UPDATE `agent_session_message`
SET `context_id` = `input_context_id`
WHERE `role` != 'root'
	AND `input_context_id` IS NOT NULL
	AND EXISTS (
		SELECT 1 FROM `agent_session_context` c
		WHERE c.`id` = `agent_session_message`.`input_context_id`
	);--> statement-breakpoint
WITH RECURSIVE walk(`session_id`, `id`, `own_ctx`, `pass_ctx`) AS (
	SELECT
		m.`session_id`,
		m.`id`,
		CAST(NULL AS text),
		(
			SELECT c.`id` FROM `agent_session_context` c
			WHERE c.`session_id` = m.`session_id` AND c.`anchor_message_id` = m.`id`
			ORDER BY CASE c.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, c.`created_at` DESC, c.`id` DESC
			LIMIT 1
		)
	FROM `agent_session_message` m
	WHERE m.`parent_id` IS NULL
	UNION ALL
	SELECT
		m.`session_id`,
		m.`id`,
		CASE
			WHEN EXISTS (SELECT 1 FROM `agent_session_message_part` p WHERE p.`message_id` = m.`id` AND p.`type` = 'data-clear')
				THEN m.`context_id`
			WHEN m.`role` = 'assistant'
				THEN COALESCE(
					m.`context_id`,
					w.`pass_ctx`,
					(
						SELECT c.`id` FROM `agent_session_context` c
						WHERE c.`session_id` = m.`session_id` AND c.`anchor_message_id` = m.`id`
						ORDER BY CASE c.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, c.`created_at` DESC, c.`id` DESC
						LIMIT 1
					)
				)
			ELSE COALESCE(
				m.`context_id`,
				(
					SELECT c.`id` FROM `agent_session_context` c
					WHERE c.`session_id` = m.`session_id` AND c.`anchor_message_id` = m.`id`
					ORDER BY CASE c.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, c.`created_at` DESC, c.`id` DESC
					LIMIT 1
				),
				w.`pass_ctx`
			)
		END,
		CASE
			WHEN EXISTS (SELECT 1 FROM `agent_session_message_part` p WHERE p.`message_id` = m.`id` AND p.`type` = 'data-clear')
				THEN (
					SELECT c.`id` FROM `agent_session_context` c
					WHERE c.`session_id` = m.`session_id` AND c.`anchor_message_id` = m.`id`
					ORDER BY CASE c.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, c.`created_at` DESC, c.`id` DESC
					LIMIT 1
				)
			WHEN m.`role` = 'assistant'
				THEN COALESCE(
					(
						SELECT c.`id` FROM `agent_session_context` c
						WHERE c.`session_id` = m.`session_id` AND c.`anchor_message_id` = m.`id`
						ORDER BY CASE c.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, c.`created_at` DESC, c.`id` DESC
						LIMIT 1
					),
					m.`context_id`,
					w.`pass_ctx`
				)
			ELSE COALESCE(
				m.`context_id`,
				(
					SELECT c.`id` FROM `agent_session_context` c
					WHERE c.`session_id` = m.`session_id` AND c.`anchor_message_id` = m.`id`
					ORDER BY CASE c.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, c.`created_at` DESC, c.`id` DESC
					LIMIT 1
				),
				w.`pass_ctx`
			)
		END
	FROM `agent_session_message` m
	JOIN walk w ON m.`session_id` = w.`session_id` AND m.`parent_id` = w.`id`
)
UPDATE `agent_session_message`
SET `context_id` = walk.`own_ctx`
FROM walk
WHERE `agent_session_message`.`id` = walk.`id`
	AND `agent_session_message`.`role` != 'root'
	AND `agent_session_message`.`context_id` IS NULL
	AND walk.`own_ctx` IS NOT NULL;--> statement-breakpoint
INSERT OR IGNORE INTO `agent_session_context_checkpoint` (`context_id`, `message_id`, `checkpoint`, `created_at`, `updated_at`)
SELECT
	m.`context_id`,
	m.`id`,
	json_extract(m.`data`, '$.runtimeAnchor'),
	m.`created_at`,
	m.`updated_at`
FROM `agent_session_message` m
WHERE m.`context_id` IS NOT NULL
	AND json_valid(m.`data`) = 1
	AND json_type(m.`data`, '$.runtimeAnchor') = 'object';--> statement-breakpoint
INSERT INTO `agent_session_context_checkpoint` (`context_id`, `message_id`, `checkpoint`, `created_at`, `updated_at`)
SELECT
	c.`id`,
	m.`id`,
	CASE
		WHEN json_valid(m.`data`) = 1 AND json_type(m.`data`, '$.runtimeAnchor') = 'object'
			THEN json_set(json_extract(m.`data`, '$.runtimeAnchor'), '$.checkpoint', json(f.`value`))
		ELSE json_object('checkpoint', json(f.`value`))
	END,
	c.`created_at`,
	c.`updated_at`
FROM `agent_session_context` c
JOIN json_each(
	CASE
		WHEN c.`checkpoint_mapping` IS NOT NULL
			AND json_valid(c.`checkpoint_mapping`) = 1
			AND json_type(c.`checkpoint_mapping`, '$.fork') = 'object'
		THEN json_extract(c.`checkpoint_mapping`, '$.fork')
		ELSE '{}'
	END
) AS f
JOIN `agent_session_message` m ON m.`session_id` = c.`session_id` AND m.`id` = f.`key`
WHERE f.`type` = 'object'
ON CONFLICT(`context_id`, `message_id`) DO UPDATE SET
	`checkpoint` = excluded.`checkpoint`,
	`updated_at` = MAX(`agent_session_context_checkpoint`.`updated_at`, excluded.`updated_at`);
