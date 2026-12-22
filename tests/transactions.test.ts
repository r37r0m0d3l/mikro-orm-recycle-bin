/**
 * These tests need a real PostgreSQL, because pg-mem does not isolate
 * connections. They are skipped unless TEST_DATABASE_URL is set, e.g.
 * TEST_DATABASE_URL=postgresql://postgres:password@localhost:5432/postgres
 *
 * Everything is created in uniquely named schemas, dropped afterwards.
 */
import { EntitySchema, LockMode, MikroORM, type Options, type SqlEntityManager } from "@mikro-orm/postgresql";

import { RecycleBin, RecycleBinSubscriber } from "../src/index.js";

const url = process.env.TEST_DATABASE_URL;
const suffix = `${process.pid}_${Date.now()}`;
const mainSchema = `rb_main_${suffix}`;
const binSchema = `rb_bin_${suffix}`;

class Item {
  id!: number;
  name!: string;
  deletedAt?: Date;
}

RecycleBin({
  columnName: "deleted_at",
  schema: binSchema,
  tableName: "item_bin",
})(Item);

const ItemSchema = new EntitySchema<Item>({
  class: Item,
  schema: mainSchema,
  tableName: "item",
  properties: {
    id: { type: "number", primary: true },
    name: { type: "string" },
    deletedAt: { type: "Date", fieldName: "deleted_at", nullable: true },
  },
});

/** The same table exists in both schemas; only the runtime schema differs. */
const otherSchema = `rb_other_${suffix}`;

class WildcardItem extends Item {}
class PlainItem extends Item {}

const runtimeSchemas = [WildcardItem, PlainItem].map((entity) => {
  RecycleBin({
    columnName: "deleted_at",
    schema: binSchema,
    tableName: "item_bin",
  })(entity);

  return new EntitySchema<Item>({
    class: entity,
    ...(entity === WildcardItem ? { schema: "*" } : {}),
    tableName: "item",
    properties: ItemSchema.meta.properties,
  } as never);
});

