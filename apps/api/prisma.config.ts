import {defineConfig} from '@prisma/orm-postgres/config';
import {definePrismaConfig} from 'prisma/config';
import {databaseUrl} from './src/db-url.ts';

export default definePrismaConfig({
  orm: defineConfig({
    contract: './src/prisma/contract.prisma',
    db: {connection: databaseUrl()},
  }),
});
