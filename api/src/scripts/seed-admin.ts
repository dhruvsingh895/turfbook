import { createPool } from '../db/pool';
import { hashPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../services/password';

const emailPattern = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Creates (or resets) the initial admin account from ADMIN_EMAIL,
 * ADMIN_PASSWORD and ADMIN_FULL_NAME. There is no public admin signup.
 * Never prints the password.
 */
async function main(): Promise<void> {
  const email = (process.env.ADMIN_EMAIL ?? '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD ?? '';
  const fullName = (process.env.ADMIN_FULL_NAME ?? 'TurfBook Admin').trim();

  if (!emailPattern.test(email) || email.length > 254) {
    throw new Error('ADMIN_EMAIL must be set to a valid email address.');
  }
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
    throw new Error(`ADMIN_PASSWORD must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`);
  }
  if (fullName.length < 2 || fullName.length > 100) {
    throw new Error('ADMIN_FULL_NAME must be 2 to 100 characters.');
  }

  const pool = createPool();
  try {
    const existing = await pool.query<{ id: string; role: string }>('SELECT id, role FROM users WHERE email = $1', [
      email,
    ]);
    const row = existing.rows[0];
    const passwordHash = await hashPassword(password);

    if (row) {
      if (row.role !== 'ADMIN') {
        throw new Error(`The account ${email} exists with role ${row.role}; refusing to promote it via the seed script.`);
      }
      await pool.query('UPDATE users SET password_hash = $2, full_name = $3, is_active = true WHERE id = $1', [
        row.id,
        passwordHash,
        fullName,
      ]);
      process.stdout.write(`Updated existing admin account ${email}.\n`);
    } else {
      await pool.query(
        `INSERT INTO users (email, password_hash, full_name, role) VALUES ($1, $2, $3, 'ADMIN')`,
        [email, passwordHash, fullName],
      );
      process.stdout.write(`Created admin account ${email}.\n`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
