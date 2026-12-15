import { SqliteAgentStore } from '../../../../src/db/sqlite/agent-store/SqliteAgentStore';
import { SqliteChannelStore } from '../../../../src/db/sqlite/channel-store/SqliteChannelStore';
import { SqliteSessionStore } from '../../../../src/db/sqlite/session-store/SqliteSessionStore';
import { runChannelStoreContractSuite } from '../../channelStoreContractSuite';
import { createSqliteTestDatabase, type SqliteTestDatabase } from '../testDatabase';

describe('SqliteChannelStore (contract)', () => {
  let env: SqliteTestDatabase;

  beforeEach(async () => {
    env = await createSqliteTestDatabase();
  }, 120_000);

  afterEach(async () => {
    await env?.teardown();
  });

  runChannelStoreContractSuite({
    getAgentStore: () => new SqliteAgentStore(env.db),
    getChannelStore: () => new SqliteChannelStore(env.db),
    getSessionStore: () => new SqliteSessionStore(env.db),
    withTransaction: callback => env.db.transaction().execute(callback),
  });
});
