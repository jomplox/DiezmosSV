-- The purpose a campaign site declared for the gift, as the label printed on the
-- donor's receipt. It is a snapshot: editing GIFT_PURPOSES later never rewrites the
-- purpose of a gift already started. NULL for ordinary diezmos and ofrendas.
ALTER TABLE donation_intents ADD COLUMN gift_purpose TEXT;
ALTER TABLE stripe_checkout_sessions ADD COLUMN gift_purpose TEXT;
