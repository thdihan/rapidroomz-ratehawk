import fs from 'node:fs';
import knexFactory from 'knex';

export function createDb(dbCfg) {
  return knexFactory({
    client: 'mysql2',
    connection: {
      host: dbCfg.host,
      port: dbCfg.port,
      user: dbCfg.user,
      password: dbCfg.password,
      database: dbCfg.database,
      timezone: 'Z',
      supportBigNumbers: true,
      bigNumberStrings: true,
      charset: 'utf8mb4',
      ...(dbCfg.socketPath ? { socketPath: dbCfg.socketPath } : {}),
      ...(dbCfg.allowPublicKeyRetrieval ? { allowPublicKeyRetrieval: true } : {}),
      ...(dbCfg.ssl ? { ssl: { rejectUnauthorized: true, ...(dbCfg.sslCa ? { ca: fs.readFileSync(dbCfg.sslCa) } : {}) } } : {}),
    },
    pool: {
      min: dbCfg.poolMin ?? 0,
      max: dbCfg.poolMax ?? 10,
      afterCreate(conn, done) {
        conn.query("SET time_zone = '+00:00'", (err) => done(err, conn));
      },
    },
  });
}

export async function migrate(db) {
  const { fileURLToPath } = await import('node:url');
  const path = await import('node:path');
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
  return db.migrate.latest({ directory: dir, loadExtensions: ['.js'] });
}

/** JSON columns: mysql2 returns parsed objects for JSON type; tolerate strings too. */
export function json(v) {
  if (v === null || v === undefined) return null;
  return typeof v === 'string' ? JSON.parse(v) : v;
}

export const nowDate = (ms = Date.now()) => new Date(ms);
