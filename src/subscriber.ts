import {
  ChangeSetType,
  ReferenceKind,
  type EntityProperty,
  type ChangeSet,
  type EventSubscriber,
  type FlushEventArgs,
  type TransactionEventArgs,
} from "@mikro-orm/core";
import {
  BaseMySqlPlatform,
  BasePostgreSqlPlatform,
  SqlitePlatform,
  type AbstractSqlConnection,
  type SqlEntityManager,
} from "@mikro-orm/sql";

import { DEFAULT_SOURCE_SCHEMA_COLUMN, RECYCLE_BIN_METADATA, type RecycleBinOptionsInterface } from "./decorator.js";

interface RecyclableChange {
  changeSet: ChangeSet<any>;
  options: RecycleBinOptionsInterface;
}

/** The Kysely transaction (or savepoint) that MikroORM runs queries on. */
type SqlTransaction = Parameters<Parameters<AbstractSqlConnection["transactional"]>[0]>[0];

/**
 * @class RecycleBinSubscriber
 * @description
 * The `RecycleBinSubscriber` class is an implementation of an `EventSubscriber`
 * that intercepts entity lifecycle events, particularly during deletion or soft-deletion,
 * and moves the affected entities to a recycle bin. The recycle bin is represented
 * by a dedicated table in the database that stores deleted entity data for potential recovery.
 *
 * This class operates in conjunction with Mikro-ORM, monitoring the changeset lifecycle
 * during the flushing phase.
 */
export class RecycleBinSubscriber implements EventSubscriber {
  /** Bin tables known to exist and be committed. */
  private readonly verifiedTables = new Set<string>();
  /** Table creation in progress outside any caller's transaction. */
  private readonly pendingTables = new Map<string, Promise<void>>();
  /** Bin tables created inside a transaction that may still roll back. */
  private readonly uncommittedTables = new Set<string>();

  async onFlush(args: FlushEventArgs): Promise<void> {
    const recyclable = this.getRecyclable(args.uow);

    if (recyclable.length === 0) {
      return;
    }

    const em = args.em as SqlEntityManager;

    if (typeof em.getKysely !== "function") {
      throw new Error("RecycleBinSubscriber requires an SQL driver");
    }

    const trx = em.getTransactionContext<SqlTransaction>();

    for (const { changeSet, options } of recyclable) {
      await this.ensureRecycleBinTable(em, trx, changeSet, options);
    }

    if (trx) {
      // Explicit transaction: join it.
      await this.moveAll(em, trx, recyclable);
    } else if (
      // Missing before 7.2.2, where flush() opens a transaction regardless.
      em.isTransactionDisabled?.() ||
      !em.config.get("implicitTransactions")
    ) {
      // MikroORM will not open a transaction, so use our own.
      await em.getConnection("write").transactional((ownTrx) => this.moveAll(em, ownTrx, recyclable));
    }
    // Otherwise flush() is about to open one: see afterTransactionStart.
  }

  async afterTransactionStart(args: TransactionEventArgs): Promise<void> {
    // Only the implicit transaction opened by flush() has change sets already:
    // explicit ones are flushed later. A savepoint is never opened by flush().
    if (args.uow && args.transaction && !args.transaction.savepointName) {
      const trx = args.transaction as SqlTransaction;

      try {
        await this.moveAll(args.em as SqlEntityManager, trx, this.getRecyclable(args.uow));
      } catch (error: unknown) {
        // MikroORM does not roll back when this hook throws, which would leave
        // the transaction open and leak its connection.
        await trx.rollback().execute();
        throw error;
      }
    }
  }

