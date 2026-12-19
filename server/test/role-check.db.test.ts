/**
 * PonderClient.checkQueryRole against a real Postgres. Requires
 * ROLE_CHECK_DATABASE_URL: a superuser connection to a disposable cluster, such
 * as a fresh postgres:18 container. RoleFixture refuses anything else and only
 * ever drops what it created.
 */

import pg from "pg"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { getNetworkConfig } from "../src/networks.js"
import { PonderClient, PONDER_OWNER_ROLE, QUERY_ROLE } from "../src/ponder-client.js"
import { TABLES } from "../src/schema-defs.js"
import { initParser } from "../src/sql-validator.js"
import { assertDisposable } from "./disposable-postgres.js"

const ADMIN_URL = process.env.ROLE_CHECK_DATABASE_URL
const PASSWORD = "role-check"

// Each role holds one privilege that makes it unsafe to serve caller SQL.
const UNSAFE_ROLES: Array<[role: string, grant: string, problem: string]> = [
  ["zz_table_update", "GRANT UPDATE ON data_v1.fp_deposit TO zz_table_update", "owns or can modify relations in data_v1"],
  ["zz_column_update", "GRANT UPDATE (amount) ON data_v1.fp_deposit TO zz_column_update", "owns or can modify relations in data_v1"],
  ["zz_column_insert", "GRANT INSERT (id) ON data_v1.fp_deposit TO zz_column_insert", "owns or can modify relations in data_v1"],
  ["zz_sequence_usage", "GRANT USAGE ON SEQUENCE data_v1.ids TO zz_sequence_usage", "owns or can modify relations in data_v1"],
  ["zz_temporary", "GRANT TEMPORARY ON DATABASE :db TO zz_temporary", "TEMPORARY on the database"],
  ["zz_schema_usage", "GRANT USAGE ON SCHEMA data_v1 TO zz_schema_usage", "USAGE on schema data_v1"],
  ["zz_public_create", "GRANT CREATE ON SCHEMA public TO zz_public_create", "owns or has CREATE on schema public"],
  ["zz_member", "GRANT pg_monitor TO zz_member", "member of pg_monitor"],
  ["zz_table_select", "GRANT SELECT ON public.ponder_bookkeeping TO zz_table_select", "can read relations public.ponder_bookkeeping:r"],
  ["zz_column_select", "GRANT SELECT (id) ON public.ponder_bookkeeping TO zz_column_select", "can read relations public.ponder_bookkeeping:r"],
]

/**
 * The query role, the unsafe roles and a minimal Ponder-shaped schema, built in
 * an empty database. Setup refuses unless the connection is a superuser, the
 * database holds no user relations and the cluster has no other login roles.
 * Teardown runs the undo for each step that completed, newest first, so a
 * refused or partial setup leaves everything it didn't create alone.
 */
class RoleFixture {
  private readonly undo: string[] = []

  constructor(private readonly admin: pg.Client) {}

  private async step(sql: string, undoSql: string): Promise<void> {
    await this.admin.query(sql)
    this.undo.push(undoSql)
  }

