-- Agency report emails (ticket 85067): where a scheduled hours report
-- filtered to one agency alone may be emailed, so Lyneer and Leading get
-- their own people's week without HR sending it by hand. Additive: a new
-- column with an empty list for every agency, so nothing is sent anywhere
-- until someone types an address in.
--
-- Undo: ALTER TABLE "agencies" DROP COLUMN IF EXISTS "reportEmails";
ALTER TABLE "agencies" ADD COLUMN IF NOT EXISTS "reportEmails" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