  private getRecyclable(uow: FlushEventArgs["uow"]): RecyclableChange[] {
    const recyclable: RecyclableChange[] = [];

    for (const changeSet of uow.getChangeSets()) {
      const options = (
        changeSet.entity.constructor as {
          [RECYCLE_BIN_METADATA]?: RecycleBinOptionsInterface;
        }
      )[RECYCLE_BIN_METADATA];

      if (
        options &&
        (changeSet.type === ChangeSetType.DELETE ||
          (changeSet.type === ChangeSetType.UPDATE && this.isSoftDelete(changeSet, options)))
      ) {
        recyclable.push({ changeSet, options });
      }
    }

    return recyclable;
  }

  private async moveAll(em: SqlEntityManager, trx: SqlTransaction, recyclable: RecyclableChange[]): Promise<void> {
    for (const { changeSet, options } of recyclable) {
      await this.moveToRecycleBin(em, trx, changeSet, options);
    }
  }

  private isSoftDelete(cs: ChangeSet<any>, options: RecycleBinOptionsInterface): boolean {
    const propertyName = cs.meta.properties[options.columnName]
      ? options.columnName
      : Object.values(cs.meta.properties).find((p) => p.fieldNames?.includes(options.columnName))?.name;

    return !!(
      cs.payload &&
      propertyName &&
      cs.payload[propertyName] !== undefined &&
      cs.payload[propertyName] !== null
    );
  }

  private async ensureRecycleBinTable(
    em: SqlEntityManager,
    trx: SqlTransaction | undefined,
    changeSet: ChangeSet<any>,
    options: RecycleBinOptionsInterface,
  ): Promise<void> {
    const fullTableName = options.schema ? `${options.schema}.${options.tableName}` : options.tableName;

    if (this.verifiedTables.has(fullTableName)) {
      return;
    }

    const sourceSchemaColumn = this.getSourceSchemaColumn(options);

    if (Object.values(changeSet.meta.properties).some((prop) => prop.fieldNames?.includes(sourceSchemaColumn))) {
      throw new Error(
        `RecycleBinSubscriber: ${changeSet.meta.className} already has a "${sourceSchemaColumn}" column, set "sourceSchemaColumn" in @RecycleBin() to another name`,
      );
    }

    if (trx) {
      // The caller already holds a connection. Waiting for a second one could
      // hang forever on an exhausted pool, so work on the caller's own.
      if (await this.isRecycleBinReady(em, trx, changeSet, options)) {
        // It may be visible only to this transaction; then keep checking.
        if (!this.uncommittedTables.has(fullTableName)) {
          this.verifiedTables.add(fullTableName);
        }

        return;
      }

      // MySQL commits the open transaction on DDL, so it must not run there.
      if (!(em.getPlatform() instanceof BaseMySqlPlatform)) {
        this.uncommittedTables.add(fullTableName);
        await this.prepareRecycleBinTable(em, trx, changeSet, options);

        return;
      }
    }

    let pending = this.pendingTables.get(fullTableName);

    if (!pending) {
      // Concurrent flushes share this promise, so none inserts too early.
      pending = (async () => {
        try {
          if (!(await this.isRecycleBinReady(em, undefined, changeSet, options))) {
            await this.prepareRecycleBinTable(em, undefined, changeSet, options);
          }

          this.verifiedTables.add(fullTableName);
        } finally {
          // After a failure, the next flush tries again.
          this.pendingTables.delete(fullTableName);
        }
      })();
      this.pendingTables.set(fullTableName, pending);
    }

    await pending;
  }

  private getSourceSchemaColumn(options: RecycleBinOptionsInterface): string {
    return options.sourceSchemaColumn ?? DEFAULT_SOURCE_SCHEMA_COLUMN;
  }

  private quoteBinTable(em: SqlEntityManager, options: RecycleBinOptionsInterface): string {
    return [options.schema, options.tableName]
      .filter((part) => part !== undefined && part !== "")
      .map((part) => em.getPlatform().quoteIdentifier(part!))
      .join(".");
  }

  private isToOne(prop: EntityProperty): boolean {
    return prop.kind === ReferenceKind.MANY_TO_ONE || prop.kind === ReferenceKind.ONE_TO_ONE;
  }

