-- Reports for the Manager role (Juan, 12/01): open the Reports page, and
-- create and edit reports. Scheduling and emailing reports stay off.
--
-- A Manager's reports show only their team: the people who report to them
-- and the sites and departments on their record, as their Timecards do, and
-- no pay rates or pay without "See pay rates" (src/lib/reports/reach.ts).
-- That code must be live before these rows are: on the code before it,
-- Reports reached every site for anyone with no sites on their record, which
-- is every Manager.
--
-- Additive: permission rows only. Written to run more than once.
--
-- Undo (permissions are cached for 60 seconds):
--   DELETE FROM "role_permissions" WHERE "resource" = 'report' AND "scope" = 'all' AND "action" IN ('read', 'write')
--     AND "customRoleId" IN (SELECT id FROM "custom_roles" WHERE "isSystem" AND "name" = 'Manager');

INSERT INTO "role_permissions" ("id", "customRoleId", "resource", "action", "scope")
SELECT md5('manager_reports_' || r.id || p.action), r.id, 'report', p.action, 'all'
FROM   "custom_roles" r
CROSS JOIN (VALUES ('read'), ('write')) AS p(action)
WHERE  r."isSystem" AND r."name" = 'Manager'
ON CONFLICT ("customRoleId", "resource", "action", "scope") DO NOTHING;
