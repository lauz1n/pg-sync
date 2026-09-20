import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Resolved against the repo root, not the working directory, so the tests read
// the same file no matter where they are launched from.
const ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url))

// An explicitly exported variable outranks the file: a one-off
// `DATABASE_URL=... npm test` should not be silently overridden by a stale .env.
const exported = process.env.DATABASE_URL

if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE)

// PowerShell's `>` and Out-File write UTF-8 with a BOM, and the BOM ends up
// glued to the first key name: "﻿DATABASE_URL". Recover it rather than
// reporting a missing variable that is sitting right there in the file.
if (!process.env.DATABASE_URL && process.env['﻿DATABASE_URL']) {
  process.env.DATABASE_URL = process.env['﻿DATABASE_URL']
}

if (exported) process.env.DATABASE_URL = exported

export const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5433/postgres'
