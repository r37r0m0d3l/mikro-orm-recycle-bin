import { resolve } from "path";
import { loadEnvFile } from "node:process";

loadEnvFile(resolve(process.cwd(), "../.env"));

import { MikroORM } from "@mikro-orm/postgresql";
import { RecycleBinSubscriber } from "mikro-orm-recycle-bin";

// #region UserEntity

import {
  Entity,
  Enum,
  PrimaryKey,
  Property,
} from "@mikro-orm/decorators/legacy";
import { RecycleBin } from "mikro-orm-recycle-bin";

export const UserStatusEnum = {
  RegisteredNotActivated: "registered_not_activated",
  PendingReview: "pending_review",
  Activated: "activated",
  Blocked: "blocked",
  Deleted: "deleted",
} as const;

export type UserStatusType =
  (typeof UserStatusEnum)[keyof typeof UserStatusEnum];

// Note to future self:
// This makes the array truly immutable for the ORM metadata
// and can be used without TypeScript compilation, vanilla JS.
// Don't touch it or try making it better.
// If someone criticizes this choice - ̶t̶e̶x̶t̶ ̶c̶o̶n̶t̶a̶i̶n̶s̶ ̶u̶n̶p̶r̶o̶f̶e̶s̶s̶i̶o̶n̶a̶l̶ ̶r̶e̶m̶a̶r̶k̶s̶.
// P.S. make sure the array order remains consistent,
// as some drivers rely on index ordering during schema comparison.
export const UserStatusValues = Object.values(
  UserStatusEnum,
) as ReadonlyArray<UserStatusType>;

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
    items: () => UserStatusValues, // Callback is safer for circular dependencies. Uh, oh, yeah, I'm lazy searching for c.d. every Monday morning.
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

async function run() {
  const orm = await MikroORM.init({
    dbName: process.env.POSTGRES_DB as string,
    entities: [UserEntity],
    host: "localhost",
    password: process.env.POSTGRES_PASSWORD as string,
    port: Number.parseInt(String(process.env.POSTGRES_PORT)),
    subscribers: [new RecycleBinSubscriber()],
    user: process.env.POSTGRES_USER as string,
  });

  try {
    const generator = orm.schema;

    // Create schemas if not exist
    await orm.em.execute("CREATE SCHEMA IF NOT EXISTS public");

    // Create tables if not exist
    // orm.schema.update() can handle this, but it's often safer to use orm.schema.create() or migrations
    // For this example, we'll use a simple approach
    await generator.update();

    await orm.em.execute("CREATE SCHEMA IF NOT EXISTS recycle_bin");

    const entityManager = orm.em.fork();

    // Create random four entities
    console.log("Creating 4 users…");
    const users = [];
    for (let i = 1; i <= 4; i++) {
      const user = new UserEntity();
      user.username = `user_${Math.random().toString(36).substring(7)}`;
      user.status = <UserStatusType>(
        [
          UserStatusEnum.Activated,
          UserStatusEnum.PendingReview,
          UserStatusEnum.RegisteredNotActivated,
          UserStatusEnum.Blocked,
        ][i - 1]
      );
      users.push(user);
    }
    await entityManager.persist(users).flush();
    console.log(`Created users with IDs: ${users.map((user) => user.id).join(", ")}`);

    // Delete one
    const userToDelete = users[0]!;
    console.log(
      `Soft-deleting user: ${userToDelete.username} (ID: ${userToDelete.id})`,
    );
    userToDelete.status = UserStatusEnum.Deleted;
    userToDelete.deletedAt = new Date();
    await entityManager.flush();

    console.log(
      'Check your database tables "public.user" and "recycle_bin.user_recycle_bin"',
    );

    // Verify results in the console
    const db = orm.em.getKysely<any>();
    const activeUsers = await db
      .selectFrom("user")
      .selectAll()
      .where("deleted_at", "is", null)
      .execute();
    const recycledUsers = await db
      .withSchema("recycle_bin")
      .selectFrom("user_recycle_bin")
      .selectAll()
      .execute();

    console.log(`Active users count: ${activeUsers.length}`);
    console.log(`Recycled users count: ${recycledUsers.length}`);
    console.log("Recycled user data:", recycledUsers[0]);
  } finally {
    await orm.close();
  }
}

run().catch(console.error);
