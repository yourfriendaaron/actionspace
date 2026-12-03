-- investors: the sender's address is stored as `KEY_KINDS.email` normalises
-- it (0003), so `list_enquiries`'s filter value and the indexed column are
-- the same key. The same constraint shape as `people_email_normalised` (0002)
-- keeps an address in any other form out of the table.
ALTER TABLE investors.enquiries ADD CONSTRAINT enquiries_sender_email_normalised
  CHECK (sender_email = lower(sender_email) AND sender_email ~ '^[^[:space:]@]+@[^[:space:]@]+$' AND sender_email !~ '\.$');
