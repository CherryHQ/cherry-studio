ALTER TABLE `agent_task_run` ADD `plan_revision` integer;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `operation_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `operation_kind` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `handoff_at` integer;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `target_session_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `input_message_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `assistant_message_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `execution_started_at` integer;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `result_ref` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `requested_delivery` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `local_publication_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `owner_awareness_input_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `work_ref` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `observation_ref` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `observed_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_task_run_managed_occurrence_uq` ON `agent_task_run` (`task_id`,`plan_revision`,`scheduled_at`) WHERE "agent_task_run"."plan_revision" IS NOT NULL AND "agent_task_run"."operation_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_task_run_managed_operation_uq` ON `agent_task_run` (`task_id`,`operation_id`) WHERE "agent_task_run"."plan_revision" IS NOT NULL AND "agent_task_run"."operation_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_task_run_target_status_idx` ON `agent_task_run` (`target_session_id`,`status`) WHERE "agent_task_run"."target_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_task_run_owner_awareness_idx` ON `agent_task_run` (`owner_awareness_input_id`) WHERE "agent_task_run"."owner_awareness_input_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_task_run_managed_reply_uq` ON `agent_task_run` (`assistant_message_id`) WHERE "agent_task_run"."assistant_message_id" IS NOT NULL;