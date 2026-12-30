CREATE TABLE `redaction_rule` (
	`position` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`name` text NOT NULL,
	`pattern` text NOT NULL,
	`is_regex` integer NOT NULL,
	`category` text NOT NULL,
	`enabled` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `redaction_rule_id_unique` ON `redaction_rule` (`id`);--> statement-breakpoint
CREATE TABLE `redaction_whitelist` (
	`position` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`value` text NOT NULL,
	`note` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `redaction_whitelist_id_unique` ON `redaction_whitelist` (`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `redaction_whitelist_value_unique` ON `redaction_whitelist` (`value`);