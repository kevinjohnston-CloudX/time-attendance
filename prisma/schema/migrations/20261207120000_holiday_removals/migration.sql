-- Remove holiday on the timecard (ticket 84982): HR and payroll can take a
-- holiday off one person's timecard, with a reason, and restore it. One row
-- per timecard and day; the holiday calculation skips those days, so the
-- 6 AM recalculation does not put the hours back.
--
-- Additive: one new table, nothing existing changes. Written to run more than
-- once, so it is a no-op where it was applied ahead of the deploy.
--
-- Undo: DROP TABLE IF EXISTS "holiday_removals";

CREATE TABLE IF NOT EXISTS "holiday_removals" (
    "id" TEXT NOT NULL,
    "timesheetId" TEXT NOT NULL,
    "holidayDate" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "removedById" TEXT NOT NULL,
    "removedByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "holiday_removals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "holiday_removals_timesheetId_holidayDate_key" ON "holiday_removals"("timesheetId", "holidayDate");

DO $$
BEGIN
  ALTER TABLE "holiday_removals" ADD CONSTRAINT "holiday_removals_timesheetId_fkey"
      FOREIGN KEY ("timesheetId") REFERENCES "timesheets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Closed to Supabase's API roles like every other table (see
-- 20260928200000_lock_public_tables). CloudTime connects as the owner, which
-- row level security does not bind.
ALTER TABLE "holiday_removals" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "holiday_removals" FROM anon, authenticated;
