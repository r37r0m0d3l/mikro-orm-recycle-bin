import {
  ChangeSetType,
  ReferenceKind,
  type ChangeSet,
  type EventSubscriber,
  type FlushEventArgs,
} from "@mikro-orm/core";
import type { SqlEntityManager } from "@mikro-orm/knex";

import {
  RECYCLE_BIN_METADATA,
  type RecycleBinOptionsInterface,
} from "./decorator.js";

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
  private readonly verifiedTables = new Set<string>();

  async onFlush(args: FlushEventArgs): Promise<void> {
    const changeSets = args.uow.getChangeSets();

    for (const changeSet of changeSets) {
      const options = (changeSet.entity.constructor as { [RECYCLE_BIN_METADATA]?: RecycleBinOptionsInterface })[
        RECYCLE_BIN_METADATA
      ];

      if (!options) {
        continue;
      }

      if (
        changeSet.type === ChangeSetType.DELETE ||
        (changeSet.type === ChangeSetType.UPDATE &&
          this.isSoftDelete(changeSet, options))
      ) {
        await this.moveToRecycleBin(args, changeSet, options);
      }
    }
  }

  private isSoftDelete(
    cs: ChangeSet<any>,
    options: RecycleBinOptionsInterface,
  ): boolean {
    const propertyName = cs.meta.properties[options.columnName]
      ? options.columnName
      : Object.values(cs.meta.properties).find((p) =>
          p.fieldNames?.includes(options.columnName),
        )?.name;

    return !!(
      cs.payload &&
      propertyName &&
      cs.payload[propertyName] !== undefined &&
      cs.payload[propertyName] !== null
    );
  }

  private async moveToRecycleBin(
    args: FlushEventArgs,
    changeSet: ChangeSet<any>,
    options: RecycleBinOptionsInterface,
  ): Promise<void> {
    const entityManager = args.em as SqlEntityManager;

    if (typeof entityManager.getKnex !== "function") {
      throw new Error("RecycleBinSubscriber requires Knex based driver");
    }

    const knex = entityManager.getKnex();
    const fullTableName = options.schema
      ? `${options.schema}.${options.tableName}`
      : options.tableName;

    if (!this.verifiedTables.has(fullTableName)) {
      this.verifiedTables.add(fullTableName);

      if (options.schema) {
        await knex.raw("CREATE SCHEMA IF NOT EXISTS ??", [options.schema]);
      }

      const tableExists = options.schema
        ? await knex.schema
            .withSchema(options.schema)
            .hasTable(options.tableName)
        : await knex.schema.hasTable(options.tableName);

      if (!tableExists) {
        try {
          let schemaBuilder = knex.schema;

          if (options.schema) {
            schemaBuilder = schemaBuilder.withSchema(options.schema);
          }

          await schemaBuilder.createTable(options.tableName, (table) => {
            for (const prop of Object.values(changeSet.meta.properties)) {
              if (prop.fieldNames && prop.fieldNames[0]) {
                const fieldName = prop.fieldNames[0];
                const columnType = (prop as { columnTypes?: string[] })
                  .columnTypes?.[0];
                if (prop.primary) {
                  if (columnType) {
                    table.specificType(fieldName, columnType);
                  } else if (prop.type === "number") {
                    table.integer(fieldName);
                  } else if (prop.type === "bigint") {
                    table.bigInteger(fieldName);
                  } else if (prop.type === "uuid") {
                    table.specificType(fieldName, "uuid");
                  } else {
                    table.text(fieldName);
                  }
                } else if (prop.enum) {
                  table.text(fieldName);
                } else if (
                  prop.type === "Date" ||
                  fieldName === options.columnName
                ) {
                  table.timestamp(fieldName, { useTz: true });
                } else {
                  table.text(fieldName);
                }
              }
            }
          });
        } catch (error: unknown) {
          // Ignore "table already exists" error
          const err = error as {
            code?: string;
            message?: string;
            detail?: string;
          };
          const isTableExistsError =
            err.code === "42P07" ||
            err.message?.includes("already exists") ||
            err.detail?.includes("already exists");

          if (!isTableExistsError) {
            throw error;
          }
        }
      }
    }

    const mappedData: Record<string, unknown> = {};

    for (const prop of Object.values(changeSet.meta.properties)) {
      if (
        !prop.fieldNames ||
        !prop.fieldNames[0] ||
        ![
          ReferenceKind.SCALAR,
          ReferenceKind.MANY_TO_ONE,
          ReferenceKind.ONE_TO_ONE,
        ].includes(prop.kind)
      ) {
        continue;
      }

      const fieldName = prop.fieldNames[0];
      let value: any;

      if (
        changeSet.type === ChangeSetType.UPDATE &&
        changeSet.payload &&
        prop.name in changeSet.payload
      ) {
        value = changeSet.payload[prop.name];
      } else {
        value = (changeSet.entity as Record<string, any>)[prop.name];
      }

      if (value !== undefined) {
        // If it's a reference, we want the PK value
        if (
          prop.kind !== ReferenceKind.SCALAR &&
          value &&
          typeof (value as { __helper?: unknown }).__helper === "object"
        ) {
          const helper = (value as { __helper: { getPrimaryKey: () => any } })
            .__helper;
          if (typeof helper.getPrimaryKey === "function") {
            mappedData[fieldName] = helper.getPrimaryKey();
          } else {
            mappedData[fieldName] = value;
          }
        } else {
          mappedData[fieldName] = value;
        }
      }
    }

    if (Object.keys(mappedData).length === 0) {
      return;
    }

    let query = knex(options.tableName);

    if (options.schema) {
      query = query.withSchema(options.schema);
    }

    await query.insert(mappedData);

    if (changeSet.type === ChangeSetType.UPDATE) {
      let deleteQuery = knex(changeSet.meta.tableName);

      if (changeSet.meta.schema) {
        deleteQuery = deleteQuery.withSchema(changeSet.meta.schema);
      }

      const where = changeSet.meta.primaryKeys.reduce<Record<string, unknown>>(
        (acc, pk) => {
          const prop = changeSet.meta.properties[pk];

          if (prop?.fieldNames?.[0]) {
            acc[prop.fieldNames[0]] = (changeSet.entity as Record<string, any>)[
              pk
            ];
          }

          return acc;
        },
        {},
      );

      if (Object.keys(where).length === 0) {
        throw new Error(
          "RecycleBinSubscriber: refusing to delete without primary key conditions",
        );
      }

      await deleteQuery.where(where).delete();
    }
  }
}
