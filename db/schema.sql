-- D1 schema（DESIGN.md §7.1，两处需保持一致）

CREATE TABLE installations (
  installation_id INTEGER PRIMARY KEY,
  account_login   TEXT NOT NULL,
  account_type    TEXT,                  -- User | Organization
  plan_id         INTEGER,               -- P3 前恒 NULL
  created_at      TEXT NOT NULL
);

CREATE TABLE repos (
  installation_id      INTEGER NOT NULL,
  name                 TEXT NOT NULL,    -- owner/repo
  default_branch       TEXT,
  enabled              INTEGER NOT NULL DEFAULT 1,
  is_private           INTEGER,          -- D16：NULL = 未知（run 期由 RunDescriptor 回填）
  last_run_at          TEXT,
  -- D21：每仓一条 digest issue 的指针（"哪些图片没能优化"）
  report_issue_number  INTEGER,
  report_issue_state   TEXT,             -- open | closed | disabled（仓库关了 Issues）
  report_fingerprint   TEXT,             -- 上次写入的异常项指纹（结论没变就不重写）
  PRIMARY KEY (installation_id, name)
);
-- `repos.default_branch_override` 已清理（2026-11-28 核对远端 `PRAGMA table_info(repos)`
-- 已无该列；分支覆盖以 `settings` 表为准，见 dashboard/api.ts 的 SETTING_DEFAULT_BRANCH）。
-- 仅当自家旧库仍带此列时执行一次：
--   ALTER TABLE repos DROP COLUMN default_branch_override;
-- D16 既有库升级：
--   ALTER TABLE repos ADD COLUMN is_private INTEGER;
-- D21 既有库升级：
--   ALTER TABLE repos ADD COLUMN report_issue_number INTEGER;
--   ALTER TABLE repos ADD COLUMN report_issue_state TEXT;
--   ALTER TABLE repos ADD COLUMN report_fingerprint TEXT;

-- D16 计费层：GitHub Marketplace 购买状态（webhook `marketplace_purchase` 落库）。
-- `account_id` = GitHub 账户 id（User/Organization）；`plan_id` 由 listing 创建时分配，
-- 与 env `PLAN_PRIVATE_CAPS` 的键对应。`state` = active | cancelled。
CREATE TABLE IF NOT EXISTS marketplace_purchases (
  account_id    INTEGER PRIMARY KEY,
  account_login TEXT,
  plan_id       INTEGER NOT NULL,
  plan_name     TEXT,
  state         TEXT NOT NULL DEFAULT 'active',
  updated_at    TEXT NOT NULL
);

CREATE TABLE runs (
  run_id          TEXT PRIMARY KEY,      -- = Workflow instance id
  installation_id INTEGER NOT NULL,
  repo            TEXT NOT NULL,
  trigger         TEXT NOT NULL,         -- installation|push|schedule|manual|recovery
  state           TEXT NOT NULL,
  base_sha        TEXT,
  commit_sha      TEXT,
  pr_number       INTEGER,
  images_total    INTEGER,
  images_optimized INTEGER,
  bytes_before    INTEGER,
  bytes_after     INTEGER,
  min_kb_reduced  INTEGER,
  error           TEXT,
  created_at      TEXT NOT NULL,
  finished_at     TEXT
);
CREATE INDEX idx_runs_repo ON runs(repo, created_at DESC);
-- 保留策略（maintenance.ts）：按 created_at 扫过期 run
CREATE INDEX idx_runs_created ON runs(created_at);

CREATE TABLE image_cache (
  installation_id INTEGER NOT NULL,
  repo            TEXT NOT NULL,
  path            TEXT NOT NULL,
  source_hash     TEXT NOT NULL,         -- 原 blob sha
  result_hash     TEXT,
  source_size     INTEGER,
  result_size     INTEGER,
  optimized_at    TEXT,
  PRIMARY KEY (installation_id, repo, path, source_hash)
);

CREATE TABLE deliveries (
  delivery_id TEXT PRIMARY KEY,
  event       TEXT,
  received_at TEXT NOT NULL
);
-- 保留策略（maintenance.ts）：按 received_at 扫过期投递记录
CREATE INDEX idx_deliveries_received ON deliveries(received_at);

