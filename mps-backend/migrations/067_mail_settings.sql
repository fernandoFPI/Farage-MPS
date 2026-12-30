-- Mail server details entered by an admin in the app (Settings > Email Notifications).
-- A dedicated table (not system_settings): GET /api/settings is readable by every logged-in user.
--  * Single row (id = 1). password_enc holds the SMTP password encrypted with AES-256-GCM
--    (key derived from JWT_SECRET); it is never returned by any API.
--  * When no row exists, the server falls back to the SMTP_* / MAIL_FROM / APP_URL environment variables.
CREATE TABLE IF NOT EXISTS mail_settings (
  id                  SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  host                VARCHAR(255) NOT NULL,
  port                INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  security            VARCHAR(10) NOT NULL DEFAULT 'starttls' CHECK (security IN ('starttls', 'ssl', 'none')),
  username            VARCHAR(255),
  password_enc        TEXT,
  mail_from           VARCHAR(255) NOT NULL,
  app_url             VARCHAR(255),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_user_id  UUID REFERENCES users(id)
);
