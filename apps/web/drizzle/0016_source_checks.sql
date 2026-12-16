-- 「列表来源未识别」也交给 AI：每个来源保留最近一次判断。
CREATE TABLE `source_checks` (
  `source` text PRIMARY KEY NOT NULL,
  `signature` text NOT NULL,
  `verdict` text NOT NULL,
  `note` text NOT NULL,
  `checked_at` text NOT NULL
);
