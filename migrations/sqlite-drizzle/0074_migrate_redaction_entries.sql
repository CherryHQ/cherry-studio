-- Copy both collections before removing them from the preference in the same migration transaction.
INSERT INTO redaction_rule (id, name, pattern, is_regex, category, enabled)
SELECT entry.value ->> 'id', entry.value ->> 'name', entry.value ->> 'pattern',
       entry.value ->> 'isRegex', entry.value ->> 'category', entry.value ->> 'enabled'
FROM preference AS p, json_each(p.value, '$.customRules') AS entry
WHERE p.scope = 'default' AND p.key = 'feature.redaction.settings'
ORDER BY entry.key;
--> statement-breakpoint
INSERT INTO redaction_whitelist (id, value, note, created_at)
SELECT entry.value ->> 'id', entry.value ->> 'value', entry.value ->> 'note', entry.value ->> 'createdAt'
FROM preference AS p, json_each(p.value, '$.whitelist') AS entry
WHERE p.scope = 'default' AND p.key = 'feature.redaction.settings'
ORDER BY entry.key;
--> statement-breakpoint
UPDATE preference SET value = json_remove(value, '$.customRules', '$.whitelist')
WHERE scope = 'default' AND key = 'feature.redaction.settings';
