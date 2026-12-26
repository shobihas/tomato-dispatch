import { hashPassword } from './auth.ts';
import type { Ctx } from './context.ts';

/** The admin account is defined by the environment; changing the password there changes it here. */
export async function seedAdmin(ctx: Ctx) {
  const { adminEmail, adminPassword } = ctx.cfg;
  if (!adminEmail || !adminPassword) return;
  await ctx.db.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO UPDATE SET password_hash = excluded.password_hash WHERE users.role = 'admin'`,
    [adminEmail.toLowerCase(), await hashPassword(adminPassword)]);
}
