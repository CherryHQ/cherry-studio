-- Preview builds may already have these tables and indexes from the split migrations.
CREATE TABLE IF NOT EXISTS `redaction_request_audit` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`session_id` text NOT NULL,
	`source_type` text NOT NULL,
	`source_name` text NOT NULL,
	`provider_id` text NOT NULL,
	`provider_name` text NOT NULL,
	`model_id` text NOT NULL,
	`status` text NOT NULL,
	`degraded_reason` text,
	`redacted_count` integer DEFAULT 0 NOT NULL,
	`distinct_value_count` integer DEFAULT 0 NOT NULL,
	`restored_count` integer DEFAULT 0 NOT NULL,
	`unrestored_count` integer DEFAULT 0 NOT NULL,
	`secret_hits` integer DEFAULT 0 NOT NULL,
	`rule_hits` integer DEFAULT 0 NOT NULL,
	`local_model_hits` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "redaction_request_audit_source_type_check" CHECK("redaction_request_audit"."source_type" IN ('chat', 'agent', 'gateway')),
	CONSTRAINT "redaction_request_audit_status_check" CHECK("redaction_request_audit"."status" IN ('clean', 'redacted', 'degraded', 'bypassed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `redaction_request_audit_created_at_idx` ON `redaction_request_audit` (`created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `redaction_request_audit_source_created_idx` ON `redaction_request_audit` (`source_type`,`created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `redaction_request_audit_provider_created_idx` ON `redaction_request_audit` (`provider_id`,`created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `redaction_request_audit_session_idx` ON `redaction_request_audit` (`session_id`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `redaction_value_hit` (
	`id` text PRIMARY KEY NOT NULL,
	`request_audit_id` text NOT NULL,
	`value_hash` text NOT NULL,
	`masked_preview` text NOT NULL,
	`encrypted_original` text,
	`placeholder` text NOT NULL,
	`layer` text NOT NULL,
	`category` text NOT NULL,
	`occurrences` integer DEFAULT 1 NOT NULL,
	`restored_occurrences` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`request_audit_id`) REFERENCES `redaction_request_audit`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "redaction_value_hit_layer_check" CHECK("redaction_value_hit"."layer" IN ('secret', 'rule', 'local_model')),
	CONSTRAINT "redaction_value_hit_category_check" CHECK("redaction_value_hit"."category" IN ('api_key', 'private_key', 'token', 'connection_string', 'password', 'email', 'phone', 'id_card', 'bank_card', 'ip_address', 'person', 'address', 'account', 'url', 'date', 'custom'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `redaction_value_hit_request_idx` ON `redaction_value_hit` (`request_audit_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `redaction_value_hit_hash_created_idx` ON `redaction_value_hit` (`value_hash`,`created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `redaction_value_hit_created_at_idx` ON `redaction_value_hit` (`created_at`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `redaction_rule` (
	`position` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`name` text NOT NULL,
	`pattern` text NOT NULL,
	`is_regex` integer NOT NULL,
	`category` text NOT NULL,
	`enabled` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `redaction_rule_id_unique` ON `redaction_rule` (`id`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `redaction_whitelist` (
	`position` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`value` text NOT NULL,
	`note` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `redaction_whitelist_id_unique` ON `redaction_whitelist` (`id`);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `redaction_whitelist_value_unique` ON `redaction_whitelist` (`value`);
--> statement-breakpoint
-- Copy both collections before removing them from the preference in the same migration transaction.
INSERT INTO redaction_rule (id, name, pattern, is_regex, category, enabled)
SELECT entry.value ->> 'id', entry.value ->> 'name', entry.value ->> 'pattern',
       entry.value ->> 'isRegex', entry.value ->> 'category', entry.value ->> 'enabled'
FROM preference AS p, json_each(p.value, '$.customRules') AS entry
WHERE p.scope = 'default' AND p.key = 'feature.redaction.settings'
ORDER BY entry.key;
--> statement-breakpoint
INSERT INTO redaction_whitelist (id, value, note, created_at)
SELECT entry.value ->> 'id', entry.value ->> 'value', entry.value ->> 'note', entry.value ->> 'createdAt'
FROM preference AS p, json_each(p.value, '$.whitelist') AS entry
WHERE p.scope = 'default' AND p.key = 'feature.redaction.settings'
ORDER BY entry.key;
--> statement-breakpoint
UPDATE preference SET value = json_remove(value, '$.customRules', '$.whitelist')
WHERE scope = 'default' AND key = 'feature.redaction.settings';
