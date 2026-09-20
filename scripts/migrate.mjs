import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { DATABASE_URL } from '../src/config.js'

const schema = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8')

const client = new Client(DATABASE_URL)
await client.connect()

const { rows } = await client.query(`select current_setting('server_version_num')::int as version_num`)
if (rows[0].version_num < 130000) {
  await client.end()
  throw new Error('needs postgres 13+: pg_current_xact_id() and pg_snapshot_xmin() do not exist before that')
}

await client.query(schema)
await client.end()
console.log('schema applied')
