/** Needs a real PostgreSQL, see transactions.test.ts. */
import { EntitySchema, MikroORM, type SqlEntityManager } from "@mikro-orm/postgresql";

import { RecycleBin, RecycleBinSubscriber } from "../src/index.js";

const url = process.env.TEST_DATABASE_URL;
const suffix = `${process.pid}_${Date.now()}`;
const mainSchema = `rb_ck_main_${suffix}`;
const binSchema = `rb_ck_bin_${suffix}`;

class Product {
  tenant!: string;
  code!: number;
}

/** Its key contains a relation that has a composite key itself. */
class Variant {
  product!: Product;
  size!: string;
  deletedAt?: Date;
}

class OrderItem {
  id!: number;
  product!: Product | null;
  /** Shares the "tenant" column with `product`. */
  replacement!: Product | null;
  variant!: Variant | null;
  deletedAt?: Date;
}

const deletedAt = {
  type: "Date",
  fieldName: "deleted_at",
  nullable: true,
} as const;

const entities = [
  new EntitySchema<Product>({
    class: Product,
    schema: mainSchema,
    tableName: "product",
    properties: {
      tenant: { type: "string", primary: true },
      code: { type: "number", primary: true },
    },
  }),
  new EntitySchema<Variant>({
    class: Variant,
    schema: mainSchema,
    tableName: "variant",
    properties: {
      product: {
        kind: "m:1",
        entity: () => Product,
        primary: true,
        joinColumns: ["tenant", "product_code"],
      },
      size: { type: "string", primary: true },
      deletedAt,
    },
  }),
  new EntitySchema<OrderItem>({
    class: OrderItem,
    schema: mainSchema,
    tableName: "order_item",
    properties: {
      id: { type: "number", primary: true },
      product: {
        kind: "m:1",
        entity: () => Product,
        nullable: true,
        joinColumns: ["tenant", "product_code"],
      },
      replacement: {
        kind: "m:1",
        entity: () => Product,
        nullable: true,
        joinColumns: ["tenant", "replacement_code"],
      },
      variant: {
        kind: "m:1",
        entity: () => Variant,
        nullable: true,
        joinColumns: ["variant_tenant", "variant_code", "variant_size"],
      },
      deletedAt,
    },
  }),
];

RecycleBin({
  columnName: "deleted_at",
  schema: binSchema,
  tableName: "variant_bin",
})(Variant);
RecycleBin({
  columnName: "deleted_at",
  schema: binSchema,
  tableName: "order_item_bin",
})(OrderItem);

(url ? describe : describe.skip)("composite keys (PostgreSQL)", () => {
  let orm: MikroORM;

  const dropSchemas = `
    DROP SCHEMA IF EXISTS ${binSchema} CASCADE;
    DROP SCHEMA IF EXISTS ${mainSchema} CASCADE;
  `;

  beforeEach(async () => {
    orm = await MikroORM.init({
      clientUrl: url!,
      entities,
      subscribers: [new RecycleBinSubscriber()],
    });
    await orm.em.getConnection().execute(`
      ${dropSchemas}
      CREATE SCHEMA ${mainSchema};
      SET LOCAL search_path = ${mainSchema};
      CREATE TABLE product (tenant TEXT, code INT, PRIMARY KEY (tenant, code));
      CREATE TABLE variant (
        tenant TEXT, product_code INT, size TEXT, deleted_at TIMESTAMPTZ,
        PRIMARY KEY (tenant, product_code, size)
      );
      CREATE TABLE order_item (
        id INT PRIMARY KEY, tenant TEXT, product_code INT, replacement_code INT,
        variant_tenant TEXT, variant_code INT, variant_size TEXT,
        deleted_at TIMESTAMPTZ
      );
      INSERT INTO product VALUES ('a', 1), ('a', 2), ('b', 1);
      INSERT INTO variant VALUES
        ('a', 1, 'S'), ('a', 1, 'M'), ('a', 2, 'S'), ('b', 1, 'S');
      INSERT INTO order_item VALUES
        (1, 'a', 1, 2, 'b', 1, 'S'),
        (2, 'a', 1, NULL, NULL, NULL, NULL);
    `);
  });

  afterEach(async () => {
    try {
      await orm.em.getConnection().execute(dropSchemas);
    } finally {
      await orm.close(true);
    }
  });

  const bin = async (table: string): Promise<Record<string, unknown>[]> => {
    const rows = await orm.em.getKysely<any>().withSchema(binSchema).selectFrom(table).selectAll().execute();
    return rows.map(({ deleted_at, source_schema, ...row }: any) => row);
  };

  const remove = async (em: SqlEntityManager, entity: { deletedAt?: Date }, kind: string): Promise<void> => {
    if (kind === "soft") {
      entity.deletedAt = new Date();
    } else {
      em.remove(entity);
    }
    await em.flush();
  };

  describe.each(["soft", "hard"])("%s delete", (kind) => {
    it("archives every join column", async () => {
      const em = orm.em.fork();
      await remove(em, await em.findOneOrFail(OrderItem, 1), kind);
      expect(await bin("order_item_bin")).toEqual([
        {
          id: 1,
          tenant: "a",
          product_code: "1",
          replacement_code: "2",
          variant_tenant: "b",
          variant_code: "1",
          variant_size: "S",
        },
      ]);
    });

    it("archives empty relations without clearing a shared column", async () => {
      const em = orm.em.fork();
      await remove(em, await em.findOneOrFail(OrderItem, 2), kind);
      expect(await bin("order_item_bin")).toEqual([
        {
          id: 2,
          tenant: "a",
          product_code: "1",
          replacement_code: null,
          variant_tenant: null,
          variant_code: null,
          variant_size: null,
        },
      ]);
    });

    it("moves only the matching row when the key contains a relation", async () => {
      const em = orm.em.fork();
      const variant = await em.findOneOrFail(Variant, {
        product: { tenant: "a", code: 1 },
        size: "S",
      });
      await remove(em, variant, kind);
      expect(await bin("variant_bin")).toEqual([{ tenant: "a", product_code: 1, size: "S" }]);
      const left = await orm.em
        .getKysely<any>()
        .withSchema(mainSchema)
        .selectFrom("variant")
        .select(["tenant", "product_code", "size"])
        .orderBy("tenant")
        .orderBy("product_code")
        .orderBy("size")
        .execute();
      expect(left).toEqual([
        { tenant: "a", product_code: 1, size: "M" },
        { tenant: "a", product_code: 2, size: "S" },
        { tenant: "b", product_code: 1, size: "S" },
      ]);
    });
  });

  it("archives a relation changed in the same flush", async () => {
    const em = orm.em.fork();
    const item = await em.findOneOrFail(OrderItem, 1);
    item.product = em.getReference(Product, ["a", 2] as never);
    await remove(em, item, "soft");
    expect(await bin("order_item_bin")).toMatchObject([{ id: 1, tenant: "a", product_code: "2" }]);
  });

  it("adds the missing join columns to an older bin table", async () => {
    await orm.em.getConnection().execute(`
      CREATE SCHEMA ${binSchema};
      CREATE TABLE ${binSchema}.order_item_bin (
        id INT, tenant TEXT, variant_tenant TEXT, deleted_at TIMESTAMPTZ
      );
    `);
    const em = orm.em.fork();
    await remove(em, await em.findOneOrFail(OrderItem, 1), "soft");
    expect(await bin("order_item_bin")).toMatchObject([
      { product_code: "1", replacement_code: "2", variant_size: "S" },
    ]);
  });
});
