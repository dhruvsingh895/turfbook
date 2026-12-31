import { argon2id, hash, verify, type HashOptions } from 'argon2';

/** OWASP's minimum Argon2id configuration: 19 MiB memory, 2 iterations, 1 lane. */
const ARGON2_OPTIONS = {
  type: argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const satisfies HashOptions;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(digest: string, password: string): Promise<boolean> {
  try {
    return await verify(digest, password);
  } catch {
    return false;
  }
}

let dummyHashPromise: Promise<string> | undefined;

/**
 * A valid hash with the same cost parameters, verified when the email is
 * unknown so a failed login takes similar time whether or not the account exists.
 */
export function getDummyHash(): Promise<string> {
  if (dummyHashPromise === undefined) {
    dummyHashPromise = hashPassword('dummy password used only to equalise timing');
  }
  return dummyHashPromise;
}
