import { PrismaPg } from "@prisma/adapter-pg";
import { z } from "zod";

const postgresUrl = z.url({ protocol: /^postgres(?:ql)?$/ });
let client;

export async function getDatabase() {
  if (!client) {
    const url = postgresUrl.safeParse(process.env.DATABASE_URL);
    if (!url.success) throw new Error("DATABASE_URL must be a PostgreSQL URL");

    const { PrismaClient } = await import("../generated/prisma/index.js");
    client ??= new PrismaClient({
      adapter: new PrismaPg({
        connectionString: url.data,
        max: 2,
        connectionTimeoutMillis: 3000,
      }),
    });
  }

  return client;
}

export async function checkDatabase() {
  const db = await getDatabase();
  await db.$queryRaw`SELECT 1`;
}
