// Self-check for src/db.js against the real Neon database. Reads existing rows; writes only throwaway
// sentinel rows (zz-test-*) and deletes them. Run: node src/test-db.js
import assert from "node:assert/strict";
import { supabase as db } from "./clients.js";

const ok = async (q) => { const r = await q; assert.equal(r.error, null, r.error?.message); return r.data; };
const SENT = "zz-test-sentinel";

// types: ids and numerics are numbers, timestamps are ISO strings
const s = await ok(db.from("startups").select("id,amount_usd,created_at,founders").order("id").limit(1).single());
assert.equal(typeof s.id, "number");
assert.ok(s.amount_usd === null || typeof s.amount_usd === "number");
assert.match(s.created_at, /^\d{4}-\d\d-\d\dT.*Z$/);

// embeds: startups -> outreach (object or null), outreach -> startups (object)
const d = await ok(db.from("startups").select("id,name,outreach(id,status)").eq("status", "drafted").limit(1).single());
assert.equal(typeof d.outreach.id, "number");
const o = await ok(db.from("outreach").select("id,startups(name)").limit(1).single());
assert.equal(typeof o.startups.name, "string");
const all = await ok(db.from("startups").select("*, outreach(id)").limit(50));
assert.ok(all.every((r) => r.outreach === null || typeof r.outreach.id === "number"));

// or / in / is / not / order
const k = await ok(db.from("startups").select("id,name_key,domain").not("domain", "is", null).limit(1).single());
const hit = await ok(db.from("startups").select("id").or(`name_key.eq.${k.name_key},domain.eq.${k.domain}`).limit(1).single());
assert.equal(hit.id, k.id);
const seen = await ok(db.from("seen_articles").select("url").limit(1).single());
assert.equal((await ok(db.from("seen_articles").select("url").in("url", [seen.url, "nope://x"]))).length, 1);
await ok(db.from("startups").select("id").is("industry", null).limit(1));
const ranked = await ok(db.from("startups").select("fit_score").order("fit_score", { ascending: false, nullsFirst: false }).limit(5));
assert.ok(ranked.every((r) => r.fit_score !== null) && ranked.every((r, i) => i === 0 || r.fit_score <= ranked[i - 1].fit_score));

// single / maybeSingle
assert.equal((await db.from("startups").select("id").eq("status", "nonexistent").single()).error.code, "PGRST116");
assert.equal(await ok(db.from("startups").select("id").eq("status", "nonexistent").maybeSingle()), null);

// guards and constraints
assert.match((await db.from("startups").update({ status: "error" })).error.message, /needs a filter/);
assert.match((await db.from("startups").delete()).error.message, /needs a filter/);
assert.match((await db.from("startups").select("id;drop table x").limit(1)).error.message, /bad identifier/);

try {
  // jsonb array round-trip + unique violation
  await db.from("startups").delete().eq("name_key", SENT);
  const ins = await ok(db.from("startups").insert({ name: SENT, name_key: SENT, founders: [{ name: "A", role: "CEO" }] }).select("id").single());
  const back = await ok(db.from("startups").select("founders").eq("id", ins.id).single());
  assert.deepEqual(back.founders, [{ name: "A", role: "CEO" }]);
  assert.equal((await db.from("startups").insert({ name: SENT, name_key: SENT })).error.code, "23505");
  assert.equal((await ok(db.from("startups").update({ fit_score: 7 }).eq("id", ins.id).select("id"))).length, 1);

  // upsert is idempotent
  const url = "zz-test://upsert";
  await ok(db.from("seen_articles").upsert({ url }));
  await ok(db.from("seen_articles").upsert({ url }));
  assert.equal((await ok(db.from("seen_articles").select("url").eq("url", url))).length, 1);
  const src = [{ url: "zz-test://src", name: "t", kind: "rss", checks: 1 }];
  await ok(db.from("sources").upsert(src));
  await ok(db.from("sources").upsert([{ ...src[0], checks: 2 }]));
  assert.equal((await ok(db.from("sources").select("checks").eq("url", "zz-test://src").single())).checks, 2);
} finally {
  await db.from("startups").delete().eq("name_key", SENT);
  await db.from("seen_articles").delete().eq("url", "zz-test://upsert");
  await db.from("sources").delete().eq("url", "zz-test://src");
}
console.log("db shim: all checks passed");
process.exit(0);