CREATE TABLE pulls (
  installation_id INTEGER NOT NULL,
  repo            TEXT NOT NULL,
  pr_number       INTEGER NOT NULL,
  branch          TEXT,                  -- D11：分片分支名（imgbot / imgbot-2…），旧行可为 NULL
  head_sha        TEXT,
  state           TEXT,                  -- open|closed|merged（merged 由 30 分钟巡检按 merged_at 回写，见 DESIGN D23）
  opened_at       TEXT,
  closed_at       TEXT,
  -- D27：该 PR 内容的源/产物字节与图片数（多片按片记账；旧行为 NULL）
  bytes_before    INTEGER,
  bytes_after     INTEGER,
  images          INTEGER,
  PRIMARY KEY (installation_id, repo, pr_number)
);
-- D11 既有库升级：
--   ALTER TABLE pulls ADD COLUMN branch TEXT;
-- D27 既有库升级：
--   ALTER TABLE pulls ADD COLUMN bytes_before INTEGER;
--   ALTER TABLE pulls ADD COLUMN bytes_after INTEGER;
--   ALTER TABLE pulls ADD COLUMN images INTEGER;


CREATE TABLE settings (
  installation_id INTEGER NOT NULL,
  repo            TEXT NOT NULL,
  key             TEXT NOT NULL,
  value           TEXT,
  PRIMARY KEY (installation_id, repo, key)
);

-- P3 仪表盘：用户会话（cookie 只带 session_id，token 仅存服务端）
-- `expires_at` = 会话寿命（7 天）；`token_expires_at` = GitHub access token
-- 寿命（8 小时），到期前 5 分钟用 `refresh_token` 换新。两个 token 在配置
-- SESSION_ENCRYPTION_KEY 后以 AES-GCM 密文（v1:<iv>:<ct>）落库。
-- 已有库升级（CREATE TABLE 不会改既有表）：
--   ALTER TABLE sessions ADD COLUMN refresh_token TEXT;
--   ALTER TABLE sessions ADD COLUMN token_expires_at TEXT;
CREATE TABLE sessions (
  session_id      TEXT PRIMARY KEY,
  user_login      TEXT NOT NULL,
  user_id         INTEGER,
  user_token      TEXT NOT NULL,
  refresh_token   TEXT,
  token_expires_at TEXT,
  created_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL
);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

-- DLQ 捕获：进入 router-dlq 的消息落库（默认不重试，只留证据供排查）
CREATE TABLE IF NOT EXISTS dead_letters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  queue TEXT,
  attempts INTEGER,
  body TEXT,
  error TEXT,
  received_at TEXT NOT NULL
);

-- §15.3：可观测性事件（"为什么"，不是日志副本）
-- DESIGN §7.1 原文无 IF NOT EXISTS；本文件要求可重复执行，故补上（列定义逐字一致）。
CREATE TABLE IF NOT EXISTS run_events (
  id          TEXT PRIMARY KEY,          -- crypto.randomUUID()（并发写不依赖计数器）
  run_id      TEXT NOT NULL,             -- = runs.run_id（Workflow instance id）
  ts          TEXT NOT NULL,             -- toISOString()，字典序 = 时间序
  phase       TEXT NOT NULL,             -- ingress|queue|lock|config|scan|optimize|commit|pr|report|finish
  event       TEXT NOT NULL,             -- <phase>.start|<phase>.end|<phase>.error|decision|health.*
  level       TEXT NOT NULL DEFAULT 'info',  -- info|warn|error（decision 恒为 info）
  reason      TEXT,                      -- decision 的 reason code（§15.2）
  image_path  TEXT,                      -- 仅图级 decision
  duration_ms INTEGER,
  payload     TEXT                       -- 附加 JSON，写入前截断到 2KB
);
CREATE INDEX IF NOT EXISTS idx_run_events_run ON run_events(run_id, ts);
CREATE INDEX IF NOT EXISTS idx_run_events_event ON run_events(event, ts DESC);
