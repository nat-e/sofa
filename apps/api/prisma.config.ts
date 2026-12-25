import {defineConfig} from '@prisma/orm-postgres/config';
import {definePrismaConfig} from 'prisma/config';
import {databaseUrl, hasDatabaseVariables} from './src/db-url.ts';

export default definePrismaConfig({
  orm: defineConfig({
    contract: './src/prisma/contract.prisma',
    // Checking the migrations needs no database
    ...(hasDatabaseVariables() && {db: {connection: databaseUrl()}}),
  }),
});