  /** Bin column types by column name. */
  private getBinColumns(
    em: SqlEntityManager,
    changeSet: ChangeSet<any>,
    options: RecycleBinOptionsInterface,
    include: (prop: EntityProperty) => boolean = () => true,
  ): Map<string, string> {
    const columns = new Map<string, string>();

    columns.set(this.getSourceSchemaColumn(options), em.getPlatform().getTextTypeDeclarationSQL({}));

    for (const prop of Object.values<EntityProperty>(changeSet.meta.properties)) {
      if (!include(prop)) {
        continue;
      }

      // A relation to an entity with a composite key has several columns.
      for (const [index, fieldName] of (prop.fieldNames ?? []).entries()) {
        // Relations can share a column; the primary key knows its exact type.
        if (fieldName && (prop.primary || !columns.has(fieldName))) {
          columns.set(fieldName, this.getBinColumnType(em, prop, index, options));
        }
      }
    }

    return columns;
  }

  private getBinColumnType(
    em: SqlEntityManager,
    prop: EntityProperty,
    index: number,
    options: RecycleBinOptionsInterface,
  ): string {
    const columnType = prop.columnTypes?.[index];

    if (prop.primary && columnType) {
      // The bin copies generated keys, it must not generate its own.
      return columnType.replace(/^(small|big)?serial$/i, (_, size: string | undefined) => `${size ?? ""}int`);
    }

    if (!prop.enum && (prop.type === "Date" || prop.fieldNames[index] === options.columnName)) {
      return em.getPlatform().getDateTimeTypeDeclarationSQL({});
    }

    return em.getPlatform().getTextTypeDeclarationSQL({});
  }

  /** Columns the bin table has now; empty when the table does not exist. */
  private async getExistingColumns(
    em: SqlEntityManager,
    trx: SqlTransaction | undefined,
    options: RecycleBinOptionsInterface,
  ): Promise<Set<string>> {
    const platform = em.getPlatform();
    let sql: string;
    const params: string[] = [options.tableName];

    if (platform instanceof SqlitePlatform) {
      sql = "select name from pragma_table_info(?)";

      if (options.schema) {
        sql = "select name from pragma_table_info(?, ?)";
        params.push(options.schema);
      }
    } else {
      let schema = "?";

      if (options.schema) {
        params.push(options.schema);
      } else if (platform instanceof BasePostgreSqlPlatform) {
        schema = "current_schema()";
      } else if (platform instanceof BaseMySqlPlatform) {
        schema = "database()";
      } else {
        schema = "schema_name()";
      }

      sql = `select column_name as name from information_schema.columns where table_name = ? and table_schema = ${schema}`;
    }

    const rows = await em.getConnection("write").execute<{ name: string }[]>(sql, params, "all", trx);

    return new Set(rows.map((row) => row.name));
  }

  /**
   * Columns that bin tables from older versions lack: the source schema, and
   * all but the first column of relations to entities with a composite key.
   */
  private getMissingColumns(
    em: SqlEntityManager,
    existing: Set<string>,
    changeSet: ChangeSet<any>,
    options: RecycleBinOptionsInterface,
  ): [name: string, type: string][] {
    const required = this.getBinColumns(
      em,
      changeSet,
      options,
      (prop) => this.isToOne(prop) && prop.fieldNames?.length > 1,
    );

    return [...required].filter(([name]) => !existing.has(name));
  }

  /** Whether the table exists with all the columns this version adds. */
  private async isRecycleBinReady(
    em: SqlEntityManager,
    trx: SqlTransaction | undefined,
    changeSet: ChangeSet<any>,
    options: RecycleBinOptionsInterface,
  ): Promise<boolean> {
    const existing = await this.getExistingColumns(em, trx, options);

    return this.getMissingColumns(em, existing, changeSet, options).length === 0;
  }

