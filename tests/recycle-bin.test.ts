import { Entity, Enum, PrimaryKey, Property } from "@mikro-orm/decorators/legacy";
import { MikroORM } from "@mikro-orm/postgresql";
import { DataType, newDb } from "pg-mem";

// #region UserEntity

import { RecycleBin } from "../src/index.js";
import { RecycleBinSubscriber } from "../src/index.js";

export const UserStatusEnum = {
  RegisteredNotActivated: "registered_not_activated",
  PendingReview: "pending_review",
  Activated: "activated",
  Blocked: "blocked",
  Deleted: "deleted",
} as const;

export type UserStatusType = (typeof UserStatusEnum)[keyof typeof UserStatusEnum];

/**
 * Values of the UserStatusEnum.
 * Using a callback for items in @Enum is recommended for better handling of potential circular dependencies.
 */
export const UserStatusValues = Object.values(UserStatusEnum) as ReadonlyArray<UserStatusType>;

//---

@Entity({
  schema: "public",
  tableName: "user",
})
@RecycleBin({
  columnName: "deleted_at",
  schema: "recycle_bin",
  tableName: "user_recycle_bin",
})
export class UserEntity {
  @PrimaryKey({ type: "number" })
  public id!: number;

  @Property({ type: "string" })
  public username!: string;

  @Enum({
    default: UserStatusEnum.RegisteredNotActivated,
    items: () => UserStatusValues,
    nativeEnumName: "user_status_enum",
  })
  public status: UserStatusType = UserStatusEnum.RegisteredNotActivated;

  @Property({
    fieldName: "deleted_at",
    nullable: true,
    type: "timestamptz",
  })
  public deletedAt?: Date;
}

// #endregion UserEntity

describe("RecycleBinSubscriber", () => {
  let orm: MikroORM;

  beforeAll(async () => {
    const db = newDb();

    // Used to record the source schema, but missing from pg-mem.
    db.public.registerFunction({
      name: "to_regclass",
      args: [DataType.text],
      returns: DataType.integer,
      implementation: () => null,
    });

    db.public.none(`
      CREATE TABLE "user" (
        id SERIAL PRIMARY KEY,
        username TEXT NOT NULL,
        status TEXT,
        deleted_at TIMESTAMPTZ
      );
    `);

    db.createSchema("recycle_bin");

    orm = await MikroORM.init({
      entities: [UserEntity],
      dbName: "test",
      // pg-mem cannot answer the check whether the database exists.
      ensureDatabase: false,
      driverOptions: db.adapters.createKysely(),
      subscribers: [new RecycleBinSubscriber()],
    });
  });

  afterAll(async () => {
    if (orm) {
      await orm.close();
    }
  });

  it("should move soft-deleted user to user_recycle_bin and keep others", async () => {
    const em = orm.em.fork();

    const user1 = new UserEntity();
    user1.username = "user1";
    user1.status = UserStatusEnum.PendingReview;
    const user2 = new UserEntity();
    user2.username = "user2";
    user2.status = UserStatusEnum.Blocked;
    const user3 = new UserEntity();
    user3.username = "user3";
    user3.status = UserStatusEnum.Activated;
    const user4 = new UserEntity();
    user4.username = "user4";
    user4.status = UserStatusEnum.RegisteredNotActivated;

    await em.persist([user1, user2, user3, user4]).flush();

    const count = await em.count(UserEntity);
    expect(count).toBe(4);

    user3.status = UserStatusEnum.Deleted;
    user3.deletedAt = new Date();
    await em.flush();

    const db = orm.em.getKysely<any>();
    const remainingUsers = await db.selectFrom("user").selectAll().execute();
    expect(remainingUsers).toHaveLength(3);

    const recycledUsers = await db.withSchema("recycle_bin").selectFrom("user_recycle_bin").selectAll().execute();

    expect(recycledUsers).toHaveLength(1);
    expect(recycledUsers[0]!.username).toBe("user3");
    expect(recycledUsers[0]!.status).toBe(UserStatusEnum.Deleted);
    expect(recycledUsers[0]!.deleted_at).toBeDefined();
  });
});
