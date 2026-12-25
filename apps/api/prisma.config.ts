import {defineConfig} from '@prisma/orm-postgres/config';
import {definePrismaConfig} from 'prisma/config';
import {optionalDatabaseUrl} from './src/db-url.ts';

const connection = optionalDatabaseUrl();

export default definePrismaConfig({
  orm: defineConfig({
    contract: './src/prisma/contract.prisma',
    // Checking the migrations needs no database
    ...(connection ? {db: {connection}} : {}),
  }),
});
