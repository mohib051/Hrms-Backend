import { yearOf } from "./shared.js";

export async function creditAnnualLeave(tx, employeeId, policy, year) {
  if (policy.accrual !== "ANNUAL" || !policy.leaveType.balanceRequired || !policy.annualUnits) return;
  const key = `accrual:${employeeId}:${policy.leaveTypeId}:${year}`;
  await tx.leaveLedger.createMany({
    data: { key, employeeId, leaveTypeId: policy.leaveTypeId, year, units: policy.annualUnits, reason: "Annual policy credit" },
    skipDuplicates: true,
  });
}

export async function ensureAnnualLeave(tx, employee, year, today) {
  const start = new Date(Date.UTC(year, 0, 1));
  const end = new Date(Date.UTC(year, 11, 31));
  const employmentCutoff = employee.endDate && employee.endDate < end ? employee.endDate : end;
  const cutoff = year < yearOf(today) ? employmentCutoff
    : year === yearOf(today) ? new Date(Math.min(today, employmentCutoff)) : start;
  const policies = await tx.leavePolicy.findMany({
    where: { startsOn: { lte: cutoff } },
    orderBy: [{ startsOn: "desc" }, { id: "asc" }],
    distinct: ["leaveTypeId"],
    include: { leaveType: { select: { balanceRequired: true } } },
  });
  const account = await tx.appUser.findUnique({ where: { id: employee.userId }, select: { active: true } });
  if (account?.active && employee.startDate <= (year === yearOf(today) ? today : end)
    && (!employee.endDate || employee.endDate >= start)) {
    for (const policy of policies) await creditAnnualLeave(tx, employee.id, policy, year);
  }
  return policies;
}
