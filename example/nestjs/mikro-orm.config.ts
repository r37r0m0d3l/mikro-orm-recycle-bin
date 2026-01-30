import { loadEnvFile } from "node:process";
import { resolve } from "node:path";

import { defineConfig } from "@mikro-orm/postgresql";

import { RecycleBinSubscriber } from "mikro-orm-recycle-bin";
import { UserEntity } from "./src/user.entity.js";

loadEnvFile(resolve(process.cwd(), "../.env"));

export default defineConfig({
  dbName: process.env.POSTGRES_DB,
  entities: [UserEntity],
  host: 'localhost',
  password: process.env.POSTGRES_PASSWORD,
  port: Number.parseInt(String(process.env.POSTGRES_PORT)),
  subscribers: [new RecycleBinSubscriber()],
  user: process.env.POSTGRES_USER,
});
