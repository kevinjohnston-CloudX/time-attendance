-- Leave requests from the people themselves, switched per site
-- (Site.employeeLeaveRequests, src/lib/leave-requests-open.ts).
--
-- Off everywhere except 7575 Georgia, the one building that requested leave in
-- NovaTime: the others need training first, and HR enters their leave on the
-- timecard meanwhile. HR switches a site on from its page. Written to run more
-- than once; the Georgia line only runs when the column is first added, so a
-- site HR has switched since is never switched back.
--
-- Undo:
--   ALTER TABLE "sites" DROP COLUMN IF EXISTS "employeeLeaveRequests";

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'sites' AND column_name = 'employeeLeaveRequests'
  ) THEN
    ALTER TABLE "sites" ADD COLUMN "employeeLeaveRequests" BOOLEAN NOT NULL DEFAULT false;
    UPDATE "sites" SET "employeeLeaveRequests" = true WHERE "name" = '7575 Georgia';
  END IF;
END $$;
