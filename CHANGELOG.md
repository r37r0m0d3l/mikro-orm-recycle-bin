# Changelog

## [1.0.0] - 2026-01-30

### 🚀 Added
- Initial stable release of the package.
- `@RecycleBin()` decorator to mark entities for soft-deletion to a recycle bin table.
- `RecycleBinSubscriber` to handle `onFlush` events and move deleted entities.
- Examples for both raw MikroORM and NestJS integrations.
