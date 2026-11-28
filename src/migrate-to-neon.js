// One-off: copy the Supabase database into Neon. Safe to re-run (it wipes Neon's copy first).
//   node src/migrate-to-neon.js          load schema, copy every table, compare row counts
// Needs SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and NEON_DATABASE_URL in .env. Never writes to Supabase.
import "dotenv/config";
import fs from "node:fs";
import pg from "pg";

const need = (n) => process.env[n] || (console.error(`Missing ${n}`), process.exit(1));
const SB = new URL(need("SUPABASE_URL")).origin;
const KEY = need("SUPABASE_SERVICE_ROLE_KEY");
const db = new pg.Client({ connectionString: need("NEON_DATABASE_URL") });

// FK order. Second value is the sort key used to page through Supabase.
const TABLES = [["thesis", "id"], ["startups", "id"], ["outreach", "id"], ["seen_articles", "url"], ["runs", "id"], ["sources", "url"]];

async function fetchAll(table, key) {
  const rows = [];
  for (let off = 0; ; off += 1000) {
    const r = await fetch(`${SB}/rest/v1/${table}?select=*&order=${key}.asc&limit=1000&offset=${off}`, { headers: { apikey: KEY } });
    if (!r.ok) throw new Error(`Supabase ${table}: ${r.status} ${(await r.text()).slice(0, 200)}`);
    const page = await r.json();
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

await db.connect();
try {
  // Supabase-only row-level-security lines are meaningless here; everything else is plain Postgres.
  const schema = fs.readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8")
    .split("\n").filter((l) => !/enable row level security/i.test(l)).join("\n");
  await db.query(schema);
  await db.query(`truncate ${TABLES.map(([t]) => t).join(", ")} restart identity cascade`);

  const types = Object.fromEntries((await db.query(
    "select table_name t, column_name c, data_type d from information_schema.columns where table_schema='public'")).rows.map((r) => [`${r.t}.${r.c}`, r.d]));

  const report = [];
  for (const [table, key] of TABLES) {
    const rows = await fetchAll(table, key);
    if (rows.length) {
      const cols = Object.keys(rows[0]); // PostgREST returns every column on every row
      const unknown = cols.filter((c) => !types[`${table}.${c}`]);
      if (unknown.length) throw new Error(`${table} has columns missing from schema.sql: ${unknown.join(", ")}`);
      const step = Math.min(500, Math.floor(60000 / cols.length)); // stay under Postgres' 65535-parameter limit
      for (let i = 0; i < rows.length; i += step) {
        const chunk = rows.slice(i, i + step);
        // jsonb arrays would otherwise be sent as Postgres arrays
        const vals = chunk.flatMap((row) => cols.map((c) => (types[`${table}.${c}`] === "jsonb" && row[c] !== null ? JSON.stringify(row[c]) : row[c])));
        const tuples = chunk.map((_, r) => `(${cols.map((_, c) => `$${r * cols.length + c + 1}`).join(",")})`).join(",");
        await db.query(`insert into ${table} (${cols.join(",")}) overriding system value values ${tuples}`, vals);
      }
    }
    if (key === "id") await db.query(`select setval(pg_get_serial_sequence('${table}','id'), coalesce(max(id),0)+1, false) from ${table}`);
    const n = (await db.query(`select count(*)::int n from ${table}`)).rows[0].n;
    report.push({ table, supabase: rows.length, neon: n, match: rows.length === n });
  }
  console.table(report);
  if (report.some((r) => !r.match)) process.exitCode = 1;
} finally {
  await db.end();
}
