import { Injectable, Inject } from "@nestjs/common";
import { InjectRepository } from "@mikro-orm/nestjs";
import { EntityRepository } from "@mikro-orm/postgresql";

import { UserEntity } from "./user.entity.js";
import { UserStatusEnum } from "./user.entity.js";
import { RECYCLE_BIN_METADATA } from "mikro-orm-recycle-bin";
import { RecycleBinOptionsInterface } from "mikro-orm-recycle-bin";

@Injectable()
export class UserService {
  public constructor(
    @InjectRepository(UserEntity)
    private readonly userRepository: EntityRepository<UserEntity>,
  ) {
    // Annoying prettier
  }

  public async create(username: string): Promise<UserEntity> {
    const user = this.userRepository.create({
      username,
      status: UserStatusEnum.RegisteredNotActivated,
    });
    await this.userRepository.getEntityManager().persist(user).flush();
    return user;
  }

  public async delete(id: number): Promise<void> {
    const user = await this.userRepository.findOneOrFail(id);
    user.status = UserStatusEnum.Deleted;
    user.deletedAt = new Date();
    await this.userRepository.getEntityManager().flush();
  }

  public async findAll(): Promise<UserEntity[]> {
    return this.userRepository.findAll();
  }

  public async findAllFromRecycleBin(): Promise<UserEntity[]> {
    const options = (UserEntity as any)[
      RECYCLE_BIN_METADATA
    ] as RecycleBinOptionsInterface;

    const em = this.userRepository.getEntityManager();
    const tableName = [options.schema, options.tableName]
      .filter((part) => part !== undefined)
      .map((part) => em.getPlatform().quoteIdentifier(part))
      .join(".");

    // The subscriber creates the table on the first delete.
    const [found] = await em.execute<{ table: string | null }[]>(
      'select to_regclass(?) as "table"',
      [tableName],
    );

    if (!found?.table) {
      return [];
    }

    const records = await em.execute<any[]>(`select * from ${tableName}`);

    return records.map((record) => {
      const entity = em.map(UserEntity, record);
      if (record.deleted_at && !entity.deletedAt) {
        entity.deletedAt = new Date(record.deleted_at);
      }
      return entity;
    });
  }
}
