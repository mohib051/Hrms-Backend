WITH defaults (code, name, aliases) AS (
  VALUES ('EARNED_LEAVE', 'Earned leave', ARRAY['EARNED_LEAVE', 'EARNED', 'EL']),
         ('SICK_LEAVE', 'Sick leave', ARRAY['SICK_LEAVE', 'SICK', 'SL'])
)
INSERT INTO "hrms"."LeaveType" ("id", "code", "name", "balanceRequired")
SELECT gen_random_uuid(), defaults.code, defaults.name, true
FROM defaults
WHERE NOT EXISTS (
  SELECT 1 FROM "hrms"."LeaveType" AS t
  WHERE t."code" = ANY(defaults.aliases) OR lower(trim(t."name")) = lower(defaults.name)
)
ON CONFLICT ("code") DO NOTHING;

WITH defaults (code, name, aliases, units) AS (
  VALUES ('EARNED_LEAVE', 'Earned leave', ARRAY['EARNED_LEAVE', 'EARNED', 'EL'], 24),
         ('SICK_LEAVE', 'Sick leave', ARRAY['SICK_LEAVE', 'SICK', 'SL'], 10)
), matched AS (
  SELECT existing."id", defaults.units
  FROM defaults
  CROSS JOIN LATERAL (
    SELECT t."id"
    FROM "hrms"."LeaveType" AS t
    WHERE t."code" = ANY(defaults.aliases) OR lower(trim(t."name")) = lower(defaults.name)
    ORDER BY (t."code" = defaults.code) DESC, t."code"
    LIMIT 1
  ) AS existing
), metered AS (
  UPDATE "hrms"."LeaveType" AS t
  SET "balanceRequired" = true
  FROM matched
  WHERE t."id" = matched."id"
  RETURNING t."id", matched.units
)
INSERT INTO "hrms"."LeavePolicy" ("id", "leaveTypeId", "startsOn", "annualUnits", "carryCapUnits", "accrual")
SELECT gen_random_uuid(), "id", DATE '2026-01-01', units, 0, 'ANNUAL'
FROM metered
ON CONFLICT ("leaveTypeId", "startsOn") DO NOTHING;
