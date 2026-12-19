// Knex configuration (migrations only touch the supplier gateway schema — never Core's DB).
import 'dotenv/config';

const connection = {
  host: process.env.DB_HOST ?? '127.0.0.1',
  port: Number(process.env.DB_PORT ?? 3306),
  user: process.env.DB_USER ?? 'rr_supplier',
  password: process.env.DB_PASSWORD ?? '',
  database: process.env.DB_DATABASE ?? 'rapidroomz_supplier_local',
  timezone: 'Z',
  supportBigNumbers: true,
  bigNumberStrings: true,
  dateStrings: false,
  charset: 'utf8mb4',
  ...(process.env.DB_SOCKET_PATH ? { socketPath: process.env.DB_SOCKET_PATH } : {}),
  ...(process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true' ? { allowPublicKeyRetrieval: true } : {}),
  ...(process.env.DB_SSL === 'true' ? { ssl: { rejectUnauthorized: true, ...(process.env.DB_SSL_CA ? { ca: (await import('node:fs')).readFileSync(process.env.DB_SSL_CA) } : {}) } } : {}),
};

export default {
  client: 'mysql2',
  connection,
  migrations: {
    directory: './src/store/migrations',
    tableName: 'knex_migrations',
    loadExtensions: ['.js'],
  },
};
