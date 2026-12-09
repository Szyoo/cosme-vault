-- 账号「登录失效」状态：撞到登录墙后暂停该账号的投递派发，并推送提醒人去重新登录。
--
-- 起因（2026-12-09 发现）：两个账号的会话在 11-04 过期后，每个定时批次仍给它们派发
-- 全部待抽奖品，每个都因「账号未登录」失败——5 周 17000+ 条失败任务，却没有任何提醒。
-- 这两列让控制面记住「在等人登录」：非空期间不派发，登录成功自动恢复。

ALTER TABLE `accounts` ADD `login_needed_at` text;
--> statement-breakpoint
ALTER TABLE `accounts` ADD `login_reminded_at` text;
--> statement-breakpoint
-- 回填：最近 3 天内有「账号未登录」失败 draw 的账号，直接标为登录失效，
-- 部署后就能立刻看到提醒，不必再等下一次撞墙。
UPDATE `accounts`
SET `login_needed_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE `credentials_enc` IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM `jobs` j
    WHERE j.`kind` = 'draw'
      AND j.`status` = 'failed'
      AND j.`error` LIKE '账号未登录%'
      AND j.`created_at` > datetime('now', '-3 day')
      AND json_extract(j.`payload`, '$.accountId') = `accounts`.`id`
  );
