/**
 * @interface RecycleBinOptionsInterface
 * @description
 * Options for the `@RecycleBin()` decorator.
 */
export interface RecycleBinOptionsInterface {
  /**
   * @property tableName
   * @type {string}
   * @description
   * The name of the table to store recycled entities in.
   * `"something_recycle_bin"` is good a self-explanatory name.
   */
  tableName: string;
  /**
   * @property columnName
   * @type {string}
   * @description
   * The name of the column to store soft-deletion state in.
   * `"deleted_at"` is a good choice.
   */
  columnName: string;
  /**
   * @property schema
   * @type {string}
   * @description
   * The name of the schema to store recycled entities in.
   * If not specified, the table will be created in the default schema (probably `"public"`).
   */
  schema?: string;
}

export const RECYCLE_BIN_METADATA = Symbol("RecycleBin");

/**
 * @function RecycleBin
 * @description
 * Decorator for marking an entity class as a recycle bin target.
 * @param {RecycleBinOptionsInterface} options
 * @returns {ClassDecorator}
 */
export function RecycleBin(
  options: RecycleBinOptionsInterface,
): ClassDecorator {
  return (target: any): void => {
    target[RECYCLE_BIN_METADATA] = options;
  };
}