  private async prepareRecycleBinTable(
    em: SqlEntityManager,
    trx: SqlTransaction | undefined,
    changeSet: ChangeSet<any>,
    options: RecycleBinOptionsInterface,
  ): Promise<void> {
    const existing = await this.getExistingColumns(em, trx, options);

    if (existing.size === 0) {
      await this.createRecycleBinTable(em, trx, changeSet, options);

      return;
    }

    // One statement each, so that a column another connection has just added
    // does not keep the others from being added.
    for (const column of this.getMissingColumns(em, existing, changeSet, options)) {
      await this.executeDefinition(
        em,
        trx,
        `alter table ${this.quoteBinTable(em, options)} add ${this.defineColumn(em, column)}`,
      );
    }
  }

  private async createRecycleBinTable(
    em: SqlEntityManager,
    trx: SqlTransaction | undefined,
    changeSet: ChangeSet<any>,
    options: RecycleBinOptionsInterface,
  ): Promise<void> {
    if (options.schema) {
      // IF NOT EXISTS can still collide with another connection creating it.
      await this.executeDefinition(
        em,
        trx,
        `create schema if not exists ${em.getPlatform().quoteIdentifier(options.schema)}`,
      );
    }

    const columns = [...this.getBinColumns(em, changeSet, options)]
      .map((column) => this.defineColumn(em, column))
      .join(", ");

    await this.executeDefinition(em, trx, `create table ${this.quoteBinTable(em, options)} (${columns})`);
  }

  private defineColumn(em: SqlEntityManager, [name, type]: [name: string, type: string]): string {
    // MariaDB can default to NOT NULL for some types.
    return `${em.getPlatform().quoteIdentifier(name)} ${type} null`;
  }

  /**
   * Runs a DDL statement, ignoring that its target already exists. It gets its
   * own transaction, or a savepoint within `trx`, so that an ignored error does
   * not abort the caller's transaction.
   */
  private async executeDefinition(em: SqlEntityManager, trx: SqlTransaction | undefined, sql: string): Promise<void> {
    const connection = em.getConnection("write");

    try {
      await connection.transactional(
        async (ownTrx) => {
          await connection.execute(sql, [], "run", ownTrx);
        },
        trx ? { ctx: trx } : {},
      );
    } catch (error: unknown) {
      if (!this.isAlreadyExistsError(error)) {
        throw error;
      }
    }
  }

  private isAlreadyExistsError(error: unknown): boolean {
    const err = error as {
      code?: string;
      message?: string;
      detail?: string;
    };

    return !!(
      err.code === "42P07" ||
      err.message?.includes("already exists") ||
      err.detail?.includes("already exists")
    );
  }

