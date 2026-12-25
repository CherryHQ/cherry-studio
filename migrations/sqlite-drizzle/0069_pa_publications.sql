CREATE TABLE `assistant_publication` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`source_id` text NOT NULL,
	`kind` text NOT NULL,
	`intent` text NOT NULL,
	`work_ref` text,
	`revision` integer,
	`text` text DEFAULT '' NOT NULL,
	`files` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_id`) REFERENCES `agent_session_message`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_publication_origin_intent_uq` ON `assistant_publication` (`session_id`,`source_id`,`intent`);--> statement-breakpoint
CREATE INDEX `assistant_publication_order_idx` ON `assistant_publication` (`session_id`,`id`);--> statement-breakpoint
CREATE INDEX `assistant_publication_source_idx` ON `assistant_publication` (`source_id`);