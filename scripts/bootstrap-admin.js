import "dotenv/config";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createAuthProvider } from "../src/auth/provider.js";
import { getDatabase } from "../src/database.js";

const subject = z.uuid().safeParse(process.argv[2]);
if (!subject.success) {
  console.error("Pass the first administrator's confirmed Supabase Auth user ID.");
  process.exitCode = 1;
} else {
  let db;
  try {
    const user = await createAuthProvider().getUser(subject.data);
    if (user.id !== subject.data || !user.email_confirmed_at || user.is_anonymous) {
      throw new Error("Confirm the administrator's work email in Supabase Auth first.");
    }
    const email = z.email().parse(user.email).toLowerCase();
    db = await getDatabase();
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(4310202)`;
      if (await tx.userRole.count({ where: { role: "SYSTEM_ADMIN" } })) {
        throw new Error("A system administrator already exists.");
      }
      const account = await tx.appUser.create({
        data: {
          authSubject: user.id,
          email,
          roles: { create: [{ role: "SYSTEM_ADMIN" }, { role: "HR_ADMIN" }] },
        },
      });
      await tx.auditLog.create({
        data: { actorId: account.id, action: "ADMIN_BOOTSTRAPPED", targetId: account.id, requestId: randomUUID() },
      });
    });
    console.log("Initial administrator created. MFA is required before using admin actions.");
  } catch {
    console.error("Bootstrap failed. Verify the confirmed Auth user, database settings, and whether an administrator already exists.");
    process.exitCode = 1;
  } finally {
    if (db) await db.$disconnect();
  }
}
