import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { finished, pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';

/**
 * Encrypted backup file format (v1):
 *
 *   offset 0   magic "TURFBACKUP1\n" (12 bytes, also used as GCM AAD)
 *   offset 12  random 12-byte IV
 *   offset 24  AES-256-GCM ciphertext of the `pg_dump --format=custom` output
 *   end-16     16-byte GCM authentication tag
 *
 * The key is never stored in the file or manifest; it comes from
 * BACKUP_ENCRYPTION_KEY (32 bytes as base64 or 64 hex characters).
 */
export const BACKUP_MAGIC = Buffer.from('TURFBACKUP1\n', 'utf8');
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

export interface EncryptedWriteResult {
  bytes: number;
  sha256: string;
}

/** Parses BACKUP_ENCRYPTION_KEY without ever echoing its value in errors. */
export function parseEncryptionKey(raw: string | undefined): Buffer {
  const value = (raw ?? '').trim();
  if (!value) {
    throw new Error('BACKUP_ENCRYPTION_KEY is required (32 bytes as base64 or 64 hex characters).');
  }
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Buffer.from(value, 'hex');
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(value) && value.length === 44) {
    const decoded = Buffer.from(value, 'base64');
    if (decoded.length === 32) return decoded;
  }
  throw new Error('BACKUP_ENCRYPTION_KEY must decode to exactly 32 bytes (base64 or 64 hex characters).');
}

/**
 * Streams a readable dump through AES-256-GCM into `outputPath`, returning the
 * ciphertext size and SHA-256 of the complete encrypted file.
 */
export async function writeEncryptedBackup(
  source: Readable,
  outputPath: string,
  key: Buffer,
): Promise<EncryptedWriteResult> {
  if (key.length !== 32) throw new Error('Backup encryption key must be 32 bytes.');
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(BACKUP_MAGIC);
  const hash = createHash('sha256');
  const output = createWriteStream(outputPath, { mode: 0o600 });
  const write = async (chunk: Buffer): Promise<void> => {
    hash.update(chunk);
    if (!output.write(chunk)) await once(output, 'drain');
  };

  try {
    await write(BACKUP_MAGIC);
    await write(iv);
    let bytes = BACKUP_MAGIC.length + iv.length;
    for await (const chunk of source) {
      const encrypted = cipher.update(chunk as Buffer);
      if (encrypted.length > 0) {
        await write(encrypted);
        bytes += encrypted.length;
      }
    }
    const final = cipher.final();
    if (final.length > 0) {
      await write(final);
      bytes += final.length;
    }
    const tag = cipher.getAuthTag();
    await write(tag);
    bytes += tag.length;
    output.end();
    await finished(output);
    return { bytes, sha256: hash.digest('hex') };
  } catch (error) {
    output.destroy();
    throw error;
  }
}

/** Authenticates and decrypts an encrypted backup file into `outputPath`. */
export async function decryptBackupFile(inputPath: string, outputPath: string, key: Buffer): Promise<void> {
  if (key.length !== 32) throw new Error('Backup encryption key must be 32 bytes.');
  const info = await stat(inputPath);
  const minimum = BACKUP_MAGIC.length + IV_LENGTH + TAG_LENGTH + 1;
  if (info.size < minimum) {
    throw new Error('Encrypted backup file is too small or truncated.');
  }

  const handle = await open(inputPath, 'r');
  try {
    const header = Buffer.alloc(BACKUP_MAGIC.length + IV_LENGTH);
    await handle.read(header, 0, header.length, 0);
    if (!header.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
      throw new Error('File is not a TurfBook encrypted backup (bad magic header).');
    }
    const iv = header.subarray(BACKUP_MAGIC.length);
    const tag = Buffer.alloc(TAG_LENGTH);
    await handle.read(tag, 0, TAG_LENGTH, info.size - TAG_LENGTH);
    const ciphertextStart = header.length;
    const ciphertextEnd = info.size - TAG_LENGTH - 1;

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(BACKUP_MAGIC);
    decipher.setAuthTag(tag);
    try {
      await pipeline(
        createReadStream(inputPath, { start: ciphertextStart, end: ciphertextEnd }),
        decipher,
        createWriteStream(outputPath, { mode: 0o600 }),
      );
    } catch (error) {
      // GCM verifies the tag at final(); never leave unauthenticated plaintext behind.
      await rm(outputPath, { force: true }).catch(() => undefined);
      throw error;
    }
  } finally {
    await handle.close();
  }
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}
