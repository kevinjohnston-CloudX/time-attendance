-- The day someone's leave took effect (Employee.onLeaveSince), for leave
-- accruals: nothing posts to a person on leave (accrual-engine, 12/02).
--
-- Additive and empty: the people already on leave keep no date, and are on
-- leave as of every posting; HR cleans up what posted to them before.
--
-- Undo:
--   ALTER TABLE "employees" DROP COLUMN IF EXISTS "onLeaveSince";

ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "onLeaveSince" TIMESTAMP(3);
