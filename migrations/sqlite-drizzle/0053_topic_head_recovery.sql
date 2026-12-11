-- Repair invalid non-null heads from each live topic's virtual root.
WITH RECURSIVE invalid_topics(topic_id, root_id) AS (
  SELECT t.id, root.id
  FROM topic t
  LEFT JOIN message root
    ON root.topic_id = t.id AND root.parent_id IS NULL
      AND root.deleted_at IS NULL AND root.role = 'root'
  WHERE t.deleted_at IS NULL AND t.active_node_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM message head
      WHERE head.id = t.active_node_id AND head.topic_id = t.id
        AND head.deleted_at IS NULL AND head.role != 'root'
    )
),
reachable(id, topic_id) AS (
  SELECT root_id, topic_id FROM invalid_topics WHERE root_id IS NOT NULL
  UNION ALL
  -- Probe the parent index for each reached node instead of rescanning the topic.
  SELECT child.id, r.topic_id FROM reachable r
  CROSS JOIN message child
    ON child.parent_id = r.id AND +child.topic_id = r.topic_id AND child.deleted_at IS NULL
),
ranked_candidates AS (
  SELECT r.topic_id, m.id, row_number() OVER (
    PARTITION BY r.topic_id
    ORDER BY CASE WHEN m.role = 'user' AND m.status = 'success' AND json_valid(m.data)
      THEN json_type(m.data, '$.parts') IS NULL
        OR (json_type(m.data, '$.parts') = 'array' AND json_array_length(m.data, '$.parts') = 0)
      ELSE 0 END ASC, m.created_at DESC, m.id DESC
  ) AS rank
  FROM reachable r
  CROSS JOIN message m ON m.id = r.id
  WHERE m.role != 'root'
    AND NOT EXISTS (
      SELECT 1 FROM message c
      WHERE c.parent_id = m.id AND +c.topic_id = m.topic_id AND c.deleted_at IS NULL
        AND NOT (
          CASE WHEN c.role = 'user' AND c.status = 'success' AND json_valid(c.data)
            THEN json_type(c.data, '$.parts') IS NULL
              OR (json_type(c.data, '$.parts') = 'array' AND json_array_length(c.data, '$.parts') = 0)
            ELSE 0 END
          AND NOT EXISTS (
            SELECT 1 FROM message ch
            WHERE ch.parent_id = c.id AND +ch.topic_id = c.topic_id AND ch.deleted_at IS NULL
          )
        )
    )
),
resolved(topic_id, endpoint_id) AS (
  SELECT i.topic_id, c.id
  FROM invalid_topics i
  LEFT JOIN ranked_candidates c ON c.topic_id = i.topic_id AND c.rank = 1
)
UPDATE topic AS t SET active_node_id = r.endpoint_id
FROM resolved r
WHERE t.id = r.topic_id;
