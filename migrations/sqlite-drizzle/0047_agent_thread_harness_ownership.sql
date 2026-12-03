CREATE TABLE `agent_durable_store` (
	`id` text PRIMARY KEY NOT NULL,
	`file_name` text NOT NULL,
	`state` text NOT NULL,
	`needs_recovery_check` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "agent_durable_store_state_check" CHECK("agent_durable_store"."state" IN ('creating', 'bound'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_durable_store_file_name_uniq` ON `agent_durable_store` (`file_name`);--> statement-breakpoint
CREATE INDEX `agent_durable_store_recovery_idx` ON `agent_durable_store` (`id`) WHERE "agent_durable_store"."needs_recovery_check" = 1;--> statement-breakpoint
INSERT INTO `agent_durable_store` (`id`, `file_name`, `state`, `needs_recovery_check`, `created_at`, `updated_at`)
SELECT
	b.`id`,
	COALESCE(
		NULLIF(CASE WHEN json_valid(b.`locator`) = 1 THEN json_extract(b.`locator`, '$.fileName') END, ''),
		b.`id` || '.sqlite'
	),
	b.`state`,
	b.`needs_recovery_check`,
	b.`created_at`,
	b.`updated_at`
FROM `agent_runtime_backend` b
WHERE json_valid(b.`locator`) = 1 AND json_extract(b.`locator`, '$.kind') = 'pi-durable';--> statement-breakpoint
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
CREATE TEMP TABLE `__legacy_ctx_backfill` AS
SELECT
	c.`id` AS `id`,
	c.`session_id` AS `session_id`,
	c.`anchor_message_id` AS `anchor_message_id`,
	c.`checkpoint_mapping` AS `checkpoint_mapping`,
	CASE
		WHEN b.`locator` IS NOT NULL AND json_valid(b.`locator`) = 1 AND json_extract(b.`locator`, '$.kind') = 'pi'
			THEN 'reclaimable'
		WHEN c.`parent_context_id` IS NULL AND (
			c.`anchor_message_id` IS NULL
			OR NOT EXISTS (
				SELECT 1 FROM `agent_session_message` m
				WHERE m.`id` = c.`anchor_message_id`
					AND m.`session_id` = c.`session_id`
			)
		) THEN 'reclaimable'
		WHEN c.`binding_state` = 'bound' AND NULLIF(TRIM(c.`native_thread_id`), '') IS NOT NULL
			THEN 'active'
		ELSE 'pending'
	END AS `status`,
	c.`created_at` AS `created_at`,
	c.`updated_at` AS `updated_at`
FROM `agent_session_context` c
LEFT JOIN `agent_runtime_backend` b ON b.`id` = c.`backend_id`;--> statement-breakpoint
CREATE TABLE `__new_agent_session_context` (
	`id` text PRIMARY KEY NOT NULL,
	`parent_context_id` text,
	`spawn_tool_call_id` text,
	`session_id` text NOT NULL,
	`runtime_kind` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`native_thread_id` text,
	`durable_store_id` text,
	`local_provider_id` text,
	`runtime_meta` text,
	`handoff_cutoff_message_id` text,
	`handoff_status` text DEFAULT 'none' NOT NULL,
	`projection_state` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`parent_context_id`) REFERENCES `agent_session_context`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`durable_store_id`) REFERENCES `agent_durable_store`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`local_provider_id`) REFERENCES `agent_provider`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "agent_session_context_runtime_kind_check" CHECK("__new_agent_session_context"."runtime_kind" IN ('pi-durable', 'claude-code', 'local', 'pi')),
	CONSTRAINT "agent_session_context_status_check" CHECK("__new_agent_session_context"."status" IN ('pending', 'active', 'reclaimable')),
	CONSTRAINT "agent_session_context_active_identity_check" CHECK("__new_agent_session_context"."status" != 'active' OR "__new_agent_session_context"."native_thread_id" IS NOT NULL),
	CONSTRAINT "agent_session_context_handoff_status_check" CHECK("__new_agent_session_context"."handoff_status" IN ('none', 'pending', 'delivered')),
	CONSTRAINT "agent_session_context_handoff_cutoff_check" CHECK("__new_agent_session_context"."handoff_status" != 'pending' OR "__new_agent_session_context"."handoff_cutoff_message_id" IS NOT NULL),
	CONSTRAINT "agent_session_context_durable_store_check" CHECK(("__new_agent_session_context"."runtime_kind" = 'pi-durable') = ("__new_agent_session_context"."durable_store_id" IS NOT NULL)),
	CONSTRAINT "agent_session_context_local_provider_check" CHECK(("__new_agent_session_context"."runtime_kind" = 'local') = ("__new_agent_session_context"."local_provider_id" IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO `__new_agent_session_context`("id", "parent_context_id", "spawn_tool_call_id", "session_id", "runtime_kind", "status", "native_thread_id", "durable_store_id", "local_provider_id", "runtime_meta", "handoff_cutoff_message_id", "handoff_status", "projection_state", "created_at", "updated_at")
SELECT
	c.`id`,
	c.`parent_context_id`,
	c.`spawn_tool_call_id`,
	c.`session_id`,
	CASE
		WHEN b.`locator` IS NOT NULL AND json_valid(b.`locator`) = 1 THEN
			CASE json_extract(b.`locator`, '$.kind')
				WHEN 'pi-durable' THEN 'pi-durable'
				WHEN 'claude-code' THEN 'claude-code'
				WHEN 'local' THEN CASE
					WHEN b.`local_provider_id` IS NOT NULL
						AND EXISTS (SELECT 1 FROM `agent_provider` ap WHERE ap.`id` = b.`local_provider_id`)
					THEN 'local'
					ELSE 'pi'
				END
				ELSE 'pi'
			END
		ELSE 'pi'
	END,
	CASE
		WHEN (
			b.`locator` IS NULL OR json_valid(b.`locator`) = 0 OR json_extract(b.`locator`, '$.kind') = 'pi'
			OR (
				json_extract(b.`locator`, '$.kind') = 'local'
				AND (
					b.`local_provider_id` IS NULL
					OR NOT EXISTS (SELECT 1 FROM `agent_provider` ap WHERE ap.`id` = b.`local_provider_id`)
				)
			)
		) THEN 'reclaimable'
		ELSE l.`status`
	END,
	NULLIF(TRIM(c.`native_thread_id`), ''),
	CASE
		WHEN b.`locator` IS NOT NULL AND json_valid(b.`locator`) = 1 AND json_extract(b.`locator`, '$.kind') = 'pi-durable'
			THEN b.`id`
		ELSE NULL
	END,
	CASE
		WHEN b.`locator` IS NOT NULL AND json_valid(b.`locator`) = 1 AND json_extract(b.`locator`, '$.kind') = 'local'
			AND b.`local_provider_id` IS NOT NULL
			AND EXISTS (SELECT 1 FROM `agent_provider` ap WHERE ap.`id` = b.`local_provider_id`)
			THEN b.`local_provider_id`
		ELSE NULL
	END,
	CASE
		WHEN b.`locator` IS NOT NULL AND json_valid(b.`locator`) = 1
			AND json_extract(b.`locator`, '$.kind') = 'claude-code'
			AND json_type(b.`locator`, '$.configDir') = 'text'
			THEN json_object('configDir', json_extract(b.`locator`, '$.configDir'))
		ELSE NULL
	END,
	CASE
		WHEN (
			CASE WHEN c.`checkpoint_mapping` IS NOT NULL AND json_valid(c.`checkpoint_mapping`) = 1
			THEN json_extract(c.`checkpoint_mapping`, '$.referenceHistory') END
		) = 1
			AND c.`anchor_message_id` IS NOT NULL
			AND EXISTS (
				SELECT 1 FROM `agent_session_message` m
				WHERE m.`id` = c.`anchor_message_id`
					AND m.`session_id` = c.`session_id`
			)
		THEN c.`anchor_message_id`
		ELSE NULL
	END,
	CASE
		WHEN (
			CASE WHEN c.`checkpoint_mapping` IS NOT NULL AND json_valid(c.`checkpoint_mapping`) = 1
			THEN json_extract(c.`checkpoint_mapping`, '$.referenceHistory') END
		) = 1
			AND c.`anchor_message_id` IS NOT NULL
			AND EXISTS (
				SELECT 1 FROM `agent_session_message` m
				WHERE m.`id` = c.`anchor_message_id`
					AND m.`session_id` = c.`session_id`
			)
		THEN CASE
			WHEN l.`status` = 'pending' AND NOT EXISTS (
				SELECT 1 FROM `agent_session_message` m
				WHERE m.`session_id` = c.`session_id`
					AND m.`input_context_id` = c.`id`
			) THEN 'pending'
			ELSE 'delivered'
		END
		ELSE 'none'
	END,
	CASE
		WHEN c.`checkpoint_mapping` IS NOT NULL AND json_valid(c.`checkpoint_mapping`) = 1 AND json_type(c.`checkpoint_mapping`) = 'object'
			THEN NULLIF(json_remove(c.`checkpoint_mapping`, '$.fork', '$.referenceHistory'), '{}')
		ELSE NULL
	END,
	c.`created_at`,
	c.`updated_at`
FROM `agent_session_context` c
JOIN `__legacy_ctx_backfill` l ON l.`id` = c.`id`
LEFT JOIN `agent_runtime_backend` b ON b.`id` = c.`backend_id`;--> statement-breakpoint
DROP TABLE `agent_session_context`;--> statement-breakpoint
ALTER TABLE `__new_agent_session_context` RENAME TO `agent_session_context`;--> statement-breakpoint
UPDATE `agent_session_context`
SET `native_thread_id` = NULL, `status` = 'reclaimable'
WHERE `durable_store_id` IS NULL
	AND `local_provider_id` IS NULL
	AND `native_thread_id` IS NOT NULL
	AND EXISTS (
		SELECT 1 FROM `agent_session_context` dup
		WHERE dup.`durable_store_id` IS NULL
			AND dup.`local_provider_id` IS NULL
			AND dup.`session_id` = `agent_session_context`.`session_id`
			AND dup.`runtime_kind` = `agent_session_context`.`runtime_kind`
			AND dup.`native_thread_id` = `agent_session_context`.`native_thread_id`
			AND (
				(CASE dup.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END)
					< (CASE `agent_session_context`.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END)
				OR (
					(CASE dup.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END)
						= (CASE `agent_session_context`.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END)
					AND (dup.`created_at` > `agent_session_context`.`created_at`
						OR (dup.`created_at` = `agent_session_context`.`created_at` AND dup.`id` > `agent_session_context`.`id`))
				)
			)
	);--> statement-breakpoint
CREATE INDEX `agent_session_context_durable_store_status_idx` ON `agent_session_context` (`durable_store_id`,`status`);--> statement-breakpoint
CREATE INDEX `agent_session_context_session_status_idx` ON `agent_session_context` (`session_id`,`status`);--> statement-breakpoint
CREATE INDEX `agent_session_context_local_provider_idx` ON `agent_session_context` (`local_provider_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_context_child_uniq` ON `agent_session_context` (`parent_context_id`,`native_thread_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_context_durable_native_uniq` ON `agent_session_context` (`session_id`,`durable_store_id`,`native_thread_id`) WHERE "agent_session_context"."durable_store_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_context_local_native_uniq` ON `agent_session_context` (`session_id`,`local_provider_id`,`native_thread_id`) WHERE "agent_session_context"."local_provider_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_context_kind_native_uniq` ON `agent_session_context` (`session_id`,`runtime_kind`,`native_thread_id`) WHERE "agent_session_context"."durable_store_id" IS NULL AND "agent_session_context"."local_provider_id" IS NULL;--> statement-breakpoint
ALTER TABLE `agent_session_message` ADD `context_id` text REFERENCES agent_session_context(id);--> statement-breakpoint
CREATE INDEX `agent_session_message_context_idx` ON `agent_session_message` (`context_id`);--> statement-breakpoint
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
			SELECT l.`id` FROM `__legacy_ctx_backfill` l
			WHERE l.`session_id` = m.`session_id` AND l.`anchor_message_id` = m.`id`
			ORDER BY CASE l.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, l.`created_at` DESC, l.`id` DESC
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
						SELECT l.`id` FROM `__legacy_ctx_backfill` l
						WHERE l.`session_id` = m.`session_id` AND l.`anchor_message_id` = m.`id`
						ORDER BY CASE l.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, l.`created_at` DESC, l.`id` DESC
						LIMIT 1
					)
				)
			ELSE COALESCE(
				m.`context_id`,
				(
					SELECT l.`id` FROM `__legacy_ctx_backfill` l
					WHERE l.`session_id` = m.`session_id` AND l.`anchor_message_id` = m.`id`
					ORDER BY CASE l.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, l.`created_at` DESC, l.`id` DESC
					LIMIT 1
				),
				w.`pass_ctx`
			)
		END,
		CASE
			WHEN EXISTS (SELECT 1 FROM `agent_session_message_part` p WHERE p.`message_id` = m.`id` AND p.`type` = 'data-clear')
				THEN (
					SELECT l.`id` FROM `__legacy_ctx_backfill` l
					WHERE l.`session_id` = m.`session_id` AND l.`anchor_message_id` = m.`id`
					ORDER BY CASE l.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, l.`created_at` DESC, l.`id` DESC
					LIMIT 1
				)
			WHEN m.`role` = 'assistant'
				THEN COALESCE(
					(
						SELECT l.`id` FROM `__legacy_ctx_backfill` l
						WHERE l.`session_id` = m.`session_id` AND l.`anchor_message_id` = m.`id`
						ORDER BY CASE l.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, l.`created_at` DESC, l.`id` DESC
						LIMIT 1
					),
					m.`context_id`,
					w.`pass_ctx`
				)
			ELSE COALESCE(
				m.`context_id`,
				(
					SELECT l.`id` FROM `__legacy_ctx_backfill` l
					WHERE l.`session_id` = m.`session_id` AND l.`anchor_message_id` = m.`id`
					ORDER BY CASE l.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, l.`created_at` DESC, l.`id` DESC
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
INSERT INTO `agent_session_context` (
	`id`,
	`session_id`,
	`runtime_kind`,
	`status`,
	`native_thread_id`,
	`handoff_status`,
	`created_at`,
	`updated_at`
)
SELECT
	lower(
		hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2)
		|| '-' || substr('89ab', 1 + abs(random()) % 4, 1) || substr(hex(randomblob(2)), 2)
		|| '-' || hex(randomblob(6))
	),
	legacy.`session_id`,
	legacy.`runtime_kind`,
	CASE WHEN legacy.`runtime_kind` = 'claude-code' THEN 'active' ELSE 'reclaimable' END,
	legacy.`token`,
	'none',
	legacy.`created_at`,
	legacy.`updated_at`
FROM (
	SELECT
		m.`session_id`,
		CASE WHEN a.`type` = 'claude-code' THEN 'claude-code' ELSE 'pi' END AS `runtime_kind`,
		COALESCE(
			NULLIF(TRIM(m.`runtime_resume_token`), ''),
			NULLIF(TRIM(CASE WHEN json_valid(m.`data`) = 1 AND json_type(m.`data`, '$.nativeSessionId') = 'text' THEN json_extract(m.`data`, '$.nativeSessionId') END), '')
		) AS `token`,
		MIN(m.`created_at`) AS `created_at`,
		MAX(m.`updated_at`) AS `updated_at`
	FROM `agent_session_message` m
	JOIN `agent_session` s ON s.`id` = m.`session_id`
	LEFT JOIN `agent` a ON a.`id` = s.`agent_id`
	WHERE m.`context_id` IS NULL
		AND m.`role` != 'root'
		AND COALESCE(
			NULLIF(TRIM(m.`runtime_resume_token`), ''),
			NULLIF(TRIM(CASE WHEN json_valid(m.`data`) = 1 AND json_type(m.`data`, '$.nativeSessionId') = 'text' THEN json_extract(m.`data`, '$.nativeSessionId') END), '')
		) IS NOT NULL
	GROUP BY m.`session_id`, CASE WHEN a.`type` = 'claude-code' THEN 'claude-code' ELSE 'pi' END, `token`
) legacy
WHERE NOT EXISTS (
	SELECT 1 FROM `agent_session_context` c
	WHERE c.`session_id` = legacy.`session_id`
		AND c.`durable_store_id` IS NULL
		AND c.`local_provider_id` IS NULL
		AND c.`runtime_kind` = legacy.`runtime_kind`
		AND c.`native_thread_id` = legacy.`token`
);--> statement-breakpoint
UPDATE `agent_session_message`
SET `context_id` = (
	SELECT c.`id` FROM `agent_session_context` c
	WHERE c.`session_id` = `agent_session_message`.`session_id`
		AND c.`durable_store_id` IS NULL
		AND c.`local_provider_id` IS NULL
		AND c.`native_thread_id` = COALESCE(
			NULLIF(TRIM(`agent_session_message`.`runtime_resume_token`), ''),
			NULLIF(TRIM(CASE WHEN json_valid(`agent_session_message`.`data`) = 1 AND json_type(`agent_session_message`.`data`, '$.nativeSessionId') = 'text' THEN json_extract(`agent_session_message`.`data`, '$.nativeSessionId') END), '')
		)
	ORDER BY CASE c.`status` WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, c.`created_at` DESC, c.`id` DESC
	LIMIT 1
)
WHERE `context_id` IS NULL
	AND `role` != 'root'
	AND COALESCE(
		NULLIF(TRIM(`runtime_resume_token`), ''),
		NULLIF(TRIM(CASE WHEN json_valid(`data`) = 1 AND json_type(`data`, '$.nativeSessionId') = 'text' THEN json_extract(`data`, '$.nativeSessionId') END), '')
	) IS NOT NULL;--> statement-breakpoint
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
	l.`id`,
	m.`id`,
	CASE
		WHEN json_valid(m.`data`) = 1 AND json_type(m.`data`, '$.runtimeAnchor') = 'object'
			THEN json_set(json_extract(m.`data`, '$.runtimeAnchor'), '$.checkpoint', json(f.`value`))
		ELSE json_object('checkpoint', json(f.`value`))
	END,
	l.`created_at`,
	l.`updated_at`
FROM `__legacy_ctx_backfill` l
JOIN json_each(
	CASE
		WHEN l.`checkpoint_mapping` IS NOT NULL
			AND json_valid(l.`checkpoint_mapping`) = 1
			AND json_type(l.`checkpoint_mapping`, '$.fork') = 'object'
		THEN json_extract(l.`checkpoint_mapping`, '$.fork')
		ELSE '{}'
	END
) AS f
JOIN `agent_session_message` m ON m.`session_id` = l.`session_id` AND m.`id` = f.`key`
WHERE f.`type` = 'object'
	AND EXISTS (SELECT 1 FROM `agent_session_context` c WHERE c.`id` = l.`id`)
ON CONFLICT(`context_id`, `message_id`) DO UPDATE SET
	`checkpoint` = excluded.`checkpoint`,
	`updated_at` = MAX(`agent_session_context_checkpoint`.`updated_at`, excluded.`updated_at`);--> statement-breakpoint
UPDATE `agent_session_message`
SET `data` = json_remove(`data`, '$.runtimeAnchor', '$.nativeSessionId', '$.runtimeHistoryOnly')
WHERE json_valid(`data`) = 1
	AND (
		json_type(`data`, '$.runtimeAnchor') IS NOT NULL
		OR json_type(`data`, '$.nativeSessionId') IS NOT NULL
		OR json_type(`data`, '$.runtimeHistoryOnly') IS NOT NULL
	);--> statement-breakpoint
ALTER TABLE `agent_session_message` DROP COLUMN `runtime_resume_token`;--> statement-breakpoint
DROP TABLE `__legacy_ctx_backfill`;--> statement-breakpoint
DROP TABLE `agent_runtime_backend`;--> statement-breakpoint
PRAGMA foreign_keys=ON;
