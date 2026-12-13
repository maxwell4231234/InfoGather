-- InfoGather MariaDB schema（V3.0）
-- 全部语句幂等：CREATE TABLE IF NOT EXISTS，可重复执行。
-- 时间列统一 VARCHAR(32) 存 UTC ISO 字符串（如 2026-12-12T01:09:29.462Z）：
-- 字典序即时间序，跨时区迁移不丢精度，前端无需二次转换。
-- 字符集 utf8mb4 + utf8mb4_unicode_ci，引擎 InnoDB。

CREATE TABLE IF NOT EXISTS users (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT,
  username      VARCHAR(64)  NOT NULL,
  name          VARCHAR(64)  NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role          VARCHAR(16)  NOT NULL,
  status        VARCHAR(16)  NOT NULL DEFAULT 'active',
  created_at    VARCHAR(32)  NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY ux_users_username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
  token      CHAR(64)     NOT NULL,
  user_id    INT UNSIGNED NOT NULL,
  created_at VARCHAR(32)  NOT NULL,
  expires_at VARCHAR(32)  NOT NULL,
  PRIMARY KEY (token),
  KEY ix_sessions_user (user_id),
  KEY ix_sessions_exp (expires_at),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS projects (
  id             INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name           VARCHAR(120) NOT NULL,
  description    VARCHAR(1000) NULL,
  status         VARCHAR(16)  NOT NULL DEFAULT 'active',
  schema_version INT UNSIGNED NOT NULL DEFAULT 1,
  config         TEXT         NULL,
  created_by     INT UNSIGNED NULL,
  created_at     VARCHAR(32)  NOT NULL,
  updated_at     VARCHAR(32)  NOT NULL,
  deleted_at     VARCHAR(32)  NULL,
  PRIMARY KEY (id),
  KEY ix_projects_deleted (deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS fields (
  id         INT UNSIGNED NOT NULL AUTO_INCREMENT,
  project_id INT UNSIGNED NOT NULL,
  name       VARCHAR(120) NOT NULL,
  type       VARCHAR(16)  NOT NULL,
  multi      TINYINT(1)   NOT NULL DEFAULT 0,
  required   TINYINT(1)   NOT NULL DEFAULT 0,
  sort       INT          NOT NULL DEFAULT 0,
  config     TEXT         NULL,
  PRIMARY KEY (id),
  KEY ix_fields_project (project_id, sort),
  CONSTRAINT fk_fields_project FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS project_permissions (
  id         INT UNSIGNED NOT NULL AUTO_INCREMENT,
  project_id INT UNSIGNED NOT NULL,
  user_id    INT UNSIGNED NOT NULL,
  perm       VARCHAR(16)  NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY ux_perm (project_id, user_id, perm),
  KEY ix_perm_user (user_id),
  CONSTRAINT fk_perm_project FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE,
  CONSTRAINT fk_perm_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS project_seq (
  project_id INT UNSIGNED NOT NULL,
  last_no    INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id),
  CONSTRAINT fk_seq_project FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS submissions (
  id             INT UNSIGNED NOT NULL AUTO_INCREMENT,
  project_id     INT UNSIGNED NOT NULL,
  executor_id    INT UNSIGNED NOT NULL,
  executor_name  VARCHAR(64)  NOT NULL,
  seq_no         INT UNSIGNED NOT NULL,
  status         VARCHAR(16)  NOT NULL DEFAULT 'uploaded',
  schema_version INT UNSIGNED NOT NULL,
  client_uuid    VARCHAR(64)  NULL,
  ip             VARCHAR(64)  NULL,
  uploaded_at    VARCHAR(32)  NOT NULL,
  deleted_at     VARCHAR(32)  NULL,
  deleted_by     INT UNSIGNED NULL,
  PRIMARY KEY (id),
  UNIQUE KEY ux_sub_seq (project_id, seq_no),
  -- 唯一索引允许多个 NULL，等价于"仅约束非空 client_uuid"
  UNIQUE KEY ux_sub_client (project_id, client_uuid),
  KEY ix_sub_executor (executor_id),
  KEY ix_sub_uploaded (uploaded_at),
  KEY ix_sub_status (project_id, status),
  CONSTRAINT fk_sub_project FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS submission_values (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  submission_id INT UNSIGNED NOT NULL,
  field_id      INT UNSIGNED NOT NULL,
  `value`       MEDIUMTEXT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY ux_val (submission_id, field_id),
  KEY ix_val_sub (submission_id),
  KEY ix_val_field (field_id),
  CONSTRAINT fk_val_sub FOREIGN KEY (submission_id) REFERENCES submissions (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS image_assets (
  id            VARCHAR(36)  NOT NULL,
  owner_id      INT UNSIGNED NOT NULL,
  submission_id INT UNSIGNED NULL,
  field_id      INT UNSIGNED NOT NULL,
  file_path     VARCHAR(255) NOT NULL,
  mime          VARCHAR(64)  NOT NULL,
  size          INT UNSIGNED NOT NULL,
  watermark     VARCHAR(1000) NULL,
  created_at    VARCHAR(32)  NOT NULL,
  PRIMARY KEY (id),
  KEY ix_img_sub (submission_id, field_id),
  KEY ix_img_owner (owner_id),
  CONSTRAINT fk_img_sub FOREIGN KEY (submission_id) REFERENCES submissions (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS audit_logs (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id     INT UNSIGNED NULL,
  username    VARCHAR(64)  NULL,
  action      VARCHAR(64)  NOT NULL,
  target_type VARCHAR(32)  NULL,
  target_id   VARCHAR(255) NULL,
  detail      TEXT         NULL,
  ip          VARCHAR(64)  NULL,
  result      VARCHAR(16)  NOT NULL DEFAULT 'ok',
  created_at  VARCHAR(32)  NOT NULL,
  PRIMARY KEY (id),
  KEY ix_audit_time (created_at),
  KEY ix_audit_action (action),
  KEY ix_audit_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS system_config (
  cfg_key   VARCHAR(64) NOT NULL,
  cfg_value TEXT        NOT NULL,
  PRIMARY KEY (cfg_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS export_tasks (
  id           VARCHAR(36)  NOT NULL,
  project_id   INT UNSIGNED NOT NULL,
  user_id      INT UNSIGNED NOT NULL,
  username     VARCHAR(64)  NULL,
  status       VARCHAR(16)  NOT NULL DEFAULT 'pending',
  filters      TEXT         NULL,
  file_path    VARCHAR(255) NULL,
  file_name    VARCHAR(255) NULL,
  record_count INT UNSIGNED NOT NULL DEFAULT 0,
  image_count  INT UNSIGNED NOT NULL DEFAULT 0,
  error        VARCHAR(1000) NULL,
  created_at   VARCHAR(32)  NOT NULL,
  finished_at  VARCHAR(32)  NULL,
  expires_at   VARCHAR(32)  NULL,
  PRIMARY KEY (id),
  KEY ix_export_user (user_id, created_at),
  KEY ix_export_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
