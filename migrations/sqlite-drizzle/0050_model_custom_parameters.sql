ALTER TABLE `user_model` ADD `custom_parameters` text;--> statement-breakpoint
WITH ranked AS (
  SELECT
    a.model_id,
    entry.value ->> '$.name' AS name,
    json_object(
      'name', entry.value ->> '$.name',
      'type', entry.value ->> '$.type',
      'value', entry.value -> '$.value'
    ) AS parameter,
    row_number() OVER (
      PARTITION BY a.id, entry.value ->> '$.name'
      ORDER BY entry.key DESC
    ) AS rank
  FROM assistant AS a
  JOIN user_model AS model ON model.id = a.model_id
  JOIN user_provider AS provider ON provider.provider_id = model.provider_id
  CROSS JOIN json_each(a.settings, '$.customParameters') AS entry
  WHERE a.deleted_at IS NULL
    AND json_type(a.settings, '$.customParameters') = 'array'
    AND entry.type = 'object'
    AND trim(entry.value ->> '$.name', char(9, 10, 11, 12, 13, 32)) <> ''
    AND provider.provider_id NOT IN ('cherryai', 'cherryai-subscription', 'local-embedding')
    AND provider.preset_provider_id IS NOT 'cherryai'
),
agreed AS (
  SELECT model_id, name, min(parameter) AS parameter
  FROM ranked
  WHERE rank = 1
  GROUP BY model_id, name
  HAVING count(DISTINCT parameter) = 1
)
UPDATE user_model
SET custom_parameters = migrated.parameters
FROM (
  SELECT model_id, json_group_array(json(parameter) ORDER BY name) AS parameters
  FROM agreed
  GROUP BY model_id
) AS migrated
WHERE user_model.id = migrated.model_id;
--> statement-breakpoint
UPDATE assistant
SET settings = json_remove(settings, '$.customParameters')
WHERE json_type(settings, '$.customParameters') IS NOT NULL;
