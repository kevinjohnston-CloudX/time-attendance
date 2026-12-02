-- Two settings on a custom role (Juan, 12/02, for the Netherlands):
--   worksAtRank: people on the role also get the built-in role of its rank
--     (Supervisor, Payroll Admin or HR Admin), so a role made in Settings no
--     longer leaves its people standing as Employee everywhere else.
--   ownSiteOnly: people on the role with no sites ticked on their record reach
--     only the site on their own record, never every site.
--
-- Additive: two columns, false for every existing role, which is exactly
-- today's behaviour. Written to run more than once.
--
-- Undo (only once no role has either switched on):
--   ALTER TABLE "custom_roles" DROP COLUMN IF EXISTS "worksAtRank", DROP COLUMN IF EXISTS "ownSiteOnly";

ALTER TABLE "custom_roles" ADD COLUMN IF NOT EXISTS "worksAtRank" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "custom_roles" ADD COLUMN IF NOT EXISTS "ownSiteOnly" BOOLEAN NOT NULL DEFAULT false;
