// Neon (Postgres) behind the small slice of the supabase-js query API this app uses, so no call site changes:
// from().select/insert/update/upsert/delete + eq/is/in/not/or/order/limit/single/maybeSingle, and
// one-level embeds like "id,outreach(id,status)". Returns { data, error } and never throws, like supabase-js.
// shortcut: only the operators listed above and the two embeds in REL; add to them when a new query needs more.
import pg from "pg";

// Postgres hands back bigint/numeric as strings and timestamps as Date; PostgREST gave numbers and ISO strings.
pg.types.setTypeParser(20, Number);
pg.types.setTypeParser(1700, Number);
pg.types.setTypeParser(1184, (v) => new Date(v).toISOString());

const pool = new pg.Pool({ connectionString: process.env.NEON_DATABASE_URL, max: 3 });
pool.on("error", () => {}); // Neon drops idle connections; without a handler that kills the process

const PK = { sources: "url", seen_articles: "url" }; // upsert conflict key; default is id
const JSONB = new Set(["fit_breakdown", "rubric", "founders", "stats"]); // pg would send JS arrays as Postgres arrays
// One-to-one embeds (outreach.startup_id is unique): an object or null, the way PostgREST returned them.
const REL = { startups: { outreach: "r.startup_id = t.id" }, outreach: { startups: "r.id = t.startup_id" } };

const ident = (s) => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(s)) throw new Error(`bad identifier: ${s}`);
  return s;
};
// Split on commas that are not inside parentheses.
const splitTop = (s) => {
  const out = []; let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur); cur = ""; } else cur += ch;
  }
  return [...out, cur].map((x) => x.trim()).filter(Boolean);
};

function columns(sel, table) {
  return splitTop(sel).map((tok) => {
    const m = tok.match(/^(\w+)\((.*)\)$/s);
    if (!m) return tok === "*" ? "t.*" : `t.${ident(tok)}`;
    const [, rel, inner] = m;
    const on = REL[table]?.[rel];
    if (!on) throw new Error(`unknown relation ${table}.${rel}`);
    const obj = splitTop(inner).map((c) => `'${ident(c)}', r.${c}`).join(", ");
    return `(select json_build_object(${obj}) from ${ident(rel)} r where ${on} limit 1) as ${rel}`;
  }).join(", ");
}

class Query {
  constructor(table) { Object.assign(this, { table: ident(table), op: "select", sel: "*", where: [], params: [], orders: [], ret: false }); }
  #p(v) { this.params.push(v); return `$${this.params.length}`; }
  #f(c, sql) { this.where.push(`t.${ident(c)} ${sql}`); return this; }

  select(cols = "*") { this.sel = cols; this.ret = true; return this; }
  insert(rows) { this.op = "insert"; this.rows = [].concat(rows); return this; }
  upsert(rows) { this.op = "upsert"; this.rows = [].concat(rows); return this; }
  update(patch) { this.op = "update"; this.patch = patch; return this; }
  delete() { this.op = "delete"; return this; }

  eq(c, v) { return this.#f(c, `= ${this.#p(v)}`); }
  in(c, vs) { return this.#f(c, `= any(${this.#p(vs)})`); }
  is(c, v) {
    if (![null, true, false].includes(v)) throw new Error("is() takes null, true or false");
    return this.#f(c, `is ${v}`);
  }
  not(c, op, v) {
    if (op !== "is" || v !== null) throw new Error("only not(col, 'is', null) is supported");
    return this.#f(c, "is not null");
  }
  or(expr) { // "name_key.eq.x,domain.eq.y"
    const parts = splitTop(expr).map((e) => {
      const [c, op, ...v] = e.split(".");
      if (op !== "eq") throw new Error(`unsupported or() operator: ${op}`);
      return `t.${ident(c)} = ${this.#p(v.join("."))}`;
    });
    this.where.push(`(${parts.join(" or ")})`);
    return this;
  }
  order(c, { ascending = true, nullsFirst } = {}) {
    this.orders.push(`t.${ident(c)} ${ascending ? "asc" : "desc"}${nullsFirst === undefined ? "" : nullsFirst ? " nulls first" : " nulls last"}`);
    return this;
  }
  limit(n) { this.lim = Number(n); return this; }
  single() { this.mode = "single"; return this; }
  maybeSingle() { this.mode = "maybe"; return this; }

  #build() {
    const { table } = this;
    const where = this.where.length ? ` where ${this.where.join(" and ")}` : "";
    const enc = (c, v) => (v !== null && typeof v === "object" && JSONB.has(c) ? JSON.stringify(v) : v);
    const returning = this.ret ? ` returning ${columns(this.sel, table)}` : "";
    if (this.op === "select") {
      const order = this.orders.length ? ` order by ${this.orders.join(", ")}` : "";
      return `select ${columns(this.sel, table)} from ${table} t${where}${order}${this.lim ? ` limit ${this.lim}` : ""}`;
    }
    if (this.op === "insert" || this.op === "upsert") {
      const cols = [...new Set(this.rows.flatMap(Object.keys))].map(ident);
      let sql = cols.length
        ? `insert into ${table} as t (${cols}) values ${this.rows.map((r) => `(${cols.map((c) => this.#p(enc(c, r[c]))).join(",")})`)}`
        : `insert into ${table} as t default values`;
      if (this.op === "upsert") {
        const pk = PK[table] ?? "id", rest = cols.filter((c) => c !== pk);
        sql += ` on conflict (${pk}) ${rest.length ? `do update set ${rest.map((c) => `${c} = excluded.${c}`)}` : "do nothing"}`;
      }
      return sql + returning;
    }
    if (!where) throw new Error(`${this.op} on ${table} needs a filter`); // same guard supabase-js had
    if (this.op === "update") {
      const cols = Object.keys(this.patch).map(ident);
      return `update ${table} as t set ${cols.map((c) => `${c} = ${this.#p(enc(c, this.patch[c]))}`)}${where}${returning}`;
    }
    return `delete from ${table} as t${where}${returning}`;
  }

  async run() {
    try {
      const { rows } = await pool.query(this.#build(), this.params);
      if (this.op !== "select" && !this.ret) return { data: null, error: null };
      if (!this.mode) return { data: rows, error: null };
      if (rows.length > 1 || (this.mode === "single" && rows.length === 0)) {
        return { data: null, error: Object.assign(new Error(`Expected one row, got ${rows.length}`), { code: "PGRST116" }) };
      }
      return { data: rows[0] ?? null, error: null };
    } catch (e) {
      return { data: null, error: Object.assign(new Error(e.message), { code: e.code, details: e.detail ?? null }) };
    }
  }
  then(ok, fail) { return this.run().then(ok, fail); }
}

export const db = { from: (table) => new Query(table) };
