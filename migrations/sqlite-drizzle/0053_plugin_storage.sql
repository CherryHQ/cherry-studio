CREATE TABLE `plugin_entity_state` (
	`plugin_id` text NOT NULL,
	`entity_type` text NOT NULL,
	`entity_id` text NOT NULL,
	`namespace` text NOT NULL,
	`key` text NOT NULL,
	`value_json` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`plugin_id`, `entity_type`, `entity_id`, `namespace`, `key`)
);
--> statement-breakpoint
CREATE INDEX `plugin_entity_state_entity_idx` ON `plugin_entity_state` (`entity_type`,`entity_id`);--> statement-breakpoint
CREATE INDEX `plugin_entity_state_plugin_entity_ns_idx` ON `plugin_entity_state` (`plugin_id`,`entity_type`,`namespace`,`entity_id`);--> statement-breakpoint
CREATE INDEX `plugin_entity_state_plugin_id_idx` ON `plugin_entity_state` (`plugin_id`);--> statement-breakpoint
CREATE TABLE `plugin_kv` (
	`plugin_id` text NOT NULL,
	`key` text NOT NULL,
	`value_json` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`plugin_id`, `key`)
);
--> statement-breakpoint
CREATE INDEX `plugin_kv_plugin_id_idx` ON `plugin_kv` (`plugin_id`);--> statement-breakpoint
CREATE TABLE `plugin_secret` (
	`plugin_id` text NOT NULL,
	`key` text NOT NULL,
	`secret_value` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`plugin_id`, `key`)
);
--> statement-breakpoint
CREATE INDEX `plugin_secret_plugin_id_idx` ON `plugin_secret` (`plugin_id`);