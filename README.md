# MikroORM Recycle Bin ♻️

A MikroORM-based soft-delete library for TypeScript that automatically moves soft-deleted (or hard-deleted) entities into a dedicated recycle bin table.

Unlike traditional soft-delete implementations that simply hide records with a `deleted_at` flag, this library **physically moves** the data to a separate table. This keeps your main tables lean and optimized while ensuring that deleted data is safely archived and recoverable.

## ✨ Features

- **Automatic Archiving**: Moves entities to a recycle bin table upon deletion or soft-delete.
- **Auto Table Creation**: Automatically creates the recycle bin table with the correct schema if it doesn't exist, mirroring the entity's structure.
- **Flexible Triggers**: Supports both hard deletes (`em.remove()`) and soft-delete updates (e.g., setting a `deleted_at` timestamp).
- **Schema Support**: Supports custom database schemas for the recycle bin tables (e.g., `archive.user_history`).
- **MikroORM Integration**: Plugs directly into the MikroORM lifecycle using an `EventSubscriber`.
- **Lightweight**: Zero external dependencies (besides MikroORM and its SQL drivers).

## 📋 Requirements

- **MikroORM v7** (for v6, use version 1 of this library: `npm install mikro-orm-recycle-bin@1`)
- **SQL driver** (primarily **PostgreSQL**, also supports MySQL/MariaDB)
- **Node.js 22.18+**
- **TypeScript**

## 🚀 Installation

```bash
npm install mikro-orm-recycle-bin
```

`@mikro-orm/core` and `@mikro-orm/sql` are peer dependencies, so the library uses the MikroORM version of your project. Keep all `@mikro-orm/*` packages on the same version. The examples below also need `@mikro-orm/decorators` and `reflect-metadata`.

### Upgrading from version 1

Follow the [MikroORM v7 upgrade guide](https://mikro-orm.io/docs/upgrading-v6-to-v7). The `@RecycleBin()` options and `RecycleBinSubscriber` are unchanged, and existing bin tables keep working. To query a bin table, replace `em.getKnex()` with `em.getKysely()`:

```typescript
const deleted = await em
  .getKysely<any>()
  .withSchema("recycle_bin")
  .selectFrom("user_recycle_bin")
  .selectAll()
  .execute();
```

## 🛠️ Usage

### 1. Define your Entity

Use the `@RecycleBin()` decorator to mark an entity for the recycle bin.

```typescript
import { Entity, PrimaryKey, Property } from "@mikro-orm/decorators/legacy";
import { RecycleBin } from "mikro-orm-recycle-bin";

@Entity()
@RecycleBin({
  tableName: "user_recycle_bin", // Target table for deleted records
  columnName: "deleted_at", // The property/column that triggers soft-delete move
  schema: "recycle_bin", // Optional: separate schema for the bin
})
export class User {
  @PrimaryKey({ type: "number" })
  id!: number;

  @Property({ type: "string" })
  username!: string;

  @Property({ type: "Date", nullable: true })
  deletedAt?: Date;
}
```

### 2. Register the Subscriber

Register the `RecycleBinSubscriber` in your MikroORM configuration.

```typescript
import { MikroORM } from "@mikro-orm/postgresql";
import { RecycleBinSubscriber } from "mikro-orm-recycle-bin";

const orm = await MikroORM.init({
  entities: [User],
  dbName: "my_db",
  subscribers: [new RecycleBinSubscriber()], // Add it here
});
```

## 💡 How it works

The `RecycleBinSubscriber` listens to the `onFlush` event. When an entity with the `@RecycleBin` decorator is encountered during a flush:

1.  **Detection**:
    - **Hard Delete**: If the entity is being **deleted** via `em.remove(entity)`.
    - **Soft Delete**: If the entity is being **updated** and the property specified in `columnName` (e.g., `deletedAt`) has a truthy value in the changeset payload.
2.  **Archiving**:
    - It checks if the target recycle bin table exists; if not, it **automatically creates it** based on the entity's metadata (columns, types, etc.).
    - It **inserts** the current entity data (all mapped fields) into the recycle bin table, along with the schema it came from.
    - If it was a soft-delete update, it **removes** the record from the original table to complete the "move" operation.

## 🏗️ Examples

### Simple Deletion (Hard Delete)

When you use `em.remove()`, the subscriber intercepts the deletion and moves the data to the recycle bin before it's gone forever.

```typescript
const user = await em.findOneOrFail(User, 1);
await em.remove(user).flush();
// User is now in 'user_recycle_bin' table and removed from 'user' table.
```

### Soft-Delete Move

If you prefer to trigger the move by setting a timestamp:

```typescript
const user = await em.findOneOrFail(User, 1);
user.deletedAt = new Date();
await em.flush();
// User is now in 'user_recycle_bin' table and removed from 'user' table.
```

### NestJS Integration

Integrating with `@mikro-orm/nestjs` is straightforward:

```typescript
// app.module.ts
import { MikroOrmModule } from "@mikro-orm/nestjs";
import { RecycleBinSubscriber } from "mikro-orm-recycle-bin";

@Module({
  imports: [
    MikroOrmModule.forRoot({
      // … your config
      subscribers: [new RecycleBinSubscriber()],
    }),
  ],
})
export class AppModule {}
```

## ⚙️ Configuration Options

The `@RecycleBin()` decorator accepts the following options:

| Option       | Type     | Description                                                                                                   |
|:-------------|:---------|:--------------------------------------------------------------------------------------------------------------|
| `tableName`  | `string` | **Required**. The name of the table where deleted records will be stored.                                     |
| `columnName` | `string` | **Required**. The entity property name (or database column name) that triggers a soft-delete move when set.   |
| `schema`     | `string` | _Optional_. The database schema where the recycle bin table resides. If it doesn't exist, it will be created. |
| `sourceSchemaColumn` | `string` | _Optional_. The recycle bin column that records which schema the entity was deleted from. Defaults to `"source_schema"`. |

### Source schema

When several schemas (for example, one per tenant) share a recycle bin, `source_schema` tells their rows apart:

```sql
SELECT * FROM recycle_bin.user_recycle_bin WHERE source_schema = 'tenant_a' AND id = 5;
```

If the bin table was created by an older version, the column is added on the next delete, which requires permission to alter the table. Rows archived before that keep `NULL`, because their schema is unknown. To add it yourself in a migration:

```sql
ALTER TABLE recycle_bin.user_recycle_bin ADD COLUMN source_schema text;
```

## 📄 License

[MIT](https://choosealicense.com/licenses/mit/)
