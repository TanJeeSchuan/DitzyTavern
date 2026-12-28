UPDATE `library_data` SET `value` = json_set(`value`, '$.concurrency', 4) WHERE `namespace` = 'box:memory' AND `key` = 'settings' AND json_valid(`value`);
