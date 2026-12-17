/*
 * This program and the accompanying materials are made available under the terms of the
 * Eclipse Public License v2.0 which accompanies this distribution, and is available at
 * https://www.eclipse.org/legal/epl-v20.html
 *
 * SPDX-License-Identifier: EPL-2.0
 *
 * Copyright Contributors to the Zowe Project.
 *
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fork, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantFileBaseFromSub } from '../src/persistence/tenant-connections-store.js';
import { resolveE2eServerPath } from './helpers/e2e-server-path.js';
import { getResultText } from './helpers/integration-test-utils.js';
import { signJwt } from './helpers/jwt-test-utils.js';
import { disposeMockZos, spawnMockZos } from './helpers/spawn-mock-zos.js';
import { generateTestKeyPair } from './helpers/ssh-test-keys.js';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test' };
const idp = createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(req.url === '/jwks' ? { keys: [jwk] } : { issuer }));
});
let issuer: string;
const seed = { id: 'base', host: 'shared.example.com' };
const startup = JSON.stringify({ connection: { profiles: [seed], default: seed.id } });
const clients: Client[] = [];
let dir: string;
let child: ChildProcess | undefined;
let stderr = '';

beforeAll(async () => {
  idp.listen(0, '127.0.0.1');
  await once(idp, 'listening');
  issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
});

afterAll(() => {
  idp.close();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zowe-http-tenant-'));
});

function writePluginFixtures(): string[] {
  for (const name of ['explicit', 'discovered']) {
    writeFileSync(
      join(dir, `${name}-tools.yaml`),
      `
plugin: ${name}
profiles:
  connection:
    name: connection
    toolListName: ${name}List
    toolSetName: ${name}Set
    toolAddProfileName: ${name}Add
    toolRemoveProfileName: ${name}Remove
    required: true
    fields:
      - name: host
        required: true
tools:
  - toolName: ${name}Check
    zoweCommand: test check
    descriptions:
      optimized: Check the selected connection
    resourceEffectLevel: read
`
    );
    writeFileSync(join(dir, `${name}.json`), startup);
  }
  return [
    '--cli-plugin-yaml',
    join(dir, 'explicit-tools.yaml'),
    '--cli-plugin-connection-file',
    join(dir, 'explicit.json'),
    '--cli-plugins-dir',
    dir,
    '--cli-plugin-enable',
    'discovered',
    '--cli-plugin-configuration',
    `discovered=${join(dir, 'discovered.json')}`,
  ];
}

async function stopServer(): Promise<void> {
  await Promise.all(clients.splice(0).map(client => client.close()));
  if (child?.kill()) await once(child, 'exit');
  child = undefined;
}

afterEach(async () => {
  await stopServer();
  rmSync(dir, { recursive: true, force: true });
});

async function startJwtServer(
  storeDir: string,
  serverArgs: string[],
  env: Record<string, string> = {}
): Promise<URL> {
  const args = ['--http', '--http-host', '127.0.0.1', '--port', '0', ...serverArgs];
  child = fork(resolveE2eServerPath(), args, {
    silent: true,
    env: {
      ...process.env,
      ...env,
      MCP_DISCOVERY_DIR: '',
      ZOWE_MCP_LOG_LEVEL: 'info',
      ZOWE_MCP_JWT_ISSUER: issuer,
      ZOWE_MCP_JWKS_URI: `${issuer}/jwks`,
      ZOWE_MCP_JWT_AUDIENCE: '',
      ZOWE_MCP_TENANT_STORE_DIR: storeDir,
      ZOWE_MCP_TENANT_STORE_KEY: env.ZOWE_MCP_TENANT_STORE_KEY ?? '01'.repeat(32),
      ZOWE_MCP_ZOWE_BIN: join(dir, 'unused-test-cli'),
    },
  });
  stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return vi.waitFor(
    () => {
      const port = /listening on 127\.0\.0\.1:(\d+)/.exec(stderr)?.[1];
      if (!port) throw new Error(`Server did not start: ${stderr}`);
      return new URL(`http://127.0.0.1:${port}/mcp`);
    },
    { timeout: 15000 }
  );
}

async function connect(url: URL, sub: string, jobCard?: string): Promise<Client> {
  const jwt = signJwt(
    { iss: issuer, sub, exp: Math.floor(Date.now() / 1000) + 300 },
    privateKey,
    'test'
  );
  const client = new Client(
    { name: 'jwt-tenant-test', version: '1' },
    jobCard ? { capabilities: { elicitation: { form: {} } } } : undefined
  );
  if (jobCard) {
    client.setRequestHandler(ElicitRequestSchema, () => ({
      action: 'accept',
      content: { jobCard },
    }));
  }
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${jwt}` } },
    })
  );
  return client;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, string> = {}
): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).not.toBe(true);
  return getResultText(result);
}

async function list(client: Client, plugin: string): Promise<unknown[]> {
  const text = await call(client, `${plugin}List`);
  return (JSON.parse(text) as { profiles: unknown[] }).profiles;
}

describe('CLI plugin profile persistence', () => {
  let pluginArgs: string[];
  beforeEach(() => {
    pluginArgs = writePluginFixtures();
  });

  it('isolates edits by JWT subject and plugin across sessions without changing either startup file', async () => {
    const url = await startJwtServer(dir, pluginArgs);
    const alice = await connect(url, 'alice');
    const second = await connect(url, 'alice');
    const { tools } = await alice.listTools();
    expect(tools.find(tool => tool.name === 'explicitAdd')?.description).toContain('tenant store');
    const addition = { profileId: 'private', host: 'alice.example.com' };
    await call(alice, 'explicitAdd', addition);
    await call(alice, 'discoveredRemove', { profileId: seed.id });
    expect(await list(second, 'explicit')).toEqual([
      { ...seed, active: true },
      { id: addition.profileId, host: addition.host, active: false },
    ]);
    expect(await list(second, 'discovered')).toEqual([]);

    await stopServer();
    const restarted = await startJwtServer(dir, pluginArgs);
    const resumed = await connect(restarted, 'alice');
    expect(await list(resumed, 'explicit')).toEqual([
      { ...seed, active: false },
      { id: addition.profileId, host: addition.host, active: true },
    ]);
    expect(await list(resumed, 'discovered')).toEqual([]);
    const stored = readFileSync(join(dir, `${tenantFileBaseFromSub('alice')}.json`));
    expect(stored.subarray(0, 8).toString()).toBe('ZMTENC1\n');

    const bob = await connect(restarted, 'bob');
    for (const plugin of ['explicit', 'discovered']) {
      expect(await list(bob, plugin)).toEqual([{ ...seed, active: true }]);
      expect(readFileSync(join(dir, `${plugin}.json`), 'utf8')).toBe(startup);
    }
  });

  it('refreshes before each edit, selection and command without switching another window’s target', async () => {
    const url = await startJwtServer(dir, pluginArgs);
    const first = await connect(url, 'alice');
    const second = await connect(url, 'alice');
    await call(first, 'explicitAdd', { profileId: 'one', host: 'one.example' });
    await call(second, 'explicitAdd', { profileId: 'two', host: 'two.example' });
    await call(first, 'explicitSet', { connectionId: 'two' });
    await call(second, 'explicitSet', { connectionId: 'one' });
    expect(await list(first, 'explicit')).toEqual([
      { ...seed, active: false },
      { id: 'one', host: 'one.example', active: false },
      { id: 'two', host: 'two.example', active: true },
    ]);
    await call(second, 'explicitRemove', { profileId: 'two' });
    const result = await first.callTool({ name: 'explicitCheck', arguments: {} });
    expect(result.isError).toBe(true);
    expect(getResultText(result)).toContain('No active connection profile');
    await call(second, 'explicitAdd', { profileId: 'three', host: 'three.example' });
    await call(first, 'explicitRemove', { profileId: 'three' });
    expect(await list(second, 'explicit')).toEqual([
      { ...seed, active: false },
      { id: 'one', host: 'one.example', active: false },
    ]);
  });

  it('disables only the affected tenant’s edits, preserves unreadable data and recovers on reconnect', async () => {
    const path = join(dir, `${tenantFileBaseFromSub('alice')}.json`);
    const damaged = '{"systems":["private-value';
    const url = await startJwtServer(dir, [
      '--native',
      '--system',
      'USER@bootstrap.example',
      ...pluginArgs,
    ]);
    const original = await connect(url, 'alice');
    await call(original, 'addZosConnection', { connectionSpec: 'USER@earlier.example' });
    writeFileSync(path, damaged);
    const alice = await connect(url, 'alice');
    expect(alice.getInstructions()).toContain('Saved settings could not be loaded');
    const context = await call(alice, 'getContext');
    expect(context).toContain('Contact the server operator');
    expect(context).toContain('bootstrap.example');
    expect(context).not.toContain('earlier.example');
    expect(context).not.toContain(dir);
    expect(context).not.toContain('private-value');
    expect(stderr).toContain('Tenant store operation failed');
    expect(stderr).not.toContain('private-value');
    expect(await list(alice, 'explicit')).toEqual([{ ...seed, active: true }]);
    const edits = [
      'addZosConnection',
      'removeZosConnection',
      'explicitAdd',
      'explicitRemove',
      'discoveredAdd',
      'discoveredRemove',
    ];
    const tools = (await alice.listTools()).tools.map(t => t.name);
    for (const name of edits) expect(tools).not.toContain(name);
    const bob = await connect(url, 'bob');
    expect(bob.getInstructions()).not.toContain('Saved settings could not be loaded');
    const otherTools = (await bob.listTools()).tools.map(t => t.name);
    expect(otherTools).toEqual(expect.arrayContaining(edits));
    await call(bob, 'explicitRemove', { profileId: seed.id });
    expect(readFileSync(path, 'utf8')).toBe(damaged);

    writeFileSync(path, JSON.stringify({ systems: ['USER@restored.example'] }));
    const recovered = await connect(url, 'alice');
    const restored = await call(recovered, 'getContext');
    expect(restored).toContain('restored.example');
    expect(restored).not.toContain('earlier.example');
    await call(recovered, 'explicitRemove', { profileId: seed.id });
    expect(await list(recovered, 'explicit')).toEqual([]);
  });

  it('reports an incorrect key without overwriting the encrypted file', async () => {
    const client = await connect(await startJwtServer(dir, pluginArgs), 'alice');
    await call(client, 'explicitRemove', { profileId: seed.id });
    await stopServer();
    const path = join(dir, `${tenantFileBaseFromSub('alice')}.json`);
    const original = readFileSync(path);
    const wrongKey = await startJwtServer(dir, pluginArgs, {
      ZOWE_MCP_TENANT_STORE_KEY: '02'.repeat(32),
    });
    const degraded = await connect(wrongKey, 'alice');
    expect(await call(degraded, 'getContext')).toContain(
      'Connection and profile edits are disabled'
    );
    expect((await degraded.listTools()).tools.map(t => t.name)).not.toContain('explicitAdd');
    expect(stderr).toContain('"operation":"decrypt"');
    expect(readFileSync(path)).toEqual(original);
  });

  it('returns a safe error if the store becomes unreadable during a session', async () => {
    const client = await connect(await startJwtServer(dir, ['--native', ...pluginArgs]), 'alice');
    const path = join(dir, `${tenantFileBaseFromSub('alice')}.json`);
    writeFileSync(path, 'not-json-private');
    for (const name of [
      'explicitList',
      'explicitRemove',
      'addZosConnection',
      'removeZosConnection',
    ]) {
      const result = await client.callTool({
        name,
        arguments: { profileId: seed.id, connectionSpec: 'USER@new.example' },
      });
      expect(result.isError).toBe(true);
      expect(getResultText(result)).toContain('Contact the server operator');
      expect(getResultText(result)).not.toContain('not-json-private');
    }
    expect(readFileSync(path, 'utf8')).toBe('not-json-private');
  });

  it('omits add/remove but keeps list/set when JWT sessions have no tenant store', async () => {
    const client = await connect(await startJwtServer('', pluginArgs), 'alice');
    const names = (await client.listTools()).tools.map(tool => tool.name);
    for (const plugin of ['explicit', 'discovered']) {
      expect(names).toContain(`${plugin}List`);
      expect(names).toContain(`${plugin}Set`);
      expect(names).not.toContain(`${plugin}Add`);
      expect(names).not.toContain(`${plugin}Remove`);
      expect(await list(client, plugin)).toEqual([{ ...seed, active: true }]);
    }
  });

  it('keeps local stdio profile edits in the configured file', async () => {
    const client = new Client({ name: 'stdio-profile-test', version: '1' });
    clients.push(client);
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolveE2eServerPath(), '--stdio', ...pluginArgs],
        stderr: 'pipe',
      })
    );
    await call(client, 'explicitRemove', { profileId: seed.id });
    const file = JSON.parse(readFileSync(join(dir, 'explicit.json'), 'utf8')) as unknown;
    expect(file).toEqual({
      connection: { profiles: [] },
    });
  });
});

it('keeps an elicited job card in the requesting HTTP session and warns when it cannot be saved', async () => {
  const mock = await spawnMockZos();
  try {
    const path = join(dir, `${tenantFileBaseFromSub('alice')}.json`);
    writeFileSync(path, '{truncated');
    const system = `USER1@${mock.sshHost}:${mock.sshPort}`;
    const home = join(mock.mockDir, '_ssh', 'client');
    const url = await startJwtServer(
      dir,
      ['--native', '--system', system, '--capability-tier', 'full'],
      {
        HOME: home,
        USERPROFILE: home,
        ZOWE_MCP_PASSWORD_USER1_127_0_0_1: 'password',
      }
    );
    const alice = await connect(url, 'alice', '//TESTJOB JOB (ACCT),TEST');
    await call(alice, 'setSystem', { system });
    const submit = () =>
      alice.callTool({ name: 'submitJob', arguments: { lines: ['//STEP EXEC PGM=IEFBR14'] } });
    const result = await submit();
    expect(result.isError).not.toBe(true);
    expect(getResultText(result)).toContain('available only in this session');
    const reused = await submit();
    expect(reused.isError).not.toBe(true);
    expect(getResultText(reused)).not.toContain('could not be saved');
    expect(readFileSync(path, 'utf8')).toBe('{truncated');
  } finally {
    await stopServer();
    await disposeMockZos(mock);
  }
});

describe('native SSH credentials', () => {
  // setSystem resolves credentials without opening an SSH connection.
  const system = 'USER1@mainframe.example';
  const keyArgs = ['--native', '--system', system];

  function writeKeyFixture(): Record<string, string> {
    const sshDir = join(dir, '.ssh');
    mkdirSync(sshDir);
    const key = join(sshDir, 'id_ed25519');
    writeFileSync(key, generateTestKeyPair().private, { mode: 0o600 });
    return {
      HOME: dir,
      USERPROFILE: dir,
      ZOWE_MCP_DISABLE_SSH_KEY: '0',
      ZOWE_MCP_PRIVATE_KEY_USER1_MAINFRAME_EXAMPLE: key,
      ZOWE_MCP_PRIVATE_KEY_USER2_ADDED_EXAMPLE: '',
      ZOWE_MCP_PASSWORD_USER1_MAINFRAME_EXAMPLE: '',
      ZOWE_MCP_PASSWORD_USER2_ADDED_EXAMPLE: '',
      ZOWE_MCP_CREDENTIALS: '',
      ZOWE_MCP_VAULT_ADDR: '',
    };
  }

  async function setSystemError(client: Client, spec: string): Promise<string> {
    const result = await client.callTool({ name: 'setSystem', arguments: { system: spec } });
    expect(result.isError).toBe(true);
    return getResultText(result);
  }

  it('ignores an explicit operator key without a tenant store and still accepts passwords', async () => {
    const args = [...keyArgs, '--system', 'USER3@password.example'];
    const url = await startJwtServer('', args, {
      ...writeKeyFixture(),
      ZOWE_MCP_PASSWORD_USER3_PASSWORD_EXAMPLE: 'test-password',
    });
    const client = await connect(url, 'alice');
    expect(await setSystemError(client, system)).toMatch(/password/i);
    await call(client, 'setSystem', { system: 'USER3@password.example' });
  });

  it('ignores default keys for tenant-added systems as well as pinned keys for startup systems', async () => {
    const url = await startJwtServer(dir, keyArgs, writeKeyFixture());
    const client = await connect(url, 'alice');
    const added = 'USER2@added.example';
    await call(client, 'addZosConnection', { connectionSpec: added });
    expect(await setSystemError(client, added)).toMatch(/password/i);
    expect(await setSystemError(client, system)).toMatch(/password/i);
  });

  it('still resolves SSH keys over stdio even with JWT environment variables set', async () => {
    const client = new Client({ name: 'stdio-key-test', version: '1' });
    clients.push(client);
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolveE2eServerPath(), '--stdio', ...keyArgs],
        env: {
          ...writeKeyFixture(),
          ZOWE_MCP_JWT_ISSUER: issuer,
          ZOWE_MCP_JWKS_URI: `${issuer}/jwks`,
        },
        stderr: 'pipe',
      })
    );
    const selected = await call(client, 'setSystem', { system });
    expect(JSON.parse(selected) as unknown).toMatchObject({
      userId: 'USER1',
      activeSystem: 'mainframe.example',
    });
  });
});