  async setup(): Promise<void> {
    const state = await assertDisposable(this.admin)
    const db = pg.escapeIdentifier(state.db)
    await this.step(`CREATE ROLE ${PONDER_OWNER_ROLE} NOLOGIN`, `DROP ROLE ${PONDER_OWNER_ROLE}`)

    await this.step("CREATE SCHEMA data_v1", "DROP SCHEMA data_v1 CASCADE")
    await this.step(
      "CREATE TABLE data_v1.fp_deposit (id text, amount numeric); CREATE SEQUENCE data_v1.ids",
      "DROP SEQUENCE data_v1.ids; DROP TABLE data_v1.fp_deposit",
    )
    await this.step("CREATE VIEW public.fp_deposit AS SELECT * FROM data_v1.fp_deposit", "DROP VIEW public.fp_deposit")
    await this.step(
      "CREATE TABLE data_v1._ponder_checkpoint (id text); CREATE VIEW public._ponder_checkpoint AS SELECT * FROM data_v1._ponder_checkpoint",
      "DROP VIEW public._ponder_checkpoint; DROP TABLE data_v1._ponder_checkpoint",
    )
    await this.admin.query(`
      ALTER SCHEMA data_v1 OWNER TO ${PONDER_OWNER_ROLE};
      ALTER TABLE data_v1._ponder_checkpoint OWNER TO ${PONDER_OWNER_ROLE};
      ALTER VIEW public._ponder_checkpoint OWNER TO ${PONDER_OWNER_ROLE};
      ALTER TABLE data_v1.fp_deposit OWNER TO ${PONDER_OWNER_ROLE};
      ALTER SEQUENCE data_v1.ids OWNER TO ${PONDER_OWNER_ROLE};
      ALTER VIEW public.fp_deposit OWNER TO ${PONDER_OWNER_ROLE}`)
    await this.step("CREATE TABLE public.ponder_bookkeeping (id text)", "DROP TABLE public.ponder_bookkeeping")
    if (state.public_create) {
      await this.step("REVOKE CREATE ON SCHEMA public FROM PUBLIC", "GRANT CREATE ON SCHEMA public TO PUBLIC")
    }
    if (state.public_temp) {
      await this.step(`REVOKE TEMPORARY ON DATABASE ${db} FROM PUBLIC`, `GRANT TEMPORARY ON DATABASE ${db} TO PUBLIC`)
    }

    await this.step(
      `CREATE ROLE ${QUERY_ROLE} LOGIN NOINHERIT PASSWORD '${PASSWORD}'`,
      `DROP OWNED BY ${QUERY_ROLE}; DROP ROLE ${QUERY_ROLE}`,
    )
    await this.admin.query(`GRANT USAGE ON SCHEMA public TO ${QUERY_ROLE}; GRANT SELECT ON public.fp_deposit TO ${QUERY_ROLE}`)
    for (const [role, grant] of UNSAFE_ROLES) {
      await this.step(`CREATE ROLE ${role} LOGIN PASSWORD '${PASSWORD}'`, `DROP OWNED BY ${role}; DROP ROLE ${role}`)
      await this.admin.query(grant.replace(":db", db))
    }
  }

  async setupDeploymentViews(): Promise<void> {
    await this.step("CREATE ROLE indexer NOLOGIN", "DROP ROLE indexer")
    await this.step(`
      CREATE SCHEMA "foc-observer" AUTHORIZATION indexer;
      CREATE SCHEMA observer_tables_v1 AUTHORIZATION indexer;
      CREATE SCHEMA observer_tables_v2 AUTHORIZATION indexer;
      CREATE SCHEMA ozone;
      SET ROLE indexer;
      CREATE TABLE observer_tables_v1.fp_deposit (id text);
      INSERT INTO observer_tables_v1.fp_deposit VALUES ('initial');
      CREATE TABLE observer_tables_v2.fp_deposit (id text);
      INSERT INTO observer_tables_v2.fp_deposit VALUES ('updated');
      CREATE TABLE observer_tables_v1._ponder_checkpoint (id text);
      CREATE TABLE observer_tables_v2._ponder_checkpoint (id text);
      CREATE VIEW "foc-observer"._ponder_checkpoint AS SELECT * FROM observer_tables_v1._ponder_checkpoint;
      CREATE VIEW "foc-observer".fp_deposit AS SELECT * FROM observer_tables_v1.fp_deposit;
      RESET ROLE;
      CREATE VIEW ozone.fp_deposit AS SELECT id FROM data_v1.fp_deposit;
    `, 'DROP SCHEMA "foc-observer", observer_tables_v1, observer_tables_v2, ozone CASCADE')
    await this.admin.query(`
      REVOKE USAGE ON SCHEMA public FROM ${QUERY_ROLE};
      GRANT USAGE ON SCHEMA "foc-observer" TO ${QUERY_ROLE};
      GRANT SELECT ON "foc-observer".fp_deposit TO ${QUERY_ROLE};
    `)
    const { rows: [{ can_use_public }] } = await this.admin.query(
      "SELECT has_schema_privilege($1, 'public', 'USAGE') AS can_use_public",
      [QUERY_ROLE],
    )
    if (can_use_public) {
      await this.step("REVOKE USAGE ON SCHEMA public FROM PUBLIC", "GRANT USAGE ON SCHEMA public TO PUBLIC")
    }
  }

