CREATE TABLE `assistant_link` (
	`session_id` text PRIMARY KEY NOT NULL,
	`grant_id` text NOT NULL,
	`coordinator_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`environment_id` text,
	`anchor_id` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`coordinator_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_link_grantId_unique` ON `assistant_link` (`grant_id`);--> statement-breakpoint
CREATE TABLE `assistant_work` (
	`delivery_id` text PRIMARY KEY NOT NULL,
	`work_ref` text NOT NULL,
	`revision` integer NOT NULL,
	`owner_session_id` text NOT NULL,
	`source_id` text NOT NULL,
	`item` integer NOT NULL,
	`fingerprint` text NOT NULL,
	`title` text NOT NULL,
	`session_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`environment_id` text,
	`grant_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`owner_session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_work_indices_check" CHECK("assistant_work"."revision" > 0 AND "assistant_work"."item" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_work_source_item_uq` ON `assistant_work` (`owner_session_id`,`source_id`,`item`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_work_revision_uq` ON `assistant_work` (`work_ref`,`revision`);--> statement-breakpoint
CREATE INDEX `assistant_work_session_idx` ON `assistant_work` (`session_id`);--> statement-breakpoint
CREATE INDEX `assistant_work_workspace_idx` ON `assistant_work` (`workspace_id`,`created_at`);