  private async moveToRecycleBin(
    em: SqlEntityManager,
    trx: SqlTransaction,
    changeSet: ChangeSet<any>,
    options: RecycleBinOptionsInterface,
  ): Promise<void> {
    const mappedData: Record<string, unknown> = {};
    // Has the foreign keys as MikroORM writes them to the database.
    const snapshot = em.getComparator().prepareEntity(changeSet.entity);

    for (const prop of Object.values<EntityProperty>(changeSet.meta.properties)) {
      if (
        !prop.fieldNames ||
        !prop.fieldNames[0] ||
        ![ReferenceKind.SCALAR, ReferenceKind.MANY_TO_ONE, ReferenceKind.ONE_TO_ONE].includes(prop.kind)
      ) {
        continue;
      }

      if (this.isToOne(prop)) {
        const values = this.getForeignKeyValues(prop, snapshot);

        for (const [fieldName, value] of Object.entries(values)) {
          // Relations can share a column: an empty one must not clear it.
          mappedData[fieldName] = value ?? mappedData[fieldName] ?? null;
        }

        continue;
      }

      const value =
        changeSet.type === ChangeSetType.UPDATE && changeSet.payload && prop.name in changeSet.payload
          ? changeSet.payload[prop.name]
          : (changeSet.entity as Record<string, any>)[prop.name];

      if (value !== undefined) {
        mappedData[prop.fieldNames[0]] = value;
      }
    }

    if (Object.keys(mappedData).length === 0) {
      return;
    }

    // Resolve the schema as MikroORM does for its own queries: it may come from
    // the entity or the entity manager, e.g. one schema per tenant. MikroORM
    // leaves the default schema out, so that the search_path applies.
    const driver = em.getDriver();
    const schema = driver.getSchemaName(changeSet.meta, changeSet);
    const isQualified = !!schema && schema !== driver.getPlatform().getDefaultSchemaName();
    const sourceSchemaColumn = this.getSourceSchemaColumn(options);
    const db = options.schema ? trx.withSchema(options.schema) : trx;

    await db
      .insertInto(options.tableName)
      .values((eb) => ({
        ...this.toBindings(em, mappedData),
        [sourceSchemaColumn]:
          isQualified || !(driver.getPlatform() instanceof BasePostgreSqlPlatform)
            ? (schema ?? null)
            : // Ask PostgreSQL where the search_path leads.
              eb
                .selectFrom("pg_catalog.pg_class as c")
                .innerJoin("pg_catalog.pg_namespace as n", "n.oid", "c.relnamespace")
                .select("n.nspname")
                .where(
                  "c.oid",
                  "=",
                  eb.fn("to_regclass", [eb.val(`"${changeSet.meta.tableName.replaceAll('"', '""')}"`)]),
                ),
      }))
      .execute();

    if (changeSet.type === ChangeSetType.UPDATE) {
      const where: Record<string, unknown> = {};

      for (const pk of changeSet.meta.primaryKeys) {
        const prop: EntityProperty | undefined = changeSet.meta.properties[pk];

        if (prop && this.isToOne(prop)) {
          Object.assign(where, this.getForeignKeyValues(prop, snapshot));
        } else if (prop?.fieldNames?.[0]) {
          where[prop.fieldNames[0]] = (changeSet.entity as Record<string, any>)[pk];
        }
      }

      if (Object.keys(where).length === 0) {
        throw new Error("RecycleBinSubscriber: refusing to delete without primary key conditions");
      }

      let deleteQuery = (isQualified ? trx.withSchema(schema) : trx).deleteFrom(changeSet.meta.tableName);

      for (const [column, value] of Object.entries(this.toBindings(em, where))) {
        deleteQuery = deleteQuery.where(column, "=", value);
      }

      await deleteQuery.execute();
    }
  }

  /**
   * MikroORM stores dates in UTC, but the PostgreSQL client sends them in local
   * time, which a column without a time zone would keep as is.
   */
  private toBindings(em: SqlEntityManager, values: Record<string, unknown>): Record<string, unknown> {
    const platform = em.getPlatform();

    if (!(platform instanceof BasePostgreSqlPlatform) || platform.getTimezone() !== "Z") {
      return values;
    }

    return Object.fromEntries(
      Object.entries(values).map(([name, value]) => [name, value instanceof Date ? value.toISOString() : value]),
    );
  }

  /** One value per join column; empty when the relation is not loaded. */
  private getForeignKeyValues(prop: EntityProperty, snapshot: Record<string, any>): Record<string, unknown> {
    const key = snapshot[prop.name];

    if (key === undefined) {
      return {};
    }

    // Composite keys are arrays, nested if they contain relations themselves.
    const values: unknown[] = [key].flat(Infinity);

    if (key !== null && values.length !== prop.fieldNames.length) {
      throw new Error(
        `RecycleBinSubscriber: expected ${prop.fieldNames.length} key values for "${prop.name}", got ${values.length}`,
      );
    }

    return Object.fromEntries(prop.fieldNames.map((fieldName, index) => [fieldName, values[index] ?? null]));
  }
}