  async teardown(): Promise<void> {
    const failures: string[] = []
    for (const sql of this.undo.splice(0).reverse()) {
      try {
        await this.admin.query(sql)
      } catch (err) {
        failures.push(`${sql}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (failures.length > 0) throw new Error(`RoleFixture teardown failed:\n${failures.join("\n")}`)
  }
}

function urlAs(user: string, password = PASSWORD): string {
  const url = new URL(ADMIN_URL ?? "")
  url.username = user
  url.password = password
  return url.toString()
}

function urlForDatabase(db: string): string {
  const url = new URL(ADMIN_URL ?? "")
  url.pathname = `/${db}`
  return url.toString()
}

async function checkAs(url: string) {
  const client = new PonderClient({
    ...getNetworkConfig("calibnet", { queryDatabaseUrl: url }),
    queryDatabaseMode: "strict",
  })
  try {
    return await client.checkQueryRole()
  } finally {
    await client.close()
  }
}

describe.skipIf(!ADMIN_URL)("checkQueryRole against Postgres", () => {
  let admin: pg.Client

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL })
    await admin.connect()
    // Every test below issues DDL, so a non-disposable cluster stops the suite here.
    await assertDisposable(admin)
  })

  afterAll(async () => {
    await admin?.end()
  })

  describe("RoleFixture refuses databases it didn't prepare", () => {
    test("a database holding a deployment's schema, which teardown leaves intact", async () => {
      await admin.query("CREATE DATABASE zz_role_check_refusal")
      const other = new pg.Client({ connectionString: urlForDatabase("zz_role_check_refusal") })
      await other.connect()
      try {
        await other.query(`
          CREATE SCHEMA data_v1;
          CREATE TABLE data_v1.fp_deposit (id text);
          CREATE VIEW public.fp_deposit AS SELECT * FROM data_v1.fp_deposit;`)
        const fixture = new RoleFixture(other)
        await expect(fixture.setup()).rejects.toThrow(/disposable cluster; found superuser=true, 2 relations/)
        await fixture.teardown()
        const { rows } = await other.query(
          "SELECT to_regclass('data_v1.fp_deposit')::text AS t, to_regclass('public.fp_deposit')::text AS v",
        )
        expect(rows[0]).toEqual({ t: "data_v1.fp_deposit", v: "fp_deposit" })
      } finally {
        await other.end()
        await admin.query("DROP DATABASE zz_role_check_refusal")
      }
    })

    test("a cluster that already has the query role, which teardown leaves in place", async () => {
      await admin.query(`CREATE ROLE ${QUERY_ROLE} LOGIN`)
      try {
        const fixture = new RoleFixture(admin)
        await expect(fixture.setup()).rejects.toThrow(new RegExp(`roles \\[${QUERY_ROLE}\\]`))
        await fixture.teardown()
        const { rows } = await admin.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1", [QUERY_ROLE])
        expect(rows[0].n).toBe(1)
      } finally {
        await admin.query(`DROP ROLE ${QUERY_ROLE}`)
      }
    })
  })

  describe("roles", () => {
    let fixture: RoleFixture

    beforeAll(async () => {
      fixture = new RoleFixture(admin)
      await fixture.setup()
    })

    afterAll(async () => {
      await fixture?.teardown()
    })

    test("the provisioned role passes", async () => {
      expect(await checkAs(urlAs(QUERY_ROLE))).toEqual({ role: QUERY_ROLE, problems: [] })
    })

    test("relaxed mode accepts shared reads without trusting a table under an event name", async () => {
      const client = new PonderClient({
        ...getNetworkConfig("mainnet", { queryDatabaseUrl: urlAs(QUERY_ROLE) }),
        queryDatabaseMode: "relaxed",
      })
      await admin.query(`
        CREATE EXTENSION pg_stat_statements WITH SCHEMA public;
        GRANT pg_read_all_data TO ${QUERY_ROLE} WITH INHERIT TRUE;
      `)
      try {
        expect((await client.checkQueryRole()).problems).toEqual([])
        expect((await checkAs(urlAs(QUERY_ROLE))).problems).toContain("member of pg_read_all_data")
        await admin.query(`GRANT pg_read_all_data TO ${QUERY_ROLE} WITH ADMIN OPTION`)
        expect((await client.checkQueryRole()).problems).toContain("member of pg_read_all_data")
        await admin.query(`REVOKE ADMIN OPTION FOR pg_read_all_data FROM ${QUERY_ROLE}`)
        await admin.query("CREATE TABLE public.fp_rail_created (id text)")
        expect((await client.checkQueryRole()).problems).toContain("untrusted public views fp_rail_created")
      } finally {
        await client.close()
        await admin.query(`
          DROP TABLE IF EXISTS public.fp_rail_created;
          REVOKE pg_read_all_data FROM ${QUERY_ROLE};
          DROP EXTENSION pg_stat_statements;
        `)
      }
    })

    test("rejects a PUBLIC column grant", async () => {
      await admin.query("GRANT SELECT (id) ON public.ponder_bookkeeping TO PUBLIC")
      try {
        expect((await checkAs(urlAs(QUERY_ROLE))).problems).toContain("can read relations public.ponder_bookkeeping:r")
      } finally {
        await admin.query("REVOKE SELECT (id) ON public.ponder_bookkeeping FROM PUBLIC")
      }
    })

    test("rejects effective PUBLIC access outside public", async () => {
      await admin.query(`
        CREATE SCHEMA public_read;
        CREATE TABLE public_read.relation (id text);
        GRANT USAGE ON SCHEMA public_read TO PUBLIC;
        GRANT SELECT ON public_read.relation TO PUBLIC`)
      try {
        const { problems } = await checkAs(urlAs(QUERY_ROLE))
        expect(problems).toContain("USAGE on schema public_read")
        expect(problems).toContain("can read relations public_read.relation:r")
      } finally {
        await admin.query("DROP SCHEMA public_read CASCADE")
      }
    })

    test.each(UNSAFE_ROLES)("rejects %s", async (role, _grant, problem) => {
      expect((await checkAs(urlAs(role))).problems).toContain(problem)
    })

    test("rejects a superuser login that switches to the query role", async () => {
      const url = new URL(ADMIN_URL ?? "")
      url.searchParams.set("options", `-c role=${QUERY_ROLE}`)
      const { role, problems } = await checkAs(url.toString())
      expect(role).toBe(QUERY_ROLE)
      expect(problems).toEqual([`logged in as "${decodeURIComponent(url.username)}", not ${QUERY_ROLE}`])
    })
  })

  describe("configured views schema", () => {
    let fixture: RoleFixture
    let client: PonderClient
    let relaxed: PonderClient

    beforeAll(async () => {
      fixture = new RoleFixture(admin)
      await fixture.setup()
      await fixture.setupDeploymentViews()
      await initParser()
      client = new PonderClient({
        ...getNetworkConfig("mainnet", { queryDatabaseUrl: urlAs(QUERY_ROLE) }),
        queryDatabaseMode: "strict",
        queryViewsSchema: "foc-observer",
        querySourceSchemaPattern: "^observer_tables_v[0-9]+$",
      })
      relaxed = new PonderClient({ ...client.network, queryDatabaseMode: "relaxed" })
    })

    afterAll(async () => {
      await relaxed?.close()
      await client?.close()
      await fixture?.teardown()
    })

    test("checks and queries the configured views, including after a rollout", async () => {
      expect(await client.checkQueryRole()).toEqual({ role: QUERY_ROLE, problems: [] })
      expect((await client.listTables()).map(({ name }) => name)).toEqual(["fp_deposit"])
      expect((await client.describeTable("fp_deposit")).map(({ name }) => name)).toEqual(["id"])
      expect((await client.querySql("SELECT id FROM fp_deposit")).rows).toEqual([{ id: "initial" }])
      expect((await client.queryInternal("SELECT id FROM fp_deposit")).rows).toEqual([{ id: "initial" }])

      await admin.query(`
        CREATE OR REPLACE VIEW "foc-observer".fp_deposit AS
          SELECT * FROM observer_tables_v2.fp_deposit;
        CREATE OR REPLACE VIEW "foc-observer"._ponder_checkpoint AS
          SELECT * FROM observer_tables_v2._ponder_checkpoint;
      `)
      expect(await client.checkQueryRole()).toEqual({ role: QUERY_ROLE, problems: [] })
      expect((await client.querySql("SELECT id FROM fp_deposit")).rows).toEqual([{ id: "updated" }])
    })

    test("rejects a missing or filtered checkpoint without requiring SELECT on it", async () => {
      try {
        await admin.query('CREATE OR REPLACE VIEW "foc-observer".fp_deposit AS SELECT * FROM observer_tables_v2.fp_deposit')
        const { rows } = await admin.query(
          "SELECT has_table_privilege($1, $2, 'SELECT') AS readable",
          [QUERY_ROLE, '"foc-observer"._ponder_checkpoint'],
        )
        expect(rows[0].readable).toBe(false)
        await admin.query('DROP VIEW "foc-observer"._ponder_checkpoint')
        expect((await client.checkQueryRole()).problems).toEqual(["untrusted foc-observer views fp_deposit"])
        await admin.query(`
          BEGIN;
          SET LOCAL ROLE indexer;
          CREATE VIEW "foc-observer"._ponder_checkpoint AS
            SELECT * FROM observer_tables_v2._ponder_checkpoint WHERE id IS NOT NULL;
          COMMIT;
        `)
        expect((await client.checkQueryRole()).problems).toEqual(["untrusted foc-observer views fp_deposit"])
      } finally {
        await admin.query(`
          BEGIN;
          SET LOCAL ROLE indexer;
          CREATE OR REPLACE VIEW "foc-observer"._ponder_checkpoint AS SELECT * FROM observer_tables_v1._ponder_checkpoint;
          CREATE OR REPLACE VIEW "foc-observer".fp_deposit AS SELECT * FROM observer_tables_v1.fp_deposit;
          COMMIT;
        `)
      }
    })

    test("stays unready before the first publication", async () => {
      const empty = new PonderClient({ ...client.network, queryViewsSchema: "no_views_yet" })
      try {
        await expect(empty.isReady()).resolves.toBe(false)
      } finally {
        await empty.close()
      }
    })

    test("requires the whole release manifest after publication, ignoring internal views", async () => {
      const names = Object.keys(TABLES).filter(name => name !== "fp_deposit").map(pg.escapeIdentifier)
      const publish = names.map(name => `
        CREATE TABLE observer_tables_v2.${name} (id text);
        CREATE VIEW "foc-observer".${name} AS SELECT * FROM observer_tables_v2.${name};
        GRANT SELECT ON "foc-observer".${name} TO ${QUERY_ROLE};
      `).join("\n")
      await admin.query(`
        BEGIN;
        SET LOCAL ROLE indexer;
        CREATE OR REPLACE VIEW "foc-observer"._ponder_checkpoint AS SELECT * FROM observer_tables_v2._ponder_checkpoint;
        CREATE OR REPLACE VIEW "foc-observer".fp_deposit AS SELECT * FROM observer_tables_v2.fp_deposit;
        CREATE VIEW "foc-observer"._ponder_meta AS SELECT 1 AS id;
        ${publish}
        COMMIT;
      `)
      try {
        expect(await client.isReady()).toBe(true)
        expect(await relaxed.isReady()).toBe(true)
        expect((await client.listTables()).length).toBe(Object.keys(TABLES).length)
        // Both deployments match the pattern. Replacing a view keeps its grants.
        await admin.query('CREATE OR REPLACE VIEW "foc-observer".fp_deposit AS SELECT * FROM observer_tables_v1.fp_deposit')
        expect((await client.checkQueryRole()).problems).toEqual(["untrusted foc-observer views fp_deposit"])
        expect(await client.isReady()).toBe(false)
        expect(await relaxed.isReady()).toBe(false)
        expect((await relaxed.checkQueryRole()).problems).toEqual(["untrusted foc-observer views fp_deposit"])
        await admin.query('CREATE OR REPLACE VIEW "foc-observer".fp_deposit AS SELECT * FROM observer_tables_v2.fp_deposit')
        expect(await client.isReady()).toBe(true)
        await admin.query('CREATE OR REPLACE VIEW "foc-observer"._ponder_checkpoint AS SELECT * FROM observer_tables_v1._ponder_checkpoint')
        expect(await client.isReady()).toBe(false)
        await admin.query('CREATE OR REPLACE VIEW "foc-observer"._ponder_checkpoint AS SELECT * FROM observer_tables_v2._ponder_checkpoint')
        expect(await client.isReady()).toBe(true)
        await admin.query(`GRANT SELECT ON "foc-observer"._ponder_meta TO ${QUERY_ROLE}`)
        expect((await client.checkQueryRole()).problems).toEqual(["can read relations foc-observer._ponder_meta:v"])
        expect(await client.isReady()).toBe(false)
        expect(await relaxed.isReady()).toBe(true)
        expect(await relaxed.describeTable("_ponder_meta")).toEqual([])
        await admin.query(`REVOKE SELECT ON "foc-observer"._ponder_meta FROM ${QUERY_ROLE}`)
        await admin.query('DROP VIEW "foc-observer".fp_deposit')
        expect(await client.isReady()).toBe(false)
        expect(await relaxed.isReady()).toBe(false)
        await admin.query(`
          BEGIN;
          SET LOCAL ROLE indexer;
          CREATE VIEW "foc-observer".fp_deposit AS SELECT * FROM observer_tables_v2.fp_deposit;
          COMMIT;
        `)
        expect(await client.isReady()).toBe(false)
        expect((await client.listTables()).some(t => t.name === "fp_deposit")).toBe(false)
        expect(await relaxed.isReady()).toBe(false)
        await admin.query(`GRANT pg_read_all_data TO ${QUERY_ROLE} WITH INHERIT TRUE`)
        try {
          expect(await relaxed.isReady()).toBe(true)
          expect((await relaxed.listTables()).map(t => t.name).sort()).toEqual(Object.keys(TABLES).sort())
        } finally {
          await admin.query(`REVOKE pg_read_all_data FROM ${QUERY_ROLE}`)
        }
        await admin.query(`GRANT SELECT ON "foc-observer".fp_deposit TO ${QUERY_ROLE}`)
        expect(await client.isReady()).toBe(true)
      } finally {
        await admin.query(`
          BEGIN;
          SET LOCAL ROLE indexer;
          DROP VIEW "foc-observer"._ponder_meta;
          ${names.map(name => `DROP TABLE observer_tables_v2.${name} CASCADE;`).join("\n")}
          CREATE OR REPLACE VIEW "foc-observer".fp_deposit AS SELECT * FROM observer_tables_v1.fp_deposit;
          CREATE OR REPLACE VIEW "foc-observer"._ponder_checkpoint AS SELECT * FROM observer_tables_v1._ponder_checkpoint;
          GRANT SELECT ON "foc-observer".fp_deposit TO ${QUERY_ROLE};
          COMMIT;
        `)
      }
    })

    test("verifies direct projections when the connection search path includes the source schema", async () => {
      const url = new URL(urlAs(QUERY_ROLE))
      url.searchParams.set("options", "-c timezone=UTC -c search_path=observer_tables_v1")
      const other = new PonderClient({ ...relaxed.network, queryDatabaseUrl: url.toString() })
      await admin.query(`GRANT USAGE ON SCHEMA observer_tables_v1 TO ${QUERY_ROLE}`)
      try {
        expect((await other.checkQueryRole()).problems).toEqual([])
        expect((await other.querySql("SELECT id FROM fp_deposit")).rowCount).toBe(1)
        await admin.query('CREATE OR REPLACE VIEW "foc-observer".fp_deposit AS SELECT * FROM observer_tables_v1.fp_deposit WHERE id IS NOT NULL')
        expect((await other.checkQueryRole()).problems).toEqual(["untrusted foc-observer views fp_deposit"])
      } finally {
        await other.close()
        await admin.query('CREATE OR REPLACE VIEW "foc-observer".fp_deposit AS SELECT * FROM observer_tables_v1.fp_deposit')
        await admin.query(`REVOKE USAGE ON SCHEMA observer_tables_v1 FROM ${QUERY_ROLE}`)
      }
    })

    test("role checks and discovery exclude a table occupying an event view name", async () => {
      await admin.query(`
        GRANT pg_read_all_data TO ${QUERY_ROLE} WITH INHERIT TRUE;
        ALTER VIEW "foc-observer".fp_deposit RENAME TO saved_deposit;
        CREATE TABLE "foc-observer".fp_deposit (id text);
      `)
      try {
        expect((await relaxed.checkQueryRole()).problems).toEqual(["untrusted foc-observer views fp_deposit"])
        expect(await relaxed.describeTable("fp_deposit")).toEqual([])
        expect(await relaxed.listTables()).toEqual([])
      } finally {
        await admin.query(`
          DROP TABLE "foc-observer".fp_deposit;
          ALTER VIEW "foc-observer".saved_deposit RENAME TO fp_deposit;
          REVOKE pg_read_all_data FROM ${QUERY_ROLE};
        `)
      }
    })

    test("relaxed mode accepts direct grants and PUBLIC defaults on a primary", async () => {
      const db = pg.escapeIdentifier((await admin.query("SELECT current_database() AS db")).rows[0].db)
      await admin.query(`GRANT TEMP ON DATABASE ${db} TO PUBLIC; GRANT USAGE ON SCHEMA public TO PUBLIC`)
      try {
        expect((await relaxed.checkQueryRole()).problems).toEqual([])
        expect((await relaxed.queryInternal("SELECT id FROM fp_deposit")).rows).toEqual([{ id: "initial" }])
        expect(await relaxed.isReady()).toBe(false)
        await admin.query(`REVOKE TEMP ON DATABASE ${db} FROM PUBLIC; GRANT TEMP ON DATABASE ${db} TO ${QUERY_ROLE}`)
        expect((await relaxed.checkQueryRole()).problems).toContain("TEMPORARY on the database")
      } finally {
        await admin.query(`REVOKE TEMP ON DATABASE ${db} FROM PUBLIC, ${QUERY_ROLE}; REVOKE USAGE ON SCHEMA public FROM PUBLIC`)
      }
    })

    test.each([
      ["pg_monitor", "WITH INHERIT FALSE", "member of pg_monitor"],
      ["pg_read_all_data", "WITH INHERIT FALSE", "member of pg_read_all_data"],
      ["UPDATE (id) ON ozone.fp_deposit", "", "owns or can modify relations in ozone"],
      ["USAGE ON SEQUENCE data_v1.ids", "", "owns or can modify relations in data_v1"],
      ["MAINTAIN ON data_v1.fp_deposit", "", "owns or can modify relations in data_v1"],
      ["CREATE ON SCHEMA ozone", "", "owns or has CREATE on schema ozone"],
    ])("relaxed mode rejects %s %s", async (grant, options, problem) => {
      await admin.query(`GRANT ${grant} TO ${QUERY_ROLE} ${options}`)
      try {
        expect((await relaxed.checkQueryRole()).problems).toContain(problem)
      } finally {
        await admin.query(`REVOKE ${grant} FROM ${QUERY_ROLE}`)
      }
    })

    test("only relaxed mode accepts other schema reads and caller SQL stays scoped", async () => {
      await admin.query(`GRANT USAGE ON SCHEMA ozone TO ${QUERY_ROLE}; GRANT SELECT ON ozone.fp_deposit TO ${QUERY_ROLE}`)
      try {
        expect((await client.checkQueryRole()).problems).toEqual([
          "USAGE on schema ozone",
          "can read relations ozone.fp_deposit:v",
        ])
        expect((await relaxed.checkQueryRole()).problems).toEqual([])
        await expect(relaxed.querySql("SELECT * FROM ozone.fp_deposit")).rejects.toThrow(/Schema-qualified/)
        await expect(relaxed.querySql("SELECT * FROM _ponder_checkpoint")).rejects.toThrow(/not a known FOC/)
        expect((await relaxed.querySql("SELECT id FROM fp_deposit")).rows).toEqual([{ id: "initial" }])
      } finally {
        await admin.query(`REVOKE SELECT ON ozone.fp_deposit FROM ${QUERY_ROLE}; REVOKE USAGE ON SCHEMA ozone FROM ${QUERY_ROLE}`)
      }
    })

    test("rejects a deployment whose query role cannot use the configured schema", async () => {
      await admin.query(`REVOKE USAGE ON SCHEMA "foc-observer" FROM ${QUERY_ROLE}`)
      try {
        expect((await client.checkQueryRole()).problems).toEqual(["cannot use schema foc-observer"])
        await admin.query(`GRANT SELECT ON "foc-observer"._ponder_checkpoint TO ${QUERY_ROLE}`)
        expect((await client.checkQueryRole()).problems).toContain("can read relations foc-observer._ponder_checkpoint:v")
      } finally {
        await admin.query(`REVOKE SELECT ON "foc-observer"._ponder_checkpoint FROM ${QUERY_ROLE}; GRANT USAGE ON SCHEMA "foc-observer" TO ${QUERY_ROLE}`)
      }
    })

    test("rejects backing tables outside the configured source pattern", async () => {
      const other = new PonderClient({ ...client.network, querySourceSchemaPattern: "^unrelated_v[0-9]+$" })
      try {
        expect((await other.checkQueryRole()).problems).toEqual(["untrusted foc-observer views fp_deposit"])
      } finally {
        await other.close()
      }
    })

    test("checks an explicit owner before any views are readable", async () => {
      const other = new PonderClient({ ...client.network, queryIndexerOwner: "not_a_publisher" })
      await admin.query(`REVOKE SELECT ON "foc-observer".fp_deposit FROM ${QUERY_ROLE}`)
      try {
        expect((await other.checkQueryRole()).problems).toEqual([
          "the role configured in FOC_DB_INDEXER_OWNER does not exist",
        ])
        expect((await client.checkQueryRole()).problems).toEqual([])
      } finally {
        await admin.query(`GRANT SELECT ON "foc-observer".fp_deposit TO ${QUERY_ROLE}`)
        await other.close()
      }
    })

    test("rejects a view whose owner differs from an explicit indexer owner", async () => {
      const other = new PonderClient({ ...client.network, queryIndexerOwner: PONDER_OWNER_ROLE })
      try {
        expect((await other.checkQueryRole()).problems).toEqual(["untrusted foc-observer views fp_deposit"])
      } finally {
        await other.close()
      }
    })

    test("accepts an owner override when the views schema has a different owner", async () => {
      const other = new PonderClient({ ...client.network, queryIndexerOwner: "indexer" })
      try {
        await admin.query(`ALTER SCHEMA "foc-observer" OWNER TO ${PONDER_OWNER_ROLE}`)
        expect((await client.checkQueryRole()).problems).toEqual(["untrusted foc-observer views fp_deposit"])
        expect(await other.checkQueryRole()).toEqual({ role: QUERY_ROLE, problems: [] })
      } finally {
        await other.close()
        await admin.query('ALTER SCHEMA "foc-observer" OWNER TO indexer')
      }
    })
  })
})
