-- PTO Available as the year's total less what has been used (12/02).
--
-- Every PTO policy that posts every two weeks already forecasts to the end of
-- the year; this turns on its "Count forecast hours as available" setting, so
-- the accruals page, the dashboard and My Leave show 120.12 hours on 1/1 for
-- 26 postings of 4.62, not only what has posted so far. HR can turn it off
-- per policy. Display only: what a request may take is unchanged (the balance
-- and the policy's borrow limit), and so are the balance and its ledger.
--
-- Undo:
--   UPDATE "pto_policies" SET "forecastApplyToAvailable" = false
--   WHERE "posting1Freq" = 'BI_WEEKLY' AND "forecastEnabled" AND "forecastMode" = 'END_OF_YEAR';

UPDATE "pto_policies"
SET "forecastApplyToAvailable" = true
WHERE "posting1Freq" = 'BI_WEEKLY'
  AND "forecastEnabled" = true
  AND "forecastMode" = 'END_OF_YEAR'
  AND "forecastApplyToAvailable" = false;
