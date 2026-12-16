/**
 * 数据模型（Drizzle / SQLite）。
 *
 * 三表核心沿用二代 draw4cosme 的设计：账号、奖品、账号×奖品状态，
 * 支持「多 cosme 账号串行轮抽」。另加 jobs / runner_logs 支撑 pull 模型与实时日志。
 */
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/** cosme 账号：凭证与个人资料加密后存 credentialsEnc（AES-256-GCM，主密钥在 env/secret） */
export const accounts = sqliteTable("accounts", {
  id: text("id").primaryKey(),
  label: text("label").notNull(), // 展示名（非机密）
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  /** 加密后的凭证 + 个人资料（邮箱/密码/姓名/年龄/职业等）；null 表示未配置 */
  credentialsEnc: text("credentials_enc"),
  /**
   * 最近一次「会话有效」的证明时刻。任何一次成功的 scan/draw/login 任务都算证明
   * （会话在常驻 Mac 的 profile 里，网页无从直接探测，只能靠任务侧回传的事实）。
   * 驱动设置页「激活登录」按钮显隐：近期有证明就不显示。
   */
  sessionOkAt: text("session_ok_at"),
  /**
   * 撞到登录墙（会话失效）的起始时刻；非空期间不再给该账号派发投递，等人重新登录。
   * 成功的登录 / 投递证明会清掉它并自动恢复派发（见 lib/session.ts）。
   */
  loginNeededAt: text("login_needed_at"),
  /** 上次为「登录失效」推送提醒的时刻，用来限频（见 lib/session.ts 的 remindLoginNeeded） */
  loginRemindedAt: text("login_reminded_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

/** 奖品：全局唯一，多账号共享一份扫描结果 */
export const presents = sqliteTable(
  "presents",
  {
    id: text("id").primaryKey(),
    // 与 contract 的 PresentSource 保持一致；mobileAll 是手机版全量列表（奖品的大头）
    source: text("source", { enum: ["normal", "brandFanClub", "brandFanClubViaBrand", "produceMember", "tieupCampaign"] }).notNull(),
    link: text("link").notNull(),
    name: text("name").notNull(),
    brand: text("brand"),
    imageUrl: text("image_url"),
    /** 应募期间，只放日期区间 */
    period: text("period"),
    /** 数量与形式，如「計20名様現品」 */
    quantity: text("quantity"),
    /** 一句话文案 */
    tagline: text("tagline"),
    scannedAt: text("scanned_at").notNull().default(sql`(datetime('now'))`),
  },
  (t) => [uniqueIndex("presents_link_uq").on(t.link)],
);

/** 账号 × 奖品的抽取状态 */
export const accountPresents = sqliteTable(
  "account_presents",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    presentId: text("present_id")
      .notNull()
      .references(() => presents.id, { onDelete: "cascade" }),
    status: text("status", {
      enum: ["pending", "drawn", "needsChoice", "expired", "gone", "alreadyEntered", "failed", "unknownPattern"],
    })
      .notNull()
      .default("pending"),
    /** 命中的流程模式名（@COSME 多类别多模式，便于统计与排查） */
    pattern: text("pattern"),
    /** status=unknownPattern 时的现场诊断包（PatternDiagnostics 的 JSON） */
    diagnostics: text("diagnostics"),
    /** needsChoice 时暂存待用户选择的内容（PendingChoice[] 的 JSON） */
    pendingChoices: text("pending_choices"),
    /** 用户已做的选择（Record<questionId, optionId> 的 JSON），恢复任务时回传给 runner */
    resolvedChoices: text("resolved_choices"),
    error: text("error"),
    drawnAt: text("drawn_at"),
    /** 已交给 AI 处理的次数（自动处理最多 2 次，防止「AI 重投 → 又失败 → 再交 AI」循环） */
    aiAttempts: integer("ai_attempts").notNull().default(0),
    /** AI 最近一次处理的结论（做了什么、为什么），界面上展示 */
    aiNote: text("ai_note"),
    updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
  },
  (t) => [uniqueIndex("account_present_uq").on(t.accountId, t.presentId)],
);

/** 任务队列：runner 用 pull 模型领取（status 从 queued → running → done/failed） */
export const jobs = sqliteTable("jobs", {
  id: text("id").primaryKey(),
  kind: text("kind", { enum: ["scan", "draw", "inspect", "login"] }).notNull(),
  status: text("status", { enum: ["queued", "running", "done", "failed"] })
    .notNull()
    .default("queued"),
  /** 任务载荷（Job 去掉 id/kind 后的 JSON） */
  payload: text("payload").notNull(),
  /** 触发来源：cron 定时 或 manual 手动 */
  trigger: text("trigger", { enum: ["cron", "manual"] }).notNull().default("manual"),
  /**
   * 同一次用户操作产生的所有 job 共享一个 batch_id。
   *
   * 存在的理由：队列原先按 job 展示，而一轮会产生上百个 draw（一个奖品一个 job），
   * 界面上就成了「26 个任务在排队」——那是内部实现，不是用户的操作单位。
   * 用户想的是「一轮」算一个任务、「单独点重跑」算一个任务。
   */
  batchId: text("batch_id"),
  /**
   * 'run'    = 跑一轮（scan + 它派发出的 draw）
   * 'scan'   = 仅检测（只扫描，**不**自动派发投递——applyReport 据此跳过 dispatch）
   * 'draw'   = 仅抽取（不扫描，直接派发现有的待投递）
   * 'single' = 手动点的单个奖品
   */
  batchKind: text("batch_kind", { enum: ["run", "scan", "draw", "single"] }),
  result: text("result"), // JobReport 的 JSON
  error: text("error"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
});

/** runner 实时日志（网页展示运行状态） */
export const runnerLogs = sqliteTable("runner_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobId: text("job_id"),
  at: text("at").notNull(),
  level: text("level", { enum: ["info", "warn", "error"] }).notNull().default("info"),
  text: text("text").notNull(),
});

/** 管理员账号（单用户；库里无账号时首次登录用 ADMIN_USERNAME/ADMIN_PASSWORD 自动建号） */
export const adminUsers = sqliteTable("admin_users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  /** scrypt:salt:hash */
  passwordHash: text("password_hash").notNull(),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

/**
 * runner 心跳。
 *
 * 原先存在进程内存里，但 Next 多 worker 时写心跳的 API 路由与渲染页面的进程
 * 可能不是同一个，导致「在线」状态误报为离线。单行表（id 固定为 'runner'）。
 */
export const runnerState = sqliteTable("runner_state", {
  id: text("id").primaryKey(),
  location: text("location").notNull(),
  at: text("at").notNull(),
  busyJobId: text("busy_job_id"),
});

/**
 * 应用设置（键值对）。目前放 Bark 推送配置。
 *
 * 为什么进库而不是只靠 .env：要**在网页里就能配**（不用登进服务器改环境变量
 * 再重启）。读取顺序：库里有值用库里的，没有回落到环境变量——已有的 .env 部署不受影响。
 */
export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

/**
 * 做题时顺手采下的问卷题库（CapturedQuestion[] 的 JSON）。
 * 用途：为重建关键词匹配库积累真实题目——runner 作答前扫描到的结构原样落库，
 * 零额外页面访问。每奖品存最新一份（问卷内容基本不变）。
 */
export const surveyCaptures = sqliteTable("survey_captures", {
  presentId: text("present_id").primaryKey(),
  url: text("url").notNull(),
  questions: text("questions").notNull(),
  capturedAt: text("captured_at").notNull(),
});

/**
 * 异常聚合（指纹去重）。
 *
 * 同一种异常只留一份现场 + 累计次数（127 个奖品撞同一个登录墙 → 1 行 seen_count=127）。
 * `seen_count` 同时是「可复现性」的判据：首次出现允许自动重试，重现即需人工介入
 * （目标：减少人工介入频率，但可复现的异常必须报出来）。
 */
export const anomalies = sqliteTable("anomalies", {
  fingerprint: text("fingerprint").primaryKey(),
  url: text("url").notNull(),
  title: text("title").notNull(),
  triedPatterns: text("tried_patterns").notNull(),
  elements: text("elements").notNull(),
  bodyExcerpt: text("body_excerpt").notNull(),
  /** 现场截图（JPEG data URI，由 runner 内嵌回传——控制面读不到常驻 Mac 的文件） */
  screenshot: text("screenshot"),
  /** 截图失败时的降级：HTML 快照，诊断页用 sandbox iframe 还原成可视页面 */
  htmlSnapshot: text("html_snapshot"),
  seenCount: integer("seen_count").notNull().default(1),
  firstSeenAt: text("first_seen_at").notNull(),
  lastSeenAt: text("last_seen_at").notNull(),
  /** 人工标记已处理的时刻；非空则不在诊断页的待处理列表里 */
  resolvedAt: text("resolved_at"),
  /** 自动交给 AI 的次数（封顶见 lib/anomaly-solve.ts） */
  aiAttempts: integer("ai_attempts").notNull().default(0),
  /** AI / 固定判定的结论：retry · expired · gone · alreadyEntered · needsCode */
  aiVerdict: text("ai_verdict"),
  aiNote: text("ai_note"),
});

/**
 * 「交给 AI」沉淀下来的作答规则：同一道题（题干 + 选项文本的签名）答过一次，下次直接套用，不再问 AI。
 * - kind=choice：answer 是选项**文本**（选项 id 每份问卷都不同，文本才稳定）
 * - kind=failure：answer 是对某类失败（错误指纹）的处置 retry / giveUp
 * source：ai = AI 作答；manual = 用户在选择页亲手选的（优先级相同，后写覆盖前写）。
 */
export const aiRules = sqliteTable("ai_rules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["choice", "failure", "page"] }).notNull(),
  signature: text("signature").notNull().unique(),
  /** 人看的题干 / 错误摘要 */
  prompt: text("prompt").notNull(),
  answer: text("answer").notNull(),
  reason: text("reason"),
  source: text("source", { enum: ["ai", "manual"] }).notNull(),
  hits: integer("hits").notNull().default(0),
  createdAt: text("created_at").notNull(),
  lastUsedAt: text("last_used_at"),
});


/**
 * 推送闸门的记录：同一件事（key）在冷却期内只推一次（见 lib/notify.ts）。
 * 2026-12-10：同一种异常 / 同一条失败随每轮批次反复推送，手机被刷屏。
 */
export const pushLog = sqliteTable("push_log", {
  key: text("key").primaryKey(),
  lastSentAt: text("last_sent_at").notNull(),
  /** 冷却期内被压下的次数（下次推送时带上「期间又出现 N 次」） */
  suppressed: integer("suppressed").notNull().default(0),
});

/** 「列表来源未识别」的最近一次判断（每个来源一行，见 lib/source-solve.ts） */
export const sourceChecks = sqliteTable("source_checks", {
  source: text("source").primaryKey(),
  signature: text("signature").notNull(),
  verdict: text("verdict", { enum: ["blocked", "login", "retry", "empty", "needsCode"] }).notNull(),
  note: text("note").notNull(),
  checkedAt: text("checked_at").notNull(),
});
