DROP INDEX `agent_channel_task_channel_id_idx`;--> statement-breakpoint
DROP INDEX `agent_session_last_activity_at_idx`;--> statement-breakpoint
DROP INDEX `agent_session_updated_at_idx`;--> statement-breakpoint
CREATE INDEX `agent_session_agent_id_idx` ON `agent_session` (`agent_id`);--> statement-breakpoint
CREATE INDEX `agent_session_model_idx` ON `agent_session` (`model`);--> statement-breakpoint
CREATE INDEX `agent_session_local_model_cherry_idx` ON `agent_session` ("local_model" ->> '$.modelId') WHERE "agent_session"."local_model" IS NOT NULL AND json_valid("agent_session"."local_model") AND "agent_session"."local_model" ->> '$.kind' = 'cherry';--> statement-breakpoint
CREATE INDEX `agent_session_last_activity_at_id_idx` ON `agent_session` ("last_activity_at" desc,"id" asc);--> statement-breakpoint
CREATE INDEX `agent_session_updated_at_id_idx` ON `agent_session` ("updated_at" desc,"id" asc);--> statement-breakpoint
CREATE INDEX `agent_session_created_at_id_idx` ON `agent_session` ("created_at" desc,"id" asc);--> statement-breakpoint
CREATE INDEX `agent_session_deleted_at_id_idx` ON `agent_session` ("deleted_at" desc,"id" asc) WHERE "agent_session"."deleted_at" IS NOT NULL;--> statement-breakpoint
DROP INDEX `agent_task_run_status_idx`;--> statement-breakpoint
CREATE INDEX `agent_task_run_status_scheduled_id_idx` ON `agent_task_run` (`status`,"scheduled_at" desc,"id" desc);--> statement-breakpoint
DROP INDEX `artifact_topic_idx`;--> statement-breakpoint
CREATE INDEX `artifact_topic_reported_idx` ON `artifact` (`topic_id`,`reported_at`);--> statement-breakpoint
DROP INDEX `plugin_component_plugin_id_idx`;--> statement-breakpoint
DROP INDEX `plugin_entity_state_plugin_id_idx`;--> statement-breakpoint
DROP INDEX `plugin_kv_plugin_id_idx`;--> statement-breakpoint
DROP INDEX `plugin_secret_plugin_id_idx`;--> statement-breakpoint
DROP INDEX `topic_last_activity_at_idx`;--> statement-breakpoint
DROP INDEX `topic_updated_at_idx`;--> statement-breakpoint
CREATE INDEX `topic_last_activity_at_id_idx` ON `topic` ("last_activity_at" desc,"id" asc);--> statement-breakpoint
CREATE INDEX `topic_updated_at_id_idx` ON `topic` ("updated_at" desc,"id" asc);--> statement-breakpoint
CREATE INDEX `topic_created_at_id_idx` ON `topic` ("created_at" desc,"id" asc);--> statement-breakpoint
CREATE INDEX `topic_deleted_at_id_idx` ON `topic` ("deleted_at" desc,"id" asc) WHERE "topic"."deleted_at" IS NOT NULL;--> statement-breakpoint
DROP INDEX `translate_history_created_at_idx`;--> statement-breakpoint
CREATE INDEX `translate_history_created_at_id_idx` ON `translate_history` ("created_at" desc,"id" asc);--> statement-breakpoint
CREATE INDEX `translate_history_source_lang_idx` ON `translate_history` (`source_language`);--> statement-breakpoint
CREATE INDEX `translate_history_target_lang_idx` ON `translate_history` (`target_language`);--> statement-breakpoint
CREATE INDEX `agent_model_idx` ON `agent` (`model`);--> statement-breakpoint
CREATE INDEX `agent_plan_model_idx` ON `agent` (`plan_model`);--> statement-breakpoint
CREATE INDEX `agent_small_model_idx` ON `agent` (`small_model`);--> statement-breakpoint
CREATE INDEX `agent_deleted_at_id_idx` ON `agent` ("deleted_at" desc,"id" asc) WHERE "agent"."deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_session_context_durable_native_idx` ON `agent_session_context` (`durable_store_id`,`native_thread_id`);--> statement-breakpoint
CREATE INDEX `agent_session_context_kind_native_idx` ON `agent_session_context` (`runtime_kind`,`native_thread_id`);--> statement-breakpoint
CREATE INDEX `agent_session_context_active_status_idx` ON `agent_session_context` (`status`) WHERE "agent_session_context"."status" IN ('pending', 'active');--> statement-breakpoint
CREATE INDEX `agent_session_message_part_data_clear_idx` ON `agent_session_message_part` (`message_id`) WHERE "agent_session_message_part"."type" = 'data-clear';--> statement-breakpoint
CREATE INDEX `agent_session_message_part_tool_call_idx` ON `agent_session_message_part` (`session_id`,"payload" ->> '$.toolCallId') WHERE "agent_session_message_part"."type" = 'dynamic-tool' OR "agent_session_message_part"."type" LIKE 'tool-%';--> statement-breakpoint
CREATE INDEX `agent_session_message_session_local_cost_idx` ON `agent_session_message` (`session_id`,"created_at" desc,"id" desc) WHERE json_valid("agent_session_message"."data") AND json_type("agent_session_message"."data", '$.localSessionCost') = 'object';--> statement-breakpoint
CREATE INDEX `agent_session_message_active_delivery_idx` ON `agent_session_message` (`session_id`) WHERE "agent_session_message"."delivery_status" IN ('accepted', 'delivering');--> statement-breakpoint
CREATE INDEX `agent_session_message_active_sender_delivery_idx` ON `agent_session_message` (`delivery_sender_session_id`) WHERE "agent_session_message"."delivery_status" IN ('accepted', 'delivering');--> statement-breakpoint
CREATE INDEX `agent_session_message_unsettled_status_idx` ON `agent_session_message` (`session_id`) WHERE "agent_session_message"."status" = 'pending';--> statement-breakpoint
CREATE INDEX `assistant_model_id_idx` ON `assistant` (`model_id`);--> statement-breakpoint
CREATE INDEX `assistant_group_id_idx` ON `assistant` (`group_id`);--> statement-breakpoint
CREATE INDEX `assistant_deleted_at_id_idx` ON `assistant` ("deleted_at" desc,"id" asc) WHERE "assistant"."deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_knowledge_base_kb_id_idx` ON `agent_knowledge_base` (`knowledge_base_id`);--> statement-breakpoint
CREATE INDEX `agent_mcp_server_mcp_id_idx` ON `agent_mcp_server` (`mcp_server_id`);--> statement-breakpoint
CREATE INDEX `assistant_knowledge_base_kb_id_idx` ON `assistant_knowledge_base` (`knowledge_base_id`);--> statement-breakpoint
CREATE INDEX `assistant_mcp_server_mcp_id_idx` ON `assistant_mcp_server` (`mcp_server_id`);--> statement-breakpoint
CREATE INDEX `fe_deleted_created_id_idx` ON `file_entry` (`deleted_at`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `fe_cleanup_policy_created_idx` ON `file_entry` (`created_at`) WHERE "file_entry"."cleanup_policy" = 'delete_when_unreferenced';--> statement-breakpoint
CREATE INDEX `fe_internal_missing_hash_idx` ON `file_entry` (`id`) WHERE "file_entry"."origin" = 'internal' AND "file_entry"."content_hash" IS NULL;--> statement-breakpoint
CREATE INDEX `job_pending_dispatch_idx` ON `job` (`queue`,`priority`,`scheduled_at`) WHERE "job"."status" = 'pending' AND "job"."cancel_requested" = 0;--> statement-breakpoint
CREATE INDEX `job_delayed_scheduled_at_idx` ON `job` (`scheduled_at`) WHERE "job"."status" = 'delayed';--> statement-breakpoint
CREATE INDEX `job_status_finished_at_idx` ON `job` (`status`,`finished_at`);--> statement-breakpoint
CREATE INDEX `job_type_status_created_id_idx` ON `job` (`type`,`status`,"created_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX `job_type_schedule_idx` ON `job` (`type`,`schedule_id`) WHERE "job"."schedule_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `knowledge_base_embedding_model_idx` ON `knowledge_base` (`embedding_model_id`);--> statement-breakpoint
CREATE INDEX `knowledge_base_rerank_model_idx` ON `knowledge_base` (`rerank_model_id`);--> statement-breakpoint
CREATE INDEX `knowledge_item_base_status_idx` ON `knowledge_item` (`base_id`,`status`);--> statement-breakpoint
CREATE INDEX `knowledge_item_non_completed_status_idx` ON `knowledge_item` (`status`,`base_id`,`id`) WHERE "knowledge_item"."status" != 'completed';--> statement-breakpoint
CREATE INDEX `message_topic_parent_idx` ON `message` (`topic_id`,`parent_id`);--> statement-breakpoint
CREATE INDEX `notification_record_unread_time_idx` ON `notification_record` (`created_at`) WHERE "notification_record"."dismissed_at" IS NULL AND "notification_record"."read_at" IS NULL;--> statement-breakpoint
CREATE INDEX `notification_record_unread_kind_time_idx` ON `notification_record` (`kind`,`created_at`) WHERE "notification_record"."dismissed_at" IS NULL AND "notification_record"."read_at" IS NULL;--> statement-breakpoint
CREATE INDEX `painting_deleted_order_id_idx` ON `painting` (`deleted_at`,`order_key`,`id`);--> statement-breakpoint
CREATE INDEX `painting_deleted_at_id_idx` ON `painting` ("deleted_at" desc,"id" asc) WHERE "painting"."deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `painting_provider_id_idx` ON `painting` (`provider_id`);--> statement-breakpoint
CREATE INDEX `remote_command_accepted_status_idx` ON `remote_command` (`status`) WHERE "remote_command"."status" = 'accepted';