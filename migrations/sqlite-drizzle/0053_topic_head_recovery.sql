-- Keep valid branch selections and streaming anchors. Recover stale heads within their own subtrees.
WITH RECURSIVE topics_needing_head(topic_id, anchor_id) AS (
  SELECT t.id, coalesce(head.id, root.id)
  FROM topic t
  LEFT JOIN message head
    ON head.id = t.active_node_id AND head.topic_id = t.id AND head.deleted_at IS NULL AND head.role != 'root'
  LEFT JOIN message root
    ON head.id IS NULL AND root.topic_id = t.id AND root.parent_id IS NULL
      AND root.deleted_at IS NULL AND root.role = 'root'
  WHERE t.deleted_at IS NULL AND t.active_node_id IS NOT NULL
    AND (
      (root.id IS NOT NULL AND EXISTS (
        SELECT 1 FROM message child
        WHERE child.parent_id = root.id AND +child.topic_id = t.id AND child.deleted_at IS NULL
      ))
      OR EXISTS (
        SELECT 1 FROM message c
        WHERE c.parent_id = head.id AND +c.topic_id = t.id AND c.deleted_at IS NULL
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
    )
),
reachable(id, topic_id) AS (
  SELECT anchor_id, topic_id FROM topics_needing_head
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
)
UPDATE topic AS t SET active_node_id = c.id
FROM ranked_candidates c
WHERE t.id = c.topic_id AND c.rank = 1
  AND t.deleted_at IS NULL AND t.active_node_id IS NOT NULL AND t.active_node_id IS NOT c.id;
--> statement-breakpoint
UPDATE topic
SET active_node_id = NULL
WHERE deleted_at IS NULL
  AND active_node_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM message head
    WHERE head.id = topic.active_node_id
      AND head.topic_id = topic.id
      AND head.deleted_at IS NULL
      AND head.role != 'root'
  );
