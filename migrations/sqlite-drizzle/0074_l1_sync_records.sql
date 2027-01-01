CREATE TABLE `archived_prompt_binding` (
	`prompt_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`order_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`prompt_id`, `target_type`, `target_id`),
	FOREIGN KEY (`prompt_id`) REFERENCES `archived_prompt`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "archived_prompt_binding_target_type_check" CHECK("archived_prompt_binding"."target_type" IN ('assistant', 'agent'))
);
--> statement-breakpoint
CREATE INDEX `archived_prompt_binding_target_idx` ON `archived_prompt_binding` (`target_type`,`target_id`);--> statement-breakpoint
CREATE TABLE `archived_prompt` (
	`id` text PRIMARY KEY NOT NULL,
	`archive_id` text NOT NULL,
	`archived_at` integer NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`visibility` text NOT NULL,
	`order_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `user_model` ADD `deleted_revision` integer;--> statement-breakpoint
ALTER TABLE `user_model` ADD `needs_rebind` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `user_model` ADD `deleted_at` integer;--> statement-breakpoint
ALTER TABLE `user_provider` ADD `deleted_revision` integer;--> statement-breakpoint
ALTER TABLE `user_provider` ADD `needs_rebind` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `user_provider` ADD `deleted_at` integer;