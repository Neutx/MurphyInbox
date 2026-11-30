// App passwords for IMAP and SMTP clients. Shown once as four groups of four letters, like
// Google's; stored as a SHA-256 of the 16 letters, which is safe for a random secret of ~75 bits
// (a slow hash protects guessable human passwords, which these are not).
import { all, first, run } from '../db/db';
import { newId } from '../lib/ids';
import { randomBytes, sha256Hex } from '../lib/crypto';
import { badRequest, notFound } from '../lib/errors';
import { HOUR } from '../lib/time';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const MAX_PER_USER = 20;

export function newAppPassword(): string {
  // 26 doesn't divide 256: rejection sampling keeps every letter equally likely.
  const out: string[] = [];
  while (out.length < 16) {
    for (const b of randomBytes(32)) {
      if (b < 234 && out.length < 16) out.push(LETTERS[b % 26]);
    }
  }
  return out.join('');
}

export function formatAppPassword(letters: string): string {
  return letters.match(/.{4}/g)!.join(' ');
}

// Clients and people paste it with or without the spaces, sometimes in capitals.
export function normalizeAppPassword(input: string): string | null {
  const letters = input.toLowerCase().replace(/[\s-]/g, '');
  return /^[a-z]{16}$/.test(letters) ? letters : null;
}

export function hashAppPassword(letters: string): Promise<string> {
  return sha256Hex(`app-password:${letters}`);
}

export interface AppPasswordInfo {
  id: number;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export async function listAppPasswords(db: D1Database, userId: number): Promise<AppPasswordInfo[]> {
  const rows = await all<{ id: number; name: string; created_at: number; last_used_at: number | null }>(
    db,
    'SELECT id, name, created_at, last_used_at FROM app_passwords WHERE user_id = ? ORDER BY created_at DESC',
    userId,
  );
  return rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
}

export async function createAppPassword(db: D1Database, userId: number, name: string): Promise<{ id: number; name: string; password: string }> {
  const count = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM app_passwords WHERE user_id = ?', userId);
  if ((count?.n ?? 0) >= MAX_PER_USER) throw badRequest(`You have ${MAX_PER_USER} app passwords already. Revoke one you no longer use first.`);
  const letters = newAppPassword();
  const id = newId();
  await run(db, 'INSERT INTO app_passwords (id, user_id, name, hash, created_at) VALUES (?, ?, ?, ?, ?)', id, userId, name, await hashAppPassword(letters), Date.now());
  return { id, name, password: formatAppPassword(letters) };
}

export async function revokeAppPassword(db: D1Database, userId: number, id: number): Promise<void> {
  const r = await run(db, 'DELETE FROM app_passwords WHERE id = ? AND user_id = ?', id, userId);
  if (!r.meta.changes) throw notFound('App password not found.');
}

// The app password row a login matches, if any.
export async function findAppPassword(db: D1Database, password: string): Promise<{ id: number; user_id: number; last_used_at: number | null } | null> {
  const letters = normalizeAppPassword(password);
  if (!letters) return null;
  return first(db, 'SELECT id, user_id, last_used_at FROM app_passwords WHERE hash = ?', await hashAppPassword(letters));
}

// Mail apps sign in on every connection, so last_used_at is written at most once an hour to
// spare D1's daily write budget.
export async function touchAppPassword(db: D1Database, row: { id: number; last_used_at: number | null }): Promise<void> {
  const now = Date.now();
  if (row.last_used_at && now - row.last_used_at < HOUR) return;
  await run(db, 'UPDATE app_passwords SET last_used_at = ? WHERE id = ?', now, row.id);
}
