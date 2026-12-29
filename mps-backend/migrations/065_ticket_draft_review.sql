-- Admin review of engineer ticket drafts: a draft can be refused (sent back to the engineer with a reason)
-- or passed (submitted on the engineer's behalf). Both are logged in the cycle activity log.
--  * ticket_drafts.refused_*: set when an admin refuses the draft; cleared when the engineer saves it again.
--  * billing_cycle_events: the two new event types.
ALTER TABLE ticket_drafts
  ADD COLUMN IF NOT EXISTS refused_at          TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refused_by_user_id  UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS refused_reason      TEXT;

ALTER TABLE billing_cycle_events DROP CONSTRAINT IF EXISTS billing_cycle_events_event_type_check;
ALTER TABLE billing_cycle_events ADD CONSTRAINT billing_cycle_events_event_type_check
  CHECK (event_type IN (
    'stock_submitted', 'stock_adjusted', 'stock_anomaly_acknowledged',
    'stock_confirmed', 'stock_confirmation_reset',
    'cycle_confirmed', 'cycle_unconfirmed',
    'ticket_passed', 'ticket_refused'));
