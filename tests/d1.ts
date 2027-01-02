import { Database } from "bun:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { D1Database } from "../workers/bookmarks/src/types.ts"

const migrations = join(import.meta.dir, "../workers/bookmarks/migrations")

/** Enough of D1 for the Worker's own code. Like D1, a batch is one transaction. */
export function createD1(upTo = Infinity) {
  const sqlite = new Database(":memory:")
  const files = readdirSync(migrations).sort()
  const migrate = (from: number, to: number) => { for (const file of files.slice(from, to)) sqlite.exec(readFileSync(join(migrations, file), "utf8")) }
  migrate(0, upTo)
  const run = (sql: string, bound: any[]) => {
    const statement = sqlite.prepare(sql)
    const before = sqlite.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n
    const results = statement.all(...bound)
    const changes = sqlite.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n - before
    return { results, success: true, meta: { changes } }
  }
  const prepare = (sql: string, bound: any[] = []): any => ({
    sql, bound,
    bind: (...values: any[]) => prepare(sql, values),
    all: async () => run(sql, bound),
    run: async () => run(sql, bound),
    first: async () => run(sql, bound).results[0] ?? null,
  })
  const db: D1Database = {
    prepare: (sql: string) => prepare(sql),
    batch: async (statements: any[]) => sqlite.transaction(() => statements.map(({ sql, bound }) => run(sql, bound) as any))(),
    exec: async (sql: string) => { sqlite.exec(sql); return { count: 1, duration: 0 } },
  }
  return {
    sqlite, db,
    migrate: () => migrate(upTo, files.length),
    close: () => sqlite.close(),
  }
}
