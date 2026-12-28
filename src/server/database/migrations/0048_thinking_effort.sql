UPDATE conversation_generation_settings SET settings_json = json_set(settings_json, '$.thinkingEffort', json('null')) WHERE json_valid(settings_json);
--> statement-breakpoint
UPDATE message_variant_data SET value = json_set(value, '$.generationSettings.thinkingEffort', json('null'))
WHERE namespace = 'generation' AND key = 'provenance' AND json_valid(value);
--> statement-breakpoint
UPDATE active_generation SET provenance_value = json_set(provenance_value, '$.generationSettings.thinkingEffort', json('null'))
WHERE json_valid(provenance_value);
--> statement-breakpoint
UPDATE library_data SET value = json_set(value, '$.thinkingEffort', 'low') WHERE namespace = 'box:memory' AND key = 'settings' AND json_valid(value);
