import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import pg from 'pg';

const fixture = (path) => new URL('../fixtures/' + path, import.meta.url);
const json = async (path) => JSON.parse(await readFile(fixture(path), 'utf8'));
const demoAccounts = await json('accounts.json');
export const demoAccountIds = demoAccounts.map(({ id }) => id);
export const hash = (value) => createHash('sha256').update(value).digest('hex');
export const one = async (db, sql, args) => (await db.query(sql, args)).rows[0];
export const today = () => process.env.DEMO_BASE_DATE || new Date().toISOString().slice(0, 10);
export function addDays(date, days) {
  const time = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) throw new Error('Invalid demo date');
  return new Date(time + days * 86_400_000).toISOString().slice(0, 10);
}

export async function connect({ url = process.env.DATABASE_URL, directory = process.env.LOOPP_DATA_DIR || '.loopp-data' } = {}) {
  if (!url) return PGlite.create(directory, { extensions: { vector } });
  const pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  return {
    query: (...args) => pool.query(...args),
    close: () => pool.end(),
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await work({ query: client.query.bind(client), exec: client.query.bind(client) });
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

export async function migrate(db) {
  const dir = new URL('./migrations/', import.meta.url);
  await db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(914010)');
    await tx.query('CREATE TABLE IF NOT EXISTS schema_migrations (filename text PRIMARY KEY)');
    for (const file of (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort()) {
      if (await one(tx, 'SELECT filename FROM schema_migrations WHERE filename=$1', [file])) continue;
      await tx.exec(await readFile(new URL(file, dir), 'utf8'));
      await tx.query('INSERT INTO schema_migrations VALUES ($1)', [file]);
    }
  });
}

export async function seed(db, date = today(), { refresh = true } = {}) {
  const orders = await json('orders.json');
  await db.transaction(async (tx) => {
    for (const account of demoAccounts) {
      const ends = account.membershipExpiresInDays == null ? null : addDays(date, account.membershipExpiresInDays);
      await tx.query('INSERT INTO customers VALUES ($1,$2,$3,$4) ON CONFLICT (id) ' +
        (refresh ? 'DO UPDATE SET name=excluded.name,tier=excluded.tier,membership_ends=excluded.membership_ends' : 'DO NOTHING'),
      [account.id, account.name, account.tier, ends]);
    }
    for (const order of orders) {
      await tx.query('INSERT INTO order_lines VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) ' +
        (refresh ? 'DO UPDATE SET delivered_on=excluded.delivered_on' : 'DO NOTHING'),
      [order.id, order.orderId, order.ownerId, order.productType, order.productName, order.sellerType, order.sellerId,
        addDays(date, -order.deliveredDaysAgo), order.paidCents, order.currency, order.refundStatus, order.refundReference]);
    }
  });
}

