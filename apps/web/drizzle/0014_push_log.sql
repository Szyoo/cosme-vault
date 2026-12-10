-- 推送闸门：同一件事在冷却期内只推一次，压下的次数在下次推送时一并说明。
CREATE TABLE `push_log` (
  `key` text PRIMARY KEY NOT NULL,
  `last_sent_at` text NOT NULL,
  `suppressed` integer DEFAULT 0 NOT NULL
);
