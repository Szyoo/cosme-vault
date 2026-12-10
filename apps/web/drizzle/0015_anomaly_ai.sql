-- 诊断页的异常也交给 AI：记录自动处理次数与结论。
ALTER TABLE `anomalies` ADD `ai_attempts` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `anomalies` ADD `ai_verdict` text;
--> statement-breakpoint
ALTER TABLE `anomalies` ADD `ai_note` text;
