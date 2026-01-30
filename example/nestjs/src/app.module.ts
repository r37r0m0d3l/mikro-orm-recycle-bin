import { loadEnvFile } from "node:process";
import { resolve } from "node:path";

import { Module } from "@nestjs/common";
import { MikroOrmModule } from "@mikro-orm/nestjs";
import { PostgreSqlDriver } from "@mikro-orm/postgresql";
import { RecycleBinSubscriber } from "mikro-orm-recycle-bin";

import { AppController } from "./app.controller.js";
import { UserEntity } from "./user.entity.js";
import { UserService } from "./user.service.js";

loadEnvFile(resolve(process.cwd(), "../.env"));

@Module({
  controllers: [AppController],
  imports: [
    MikroOrmModule.forRoot({
      dbName: process.env.POSTGRES_DB,
      driver: PostgreSqlDriver,
      entities: [UserEntity],
      host: "localhost",
      password: process.env.POSTGRES_PASSWORD,
      port: Number.parseInt(String(process.env.POSTGRES_PORT)),
      subscribers: [new RecycleBinSubscriber()],
      user: process.env.POSTGRES_USER,
      // In NestJS, we often want to ensure schemas exist,
      // but for this example we'll rely on the manual db:init or
      // the subscriber's auto-creation logic.
    }),
    MikroOrmModule.forFeature([UserEntity]),
  ],
  providers: [UserService],
})
export class AppModule {}
