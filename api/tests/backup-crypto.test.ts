import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BACKUP_MAGIC,
  decryptBackupFile,
  parseEncryptionKey,
  sha256File,
  writeEncryptedBackup,
} from '../src/backup/format';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'turfbook-backup-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

describe('encrypted backup format', () => {
  it('parses 32-byte keys from base64 or hex and rejects invalid keys', () => {
    const key = randomBytes(32);
    expect(parseEncryptionKey(key.toString('base64')).equals(key)).toBe(true);
    expect(parseEncryptionKey(key.toString('hex')).equals(key)).toBe(true);
    expect(() => parseEncryptionKey(undefined)).toThrow(/BACKUP_ENCRYPTION_KEY/);
    expect(() => parseEncryptionKey('short')).toThrow(/32 bytes/);
    expect(() => parseEncryptionKey('z'.repeat(64))).toThrow(/32 bytes/);
    expect(() => parseEncryptionKey(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
  });

  it('round-trips a custom-format dump through AES-256-GCM and authenticates the header', async () => {
    const dir = await tempDir();
    const key = randomBytes(32);
    const plaintext = Buffer.concat([
      Buffer.from('PGDMP', 'utf8'),
      randomBytes(70_000),
      Buffer.from('trailer', 'utf8'),
    ]);
    const encryptedPath = path.join(dir, 'backup.dump.enc');
    const decryptedPath = path.join(dir, 'restored.dump');

    const result = await writeEncryptedBackup(Readable.from([plaintext]), encryptedPath, key);
    const encryptedBytes = await fsp.readFile(encryptedPath);
    expect(result.bytes).toBe(encryptedBytes.length);
    expect(result.sha256).toBe(await sha256File(encryptedPath));
    expect(encryptedBytes.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)).toBe(true);
    expect(encryptedBytes.includes(Buffer.from('PGDMP'))).toBe(false);

    await decryptBackupFile(encryptedPath, decryptedPath, key);
    expect((await fsp.readFile(decryptedPath)).equals(plaintext)).toBe(true);

    const wrongKey = randomBytes(32);
    await expect(decryptBackupFile(encryptedPath, path.join(dir, 'wrong.dump'), wrongKey)).rejects.toThrow();
    await expect(fsp.readFile(path.join(dir, 'wrong.dump'))).rejects.toThrow();
    await expect(fsp.readFile(path.join(dir, 'out1.dump'))).rejects.toThrow();
    await expect(fsp.readFile(path.join(dir, 'out2.dump'))).rejects.toThrow();
    await expect(fsp.readFile(path.join(dir, 'out3.dump'))).rejects.toThrow();
  });

  it('rejects tampered ciphertext, tags, and bad magic headers', async () => {
    const dir = await tempDir();
    const key = randomBytes(32);
    const encryptedPath = path.join(dir, 'backup.dump.enc');
    await writeEncryptedBackup(Readable.from([randomBytes(512)]), encryptedPath, key);
    const original = await fsp.readFile(encryptedPath);

    const tamperedCiphertext = Buffer.from(original);
    tamperedCiphertext[30] = (tamperedCiphertext[30] ?? 0) ^ 0x01;
    const tamperedPath = path.join(dir, 'tampered.dump.enc');
    await fsp.writeFile(tamperedPath, tamperedCiphertext);
    await expect(decryptBackupFile(tamperedPath, path.join(dir, 'out1.dump'), key)).rejects.toThrow();

    const tamperedTag = Buffer.from(original);
    tamperedTag[tamperedTag.length - 1] = (tamperedTag[tamperedTag.length - 1] ?? 0) ^ 0x01;
    const tagPath = path.join(dir, 'tag.dump.enc');
    await fsp.writeFile(tagPath, tamperedTag);
    await expect(decryptBackupFile(tagPath, path.join(dir, 'out2.dump'), key)).rejects.toThrow();

    const badMagic = Buffer.from(original);
    badMagic[0] = 0x58;
    const magicPath = path.join(dir, 'magic.dump.enc');
    await fsp.writeFile(magicPath, badMagic);
    await expect(decryptBackupFile(magicPath, path.join(dir, 'out3.dump'), key)).rejects.toThrow(
      /bad magic header/,
    );
  });
});
