-- Each monthly acknowledgment email carries a personal link that opens the
-- Billing Portal for that gift's customer from any browser. Like the browser
-- capability (0044), only a hash of the link's random token is stored: the raw
-- value exists only in the email that was sent.
CREATE TABLE stripe_portal_email_links (
  id TEXT PRIMARY KEY,
  checkout_id TEXT NOT NULL REFERENCES stripe_checkout_sessions(id),
  token_hash TEXT NOT NULL UNIQUE
    CHECK (
      length(token_hash) = 64
      AND token_hash = lower(token_hash)
      AND token_hash NOT GLOB '*[^0-9a-f]*'
    ),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_stripe_portal_email_links_expires
  ON stripe_portal_email_links(expires_at);
