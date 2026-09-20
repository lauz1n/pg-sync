import { Client } from 'pg'
import { DATABASE_URL } from '../../src/config.js'

// Explicit connections, never a pool. Reproducing the interleaving means
// deciding which transaction runs on which connection, and a pool takes
// exactly that decision away.
export async function newConnection() {
  const client = new Client(DATABASE_URL)
  await client.connect()
  return client
}

export function resetChangelog(client) {
  return client.query('truncate sync_changelog')
}

export async function closeAll(...clients) {
  for (const client of clients) {
    await client.end().catch(() => {})
  }
}
