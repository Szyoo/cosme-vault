-- 「交给 AI」：记录每条投递被 AI 处理的次数与结论。
-- 次数用来给自动处理封顶（最多 2 次），结论在界面上展示 AI 做了什么。
ALTER TABLE `account_presents` ADD `ai_attempts` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `account_presents` ADD `ai_note` text;
--> statement-breakpoint
-- 数据修复：因登录墙失败的记录（会话已恢复）放回待抽，与奖品本身无关，不必人工确认。
UPDATE `account_presents`
SET `status` = 'pending', `error` = NULL
WHERE `status` = 'failed'
  AND (`error` LIKE '%授权服务器%' OR `error` LIKE '%登录墙文案%' OR `error` LIKE '账号未登录%')
  AND EXISTS (SELECT 1 FROM `accounts` a WHERE a.`id` = `account_presents`.`account_id` AND a.`login_needed_at` IS NULL);
--> statement-breakpoint
-- AI / 人工作答沉淀的规则：同一道题下次直接套用，不再问 AI。
CREATE TABLE `ai_rules` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `kind` text NOT NULL,
  `signature` text NOT NULL,
  `prompt` text NOT NULL,
  `answer` text NOT NULL,
  `reason` text,
  `source` text NOT NULL,
  `hits` integer DEFAULT 0 NOT NULL,
  `created_at` text NOT NULL,
  `last_used_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ai_rules_signature_unique` ON `ai_rules` (`signature`);
