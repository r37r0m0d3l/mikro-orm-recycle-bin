# Changelog

## [2.0.0] - 2026-12-23

### 💥 Breaking
- Requires MikroORM v7, which replaced Knex with Kysely. For MikroORM v6, stay on version 1.
- `@mikro-orm/core` and `@mikro-orm/sql` are now peer dependencies instead of dependencies, and `@mikro-orm/postgresql` is no longer installed for you. Install the driver you use in your project.
- On PostgreSQL, dates archived in text columns are written in UTC (`2026-07-01T12:00:00.000Z`) instead of the server's local time, as MikroORM v7 does by default.
- On MySQL, new recycle bin tables store dates as `datetime` instead of `timestamp`.

### 🚀 Added
- The recycle bin records the schema each entity was deleted from in a `source_schema` column, so tenants with one schema each can share a bin. Rename it with the `sourceSchemaColumn` option. The column is added to existing bin tables on the next delete; rows already there keep `NULL`.

### 🐛 Fixed
- Moving an entity to the recycle bin now runs in the same transaction as the flush, so a rollback restores the row and leaves no copy in the bin.
- A failed attempt to create the recycle bin table is retried on the next delete, and concurrent first deletes wait for the table to exist.
- Deleting inside an explicit transaction no longer needs a second connection to check for or create the recycle bin table (on MySQL, only creating it still does), so it cannot hang on an exhausted pool.
- Soft-deleting an entity whose schema is set at runtime (`schema: "*"`, `em.fork({ schema })` or the global `schema` option) now deletes the row from that schema instead of failing or deleting a row with the same key elsewhere.
- Relations to entities with a composite primary key are archived with all their join columns instead of only the first. The missing columns are added to existing bin tables on the next delete.
- Soft-deleting an entity whose primary key contains a relation now deletes the right row.
- On PostgreSQL, new recycle bin tables no longer create their own sequence for auto-increment primary keys.

### 🧪 Tests
- Transaction tests against a real PostgreSQL, enabled with `TEST_DATABASE_URL`.

## [1.0.0] - 2026-01-30

### 🚀 Added
- Initial stable release of the package.
- `@RecycleBin()` decorator to mark entities for soft-deletion to a recycle bin table.
- `RecycleBinSubscriber` to handle `onFlush` events and move deleted entities.
- Examples for both raw MikroORM and NestJS integrations.
