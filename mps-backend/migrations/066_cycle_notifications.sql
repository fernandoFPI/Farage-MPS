-- Email notification when a billing cycle is confirmed ("ready to issue").
--  * cycle_notification_recipients: one global list. A recipient is either a registered user
--    (their current email is used at send time) or a free-typed external email address.
--  * system_settings.cycle_confirm_email_enabled: master switch.
--  * billing_cycle_events: two new event types so the activity log shows whether the mail went out.
CREATE TABLE IF NOT EXISTS cycle_notification_recipients (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID REFERENCES users(id) ON DELETE CASCADE,
  email               VARCHAR(255),
  name                VARCHAR(255),
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by_user_id  UUID REFERENCES users(id),
  CONSTRAINT cycle_notification_recipient_target
    CHECK ((user_id IS NOT NULL AND email IS NULL) OR (user_id IS NULL AND email IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_cycle_notification_recipient_user
  ON cycle_notification_recipients (user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_cycle_notification_recipient_email
  ON cycle_notification_recipients (LOWER(email)) WHERE email IS NOT NULL;

INSERT INTO system_settings (key, value) VALUES ('cycle_confirm_email_enabled', 'true')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE billing_cycle_events DROP CONSTRAINT IF EXISTS billing_cycle_events_event_type_check;
ALTER TABLE billing_cycle_events ADD CONSTRAINT billing_cycle_events_event_type_check
  CHECK (event_type IN (
    'stock_submitted', 'stock_adjusted', 'stock_anomaly_acknowledged',
    'stock_confirmed', 'stock_confirmation_reset',
    'cycle_confirmed', 'cycle_unconfirmed',
    'ticket_passed', 'ticket_refused',
    'notification_sent', 'notification_failed'));
