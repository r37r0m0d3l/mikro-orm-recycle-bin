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