(url ? describe : describe.skip)("transactions (PostgreSQL)", () => {
  let orm: MikroORM;

  const start = async (options: Partial<Options> = {}): Promise<void> => {
    orm = await MikroORM.init({
      clientUrl: url!,
      entities: [ItemSchema],
      subscribers: [new RecycleBinSubscriber()],
      ...options,
    });

    await orm.em.getConnection().execute(`
      DROP SCHEMA IF EXISTS ${binSchema} CASCADE;
      DROP SCHEMA IF EXISTS ${mainSchema} CASCADE;
      DROP SCHEMA IF EXISTS ${otherSchema} CASCADE;
      CREATE SCHEMA ${mainSchema};
      CREATE TABLE ${mainSchema}.item (
        id SERIAL PRIMARY KEY, name TEXT NOT NULL, deleted_at TIMESTAMPTZ
      );
      CREATE TABLE ${mainSchema}.child (
        item_id INT REFERENCES ${mainSchema}.item (id)
      );
      INSERT INTO ${mainSchema}.item (name) VALUES ('a'), ('b');
    `);
  };

  const ids = async (schema: string, table: string): Promise<number[]> => {
    // Rolling back the transaction that created the bin table removes it too.
    const [found] = await orm.em
      .getConnection()
      .execute<{ oid: string | null }[]>("select to_regclass(?) as oid", [`${schema}.${table}`]);

    if (!found?.oid) {
      return [];
    }

    const rows = await orm.em
      .getKysely<any>()
      .withSchema(schema)
      .selectFrom(table)
      .select("id")
      .orderBy("id")
      .execute();
    return rows.map((row) => row.id);
  };

  const expectState = async (main: number[], bin: number[]): Promise<void> => {
    expect(await ids(mainSchema, "item")).toEqual(main);
    expect(await ids(binSchema, "item_bin")).toEqual(bin);
  };

  const softDelete = async (em: SqlEntityManager, id = 1): Promise<void> => {
    const item = await em.findOneOrFail(Item, id);
    item.deletedAt = new Date();
    await em.flush();
  };

  const hardDelete = async (em: SqlEntityManager): Promise<void> => {
    await em.remove(await em.findOneOrFail(Item, 1)).flush();
  };

  const addChild = async (): Promise<void> => {
    await orm.em.getKysely<any>().withSchema(mainSchema).insertInto("child").values({ item_id: 1 }).execute();
  };

  afterEach(async () => {
    try {
      await orm.em.getConnection().execute(`
        DROP SCHEMA IF EXISTS ${binSchema} CASCADE;
        DROP SCHEMA IF EXISTS ${mainSchema} CASCADE;
        DROP SCHEMA IF EXISTS ${otherSchema} CASCADE;
      `);
    } finally {
      await orm.close(true);
    }
  });

  for (const [kind, remove] of [
    ["soft", softDelete],
    ["hard", hardDelete],
  ] as const) {
    it(`moves the row on a plain flush (${kind} delete)`, async () => {
      await start();
      await remove(orm.em.fork());
      await expectState([2], [1]);
    });

    it(`moves the row when the transaction commits (${kind} delete)`, async () => {
      await start();
      await orm.em.fork().transactional((em) => remove(em));
      await expectState([2], [1]);
    });

    it(`undoes the move when the transaction rolls back (${kind} delete)`, async () => {
      await start();
      await expect(
        orm.em.fork().transactional(async (em) => {
          await remove(em);
          throw new Error("later failure");
        }),
      ).rejects.toThrow("later failure");
      await expectState([1, 2], []);
    });
  }

  it("undoes only the nested transaction that rolled back", async () => {
    await start();
    await orm.em.fork().transactional(async (outer) => {
      await softDelete(outer, 2);
      await expect(
        outer.transactional(async (inner) => {
          await softDelete(inner, 1);
          throw new Error("inner failure");
        }),
      ).rejects.toThrow("inner failure");
    });
    await expectState([1], [2]);
  });

  it("does not deadlock on a row its own transaction has locked", async () => {
    // Without the fix the DELETE waits forever; make PostgreSQL give up.
    await start({
      driverOptions: { options: "-c lock_timeout=2000" },
    });
    await orm.em.fork().transactional(async (em) => {
      await em.findOneOrFail(Item, 1, {
        lockMode: LockMode.PESSIMISTIC_WRITE,
      });
      await softDelete(em);
    });
    await expectState([2], [1]);
  });

  it("undoes the move when another statement in the flush fails", async () => {
    await start();
    const em = orm.em.fork();
    const item = await em.findOneOrFail(Item, 1);
    item.deletedAt = new Date();
    em.persist(em.create(Item, { id: 2, name: "duplicate" }));
    await expect(em.flush()).rejects.toThrow("duplicate key");
    await expectState([1, 2], []);
  });

  it.each([true, false])(
    "leaves no copy when a foreign key blocks the delete (implicitTransactions: %s)",
    async (implicitTransactions) => {
      // One connection, so this also hangs if the failed flush leaks it.
      await start({ implicitTransactions, pool: { min: 0, max: 1 } });
      await addChild();
      await expect(softDelete(orm.em.fork())).rejects.toThrow("foreign key");
      await expectState([1, 2], []);
    },
  );

  it("creates the bin table with a single-connection pool", async () => {
    await start({ pool: { min: 0, max: 1 } });
    await softDelete(orm.em.fork());
    await expectState([2], [1]);
  });

  it("retries table creation after a failure", async () => {
    // One connection, so the session setting applies to every query.
    await start({ pool: { min: 0, max: 1 } });
    const connection = orm.em.getConnection();
    await connection.execute("SET default_transaction_read_only = on");
    await expect(softDelete(orm.em.fork())).rejects.toThrow("read-only transaction");
    await connection.execute("SET default_transaction_read_only = off");

    await softDelete(orm.em.fork());
    await expectState([2], [1]);
  });

  it("handles concurrent first deletes", async () => {
    await start();
    await Promise.all([softDelete(orm.em.fork(), 1), softDelete(orm.em.fork(), 2)]);
    await expectState([], [1, 2]);
  });

  it("handles concurrent first deletes in separate transactions", async () => {
    await start();
    await Promise.all([1, 2].map((id) => orm.em.fork().transactional((em) => softDelete(em, id))));
    await expectState([], [1, 2]);
  });

  it("creates the bin table inside a transaction with a single-connection pool", async () => {
    await start({ pool: { min: 0, max: 1 } });
    await orm.em.fork().transactional((em) => softDelete(em));
    await expectState([2], [1]);
  });

  it("does not hang when a plain flush waits for the only connection", async () => {
    await start({ pool: { min: 0, max: 1 } });
    const plain = orm.em.fork();
    const item = await plain.findOneOrFail(Item, 2);
    item.deletedAt = new Date();
    let waiting: Promise<void> | undefined;
    await orm.em.fork().transactional(async (em) => {
      waiting = plain.flush();
      await softDelete(em, 1);
    });
    await waiting;
    await expectState([], [1, 2]);
  });

  it("recreates the bin table after its creation was rolled back", async () => {
    await start();
    await expect(
      orm.em.fork().transactional(async (em) => {
        await softDelete(em, 1);
        // The second flush sees the table, but must not remember it.
        await softDelete(em, 2);
        throw new Error("later failure");
      }),
    ).rejects.toThrow("later failure");
    await expectState([1, 2], []);

    await orm.em.fork().transactional((em) => softDelete(em, 1));
    await softDelete(orm.em.fork(), 2);
    await expectState([], [1, 2]);
  });

  describe("schema chosen at runtime", () => {
    const startTenants = async (options: Partial<Options> = {}): Promise<void> => {
      // The connection's default schema is the one that must stay untouched.
      await start({
        entities: [ItemSchema, ...runtimeSchemas],
        driverOptions: { options: `-c search_path=${mainSchema}` },
        ...options,
      });
      await orm.em.getConnection().execute(`
        CREATE SCHEMA ${otherSchema};
        CREATE TABLE ${otherSchema}.item (LIKE ${mainSchema}.item);
        INSERT INTO ${otherSchema}.item (id, name)
          VALUES (1, 'other a'), (2, 'other b');
      `);
    };

    const expectOnlyOtherDeleted = async (): Promise<void> => {
      await expectState([1, 2], [1]);
      expect(await ids(otherSchema, "item")).toEqual([2]);
      const [row] = await orm.em
        .getKysely<any>()
        .withSchema(binSchema)
        .selectFrom("item_bin")
        .select(["name", "source_schema"])
        .execute();
      expect(row).toEqual({ name: "other a", source_schema: otherSchema });
    };

    for (const entity of [WildcardItem, PlainItem]) {
      for (const kind of ["soft", "hard"]) {
        const remove = async (em: SqlEntityManager): Promise<void> => {
          const item = await em.findOneOrFail(entity, 1);
          if (kind === "soft") {
            item.deletedAt = new Date();
          } else {
            em.remove(item);
          }
          await em.flush();
        };

        it(`uses the entity manager's schema (${entity.name}, ${kind} delete)`, async () => {
          await startTenants();
          await remove(orm.em.fork({ schema: otherSchema }));
          await expectOnlyOtherDeleted();
        });

        it(`uses the global schema option (${entity.name}, ${kind} delete)`, async () => {
          await startTenants({ schema: otherSchema });
          await remove(orm.em.fork());
          await expectOnlyOtherDeleted();
        });
      }

      it(`uses the schema passed to find (${entity.name})`, async () => {
        await startTenants();
        const em = orm.em.fork();
        const item = await em.findOneOrFail(entity, 1, { schema: otherSchema });
        item.deletedAt = new Date();
        await em.flush();
        await expectOnlyOtherDeleted();
      });
    }

    it.each(["soft", "hard"])("follows the search_path when no schema is set (%s delete)", async (kind) => {
      await startTenants({
        driverOptions: { options: `-c search_path=${otherSchema}` },
      });
      const em = orm.em.fork();
      const item = await em.findOneOrFail(PlainItem, 1);
      if (kind === "soft") {
        item.deletedAt = new Date();
      } else {
        em.remove(item);
      }
      await em.flush();
      await expectOnlyOtherDeleted();
    });

    it("tells apart rows with the same id from different schemas", async () => {
      await startTenants();
      for (const schema of [mainSchema, otherSchema]) {
        const em = orm.em.fork({ schema });
        const item = await em.findOneOrFail(WildcardItem, 1);
        item.deletedAt = new Date();
        await em.flush();
      }
      const rows = await orm.em
        .getKysely<any>()
        .withSchema(binSchema)
        .selectFrom("item_bin")
        .select(["id", "name", "source_schema"])
        .orderBy("source_schema")
        .execute();
      expect(rows).toEqual([
        { id: 1, name: "a", source_schema: mainSchema },
        { id: 1, name: "other a", source_schema: otherSchema },
      ]);
    });

    it("keeps a fixed entity schema over the entity manager's", async () => {
      await startTenants();
      await softDelete(orm.em.fork({ schema: otherSchema }));
      await expectState([2], [1]);
      expect(await ids(otherSchema, "item")).toEqual([1, 2]);
    });
  });

  describe("bin table from an older version", () => {
    const startWithOldBin = async (options: Partial<Options> = {}): Promise<void> => {
      await start(options);
      await orm.em.getConnection().execute(`
        CREATE SCHEMA ${binSchema};
        CREATE TABLE ${binSchema}.item_bin (
          id INT, name TEXT, deleted_at TIMESTAMPTZ
        );
        INSERT INTO ${binSchema}.item_bin (id, name) VALUES (0, 'old');
      `);
    };

    const sources = async (): Promise<unknown[]> => {
      const rows = await orm.em
        .getKysely<any>()
        .withSchema(binSchema)
        .selectFrom("item_bin")
        .orderBy("id")
        .select("source_schema")
        .execute();
      return rows.map((row) => row.source_schema);
    };

    it("gets the source schema column on a plain flush", async () => {
      await startWithOldBin();
      await Promise.all([1, 2].map((id) => softDelete(orm.em.fork(), id)));
      await expectState([], [0, 1, 2]);
      expect(await sources()).toEqual([null, mainSchema, mainSchema]);
    });

    it("gets the column inside a transaction, also after a rollback", async () => {
      await startWithOldBin({ pool: { min: 0, max: 1 } });
      await expect(
        orm.em.fork().transactional(async (em) => {
          await softDelete(em, 1);
          throw new Error("later failure");
        }),
      ).rejects.toThrow("later failure");
      await expectState([1, 2], [0]);

      await orm.em.fork().transactional((em) => softDelete(em, 1));
      await expectState([2], [0, 1]);
      expect(await sources()).toEqual([null, mainSchema]);
    });
  });

  it("does not generate keys in the bin table", async () => {
    await start();
    await softDelete(orm.em.fork());
    const columns = await orm.em
      .getConnection()
      .execute(
        "select column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = ? and table_name = 'item_bin' order by column_name",
        [binSchema],
      );
    const column = (column_name: string, data_type: string) => ({
      column_name,
      data_type,
      is_nullable: "YES",
      column_default: null,
    });
    expect(columns).toEqual([
      column("deleted_at", "timestamp with time zone"),
      column("id", "integer"),
      column("name", "text"),
      column("source_schema", "text"),
    ]);
  });

  it.each(["soft", "hard"])("matches a date key without a time zone (%s delete)", async (kind) => {
    class Event {
      at!: Date;
      deletedAt?: Date;
    }
    RecycleBin({
      columnName: "deleted_at",
      schema: binSchema,
      tableName: "event_bin",
    })(Event);
    await start({
      entities: [
        new EntitySchema<Event>({
          class: Event,
          schema: mainSchema,
          tableName: "event",
          properties: {
            at: { type: "Date", columnType: "timestamp(3)", primary: true },
            deletedAt: {
              type: "Date",
              fieldName: "deleted_at",
              nullable: true,
            },
          },
        }),
      ],
    });
    await orm.em
      .getConnection()
      .execute(`CREATE TABLE ${mainSchema}.event (at TIMESTAMP(3) PRIMARY KEY, deleted_at TIMESTAMPTZ)`);
    const em = orm.em.fork();
    const event = em.create(Event, {
      at: new Date("2026-07-01T12:00:00.123Z"),
    });
    await em.persist(event).flush();

    if (kind === "soft") {
      event.deletedAt = new Date();
    } else {
      em.remove(event);
    }
    await em.flush();

    const read = async (table: string): Promise<unknown[]> =>
      orm.em.getConnection().execute(`select at::text from ${table}`);
    expect(await read(`${mainSchema}.event`)).toEqual([]);
    expect(await read(`${binSchema}.event_bin`)).toEqual([{ at: "2026-07-01 12:00:00.123" }]);
  });

  it("supports another column name and rejects one the entity uses", async () => {
    class Custom extends Item {}
    class Clashing extends Item {}
    const define = (entity: typeof Item, schema: string | undefined, sourceSchemaColumn: string) => {
      RecycleBin({
        columnName: "deleted_at",
        schema: binSchema,
        tableName: "item_bin",
        sourceSchemaColumn,
      })(entity);

      return new EntitySchema<Item>({
        class: entity,
        ...(schema ? { schema } : {}),
        tableName: "item",
        properties: ItemSchema.meta.properties,
      } as never);
    };
    await start({
      entities: [define(Custom, undefined, "origin"), define(Clashing, "*", "name")],
    });

    const em = orm.em.fork({ schema: mainSchema });
    const clashing = await em.findOneOrFail(Clashing, 1);
    clashing.deletedAt = new Date();
    await expect(em.flush()).rejects.toThrow('already has a "name" column');

    const em2 = orm.em.fork({ schema: mainSchema });
    em2.remove(await em2.findOneOrFail(Custom, 1));
    await em2.flush();
    const rows = await orm.em.getKysely<any>().withSchema(binSchema).selectFrom("item_bin").select("origin").execute();
    expect(rows).toEqual([{ origin: mainSchema }]);
  });
});
