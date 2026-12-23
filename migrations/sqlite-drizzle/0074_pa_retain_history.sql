-- Move trusted admission and the single correction claim to their source rows.
UPDATE agent_session_message AS m
SET data = json_set(m.data, '$.paInput', json_object(
  'id', p.id, 'project', json(p.project), 'workRef', p.work_ref, 'revision', p.revision
))
FROM assistant_publication AS p
WHERE p.kind = 'input' AND p.session_id = m.session_id AND p.source_id = m.id;
--> statement-breakpoint
UPDATE agent_session_message AS m
SET data = json_set(m.data, '$.paCorrected', json('true'))
FROM assistant_publication AS p
WHERE p.kind = 'correction' AND p.session_id = m.session_id AND p.source_id = m.id;
--> statement-breakpoint
UPDATE agent_task_run AS r
SET requested_delivery = json_set(r.requested_delivery, '$.publication', json_object(
  'sourceId', p.source_id, 'workspaceId', json_extract(p.project, '$.workspaceId'), 'at', p.created_at
))
FROM assistant_publication AS p
WHERE r.local_publication_id = p.id AND r.report_session_id = p.session_id
  AND p.intent = 'schedule:' || r.id AND r.requested_delivery IS NOT NULL;
--> statement-breakpoint
-- Pre-declaration replies have no matching Pi tool result. Keep this read-only archive with
-- its input so deleting a source still removes its replies and the active branch stays intact.
UPDATE agent_session_message AS m
SET data = json_set(m.data, '$.paHistorical', json(archive.entries))
FROM (
  SELECT p.session_id, p.source_id, json_group_array(json_object(
    'id', p.id, 'createdAt', p.created_at, 'kind', p.kind, 'text', p.text,
    'files', json(p.files), 'intent', p.intent, 'workRef', p.work_ref, 'revision', p.revision,
    'workspaceId', json_extract(p.project, '$.workspaceId')
  ) ORDER BY p.created_at, p.id) AS entries
  FROM assistant_publication AS p
  WHERE p.kind IN ('answer','progress','notice') AND NOT EXISTS (
    SELECT 1 FROM agent_task_run AS r WHERE r.local_publication_id = p.id
      AND r.report_session_id = p.session_id AND json_type(r.requested_delivery, '$.publication') = 'object'
  )
  GROUP BY p.session_id, p.source_id
) AS archive
WHERE archive.session_id = m.session_id AND archive.source_id = m.id;
