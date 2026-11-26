import { existsSync } from 'node:fs';
import { connect, migrate, seed } from '../server/data.mjs';
import { embeddingProvider, ingest } from '../server/policies.mjs';

const command = process.argv[2];
if (!['migrate', 'seed', 'ingest'].includes(command)) throw new Error('Choose migrate, seed, or ingest');
if (existsSync('.env')) process.loadEnvFile('.env');
const db = await connect();
try {
  await migrate(db);
  if (command === 'seed') await seed(db);
  if (command === 'ingest') console.log(await ingest(db, embeddingProvider()));
  console.log('Database command completed.');
} finally {
  await db.close();
}
