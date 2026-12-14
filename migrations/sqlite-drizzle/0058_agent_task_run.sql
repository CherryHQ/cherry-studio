CREATE TABLE `agent_task_run` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`job_id` text,
	`trigger` text NOT NULL,
	`status` text NOT NULL,
	`reason_code` text,
	`reason` text,
	`missed_count` integer,
	`last_fire_at` integer,
	`scheduled_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`run_session_id` text,
	`context_source` text,
	`context_reason` text,
	`report` text DEFAULT 'none' NOT NULL,
	`report_session_id` text,
	`report_message_id` text,
	`summary` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `job_schedule`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`report_session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`report_message_id`) REFERENCES `agent_session_message`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "agent_task_run_trigger_check" CHECK("agent_task_run"."trigger" IN ('schedule', 'catch-up', 'manual', 'missed')),
	CONSTRAINT "agent_task_run_status_check" CHECK("agent_task_run"."status" IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted', 'skipped', 'missed', 'coalesced')),
	CONSTRAINT "agent_task_run_context_source_check" CHECK("agent_task_run"."context_source" IN ('fork', 'fresh')),
	CONSTRAINT "agent_task_run_report_check" CHECK("agent_task_run"."report" IN ('none', 'pending', 'relayed', 'relay-failed', 'undelivered'))
);
--> statement-breakpoint
CREATE INDEX `agent_task_run_task_scheduled_at_idx` ON `agent_task_run` (`task_id`,`scheduled_at`);--> statement-breakpoint
CREATE INDEX `agent_task_run_agent_scheduled_at_idx` ON `agent_task_run` (`agent_id`,`scheduled_at`);--> statement-breakpoint
CREATE INDEX `agent_task_run_scheduled_at_idx` ON `agent_task_run` (`scheduled_at`);--> statement-breakpoint
CREATE INDEX `agent_task_run_status_idx` ON `agent_task_run` (`status`);--> statement-breakpoint
CREATE INDEX `agent_task_run_finished_at_idx` ON `agent_task_run` (`finished_at`);--> statement-breakpoint
CREATE INDEX `agent_task_run_run_session_idx` ON `agent_task_run` (`run_session_id`);--> statement-breakpoint
CREATE INDEX `agent_task_run_report_session_idx` ON `agent_task_run` (`report_session_id`);--> statement-breakpoint
CREATE INDEX `agent_task_run_report_message_idx` ON `agent_task_run` (`report_message_id`);