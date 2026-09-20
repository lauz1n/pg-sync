import { Client } from 'pg'
import { DATABASE_URL } from '../src/config.js'

const client = new Client(DATABASE_URL)
await client.connect()
const { rows } = await client.query(
  `select current_setting('server_version') as version,
          current_setting('server_version_num')::int as version_num,
          current_database() as database,
          current_user as "user"`
)
const info = rows[0]

// Host and port are the half that says WHICH server answered. A local install
// and a container answer the same way otherwise, and pointing the tests at the
// wrong one is a silent failure, not a loud one.
const { hostname, port } = new URL(DATABASE_URL)
console.log(`postgres ${info.version} — ${info.user}@${hostname}:${port}/${info.database}`)
if (info.version_num < 130000) {
  console.error('needs postgres 13+: pg_current_xact_id()/pg_snapshot_xmin() do not exist before that')
  process.exitCode = 1
}
await client.end()
