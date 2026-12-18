INSERT INTO plugin (id, source, enabled, created_at, updated_at)
SELECT id, source, install_state = 'installed-enabled', created_at, updated_at
FROM plugin_installation;
--> statement-breakpoint
UPDATE plugin_component
SET enabled = COALESCE((SELECT is_active FROM mcp_server WHERE id = plugin_component.target_id), 0)
WHERE kind = 'mcp';
--> statement-breakpoint
UPDATE plugin_component
SET enabled = COALESCE((SELECT is_enabled FROM agent_global_skill WHERE id = plugin_component.target_id), 0)
WHERE kind = 'skill';
--> statement-breakpoint
INSERT INTO mcp_tool (server_id, tool_name, enabled, auto_approve)
SELECT server_id, tool_name, MIN(enabled), MIN(auto_approve)
FROM (
  SELECT s.id AS server_id, item.value AS tool_name, 0 AS enabled, NULL AS auto_approve
  FROM mcp_server s, json_each(s.disabled_tools) item WHERE item.type = 'text'
  UNION ALL
  SELECT s.id, item.value, NULL, 0
  FROM mcp_server s, json_each(s.disabled_auto_approve_tools) item WHERE item.type = 'text'
)
GROUP BY server_id, tool_name;
--> statement-breakpoint
-- In a saved denylist, an omitted preset tool was explicitly allowed.
WITH preset(name, names) AS (
  VALUES ('@cherry/filesystem', '["write","edit","delete"]'),
         ('@cherry/kling', '["text_to_image","image_to_image","text_to_video","image_to_video","omni_ref_video","motion_control","text_to_audio","audio_edit","draft_to_final_video","element_delete","voice_delete"]')
)
INSERT INTO mcp_tool (server_id, tool_name, auto_approve)
SELECT s.id, tool.value, 1
FROM mcp_server s JOIN preset p ON p.name = CASE WHEN s.name = '@cherry/kling-cn' THEN '@cherry/kling' ELSE s.name END
JOIN json_each(p.names) tool
WHERE s.install_source = 'builtin' AND json_type(s.disabled_auto_approve_tools) = 'array'
ON CONFLICT(server_id, tool_name) DO UPDATE SET auto_approve = 1 WHERE mcp_tool.auto_approve IS NULL;
