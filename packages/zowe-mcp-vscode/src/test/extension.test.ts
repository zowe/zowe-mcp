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

/**
 * VS Code Extension Integration Tests
 *
 * These tests run inside a real VS Code instance to verify
 * that the extension activates and registers the MCP server correctly.
 */

import type { ExtensionToServerEvent } from '@zowe/mcp-server/dist/events.js';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { handleServerEvent } from '../event-handler';
import {
  buildServerConfig,
  pickConfigTarget,
  provideZoweMcpServerDefinitions,
  showNoConnectionsNotificationIfNeeded,
} from '../extension';
import { getDisplayName, getLog } from '../log';

/**
 * Finds the Zowe MCP extension from the installed extensions list.
 */
function findZoweMcpExtension(): vscode.Extension<unknown> | undefined {
  return vscode.extensions.all.find(
    ext => ext.id.includes('zowe-mcp-vscode') || ext.id.includes('zowe-mcp')
  );
}

/**
 * Create a stub vscode.WorkspaceConfiguration backed by an overrides map.
 * Keys not present in overrides fall through to defaultValue.
 * Pass a custom inspect function for tests that need to simulate persisted settings.
 */
function makeMockConfig(
  overrides: Record<string, unknown> = {},
  customInspect?: vscode.WorkspaceConfiguration['inspect']
): vscode.WorkspaceConfiguration {
  return {
    get: <T>(key: string, defaultValue?: T): T => {
      if (key in overrides) return overrides[key] as T;
      return defaultValue as T;
    },
    has: () => false,
    inspect: customInspect ?? (() => undefined),
    update: () => Promise.resolve(),
  };
}

/**
 * Monkey-patch vscode.workspace.getConfiguration to return config.
 * When assertSection is true (default), asserts the section is 'zoweMCP'.
 */
function installMockZoweMcpConfig(
  config: vscode.WorkspaceConfiguration,
  assertSection = true
): void {
  (
    vscode.workspace as {
      getConfiguration: (section: string) => vscode.WorkspaceConfiguration;
    }
  ).getConfiguration = (section: string) => {
    if (assertSection) assert.strictEqual(section, 'zoweMCP');
    return config;
  };
}

suite('Zowe MCP VS Code Extension', () => {
  test('Extension should be present', () => {
    const zoweMcp = findZoweMcpExtension();
    assert.ok(zoweMcp !== undefined, 'Zowe MCP extension should be installed');
  });

  test('Extension should activate', async () => {
    const zoweMcp = findZoweMcpExtension();

    if (zoweMcp) {
      await zoweMcp.activate();
      assert.ok(zoweMcp.isActive, 'Extension should be active after activation');
    }
  });

  suite('Output channel', () => {
    suiteSetup(async () => {
      const zoweMcp = findZoweMcpExtension();
      if (zoweMcp && !zoweMcp.isActive) {
        await zoweMcp.activate();
      }
    });

    test('Log output channel should be initialized after activation', () => {
      const log = getLog();
      assert.ok(log, 'getLog() should return a LogOutputChannel');
      const expectedName = getDisplayName();
      assert.strictEqual(
        log.name,
        expectedName,
        `Output channel should be named "${expectedName}"`
      );
    });

    test('Log output channel should support all log levels', () => {
      const log = getLog();
      // Verify the LogOutputChannel interface methods exist and are callable
      assert.strictEqual(typeof log.info, 'function', 'info() should be available');
      assert.strictEqual(typeof log.warn, 'function', 'warn() should be available');
      assert.strictEqual(typeof log.error, 'function', 'error() should be available');
      assert.strictEqual(typeof log.debug, 'function', 'debug() should be available');
      assert.strictEqual(typeof log.trace, 'function', 'trace() should be available');
    });

    test('Log output channel should accept messages without throwing', () => {
      const log = getLog();
      assert.doesNotThrow(() => {
        log.info('Integration test: info message');
        log.warn('Integration test: warn message');
        log.debug('Integration test: debug message');
      }, 'Writing to the log output channel should not throw');
    });

    test('SSH password requests log only connection details and send the stored password', async () => {
      const connection = { user: 'TESTUSER', host: 'target.invalid', port: 2222 };
      const password = 'test-only-password';
      const messages: unknown[][] = [];
      const log = {
        debug(...args: unknown[]) {
          messages.push(args);
        },
      } as vscode.LogOutputChannel;
      const context = {
        secrets: { get: () => Promise.resolve(password) },
      } as unknown as vscode.ExtensionContext;

      const reply = await new Promise<ExtensionToServerEvent>(resolve => {
        handleServerEvent(
          log,
          { type: 'request-password', data: connection, timestamp: Date.now() },
          { context, sendEventToServers: resolve }
        );
      });

      assert.strictEqual(reply.type, 'password');
      assert.deepStrictEqual(reply.data, { ...connection, password });
      assert.deepStrictEqual(messages, [
        ['SSH password requested: user=TESTUSER host=target.invalid port=2222'],
        ['SSH password sending to server: user=TESTUSER host=target.invalid port=2222'],
      ]);
    });
  });

  suite('No-connections startup notification', () => {
    const originalGetConfiguration = vscode.workspace.getConfiguration.bind(vscode.workspace);
    const originalShowInformationMessage = vscode.window.showInformationMessage.bind(
      vscode.window
    );

    teardown(() => {
      (
        vscode.workspace as { getConfiguration: typeof originalGetConfiguration }
      ).getConfiguration = originalGetConfiguration;
      (
        vscode.window as {
          showInformationMessage: typeof originalShowInformationMessage;
        }
      ).showInformationMessage = originalShowInformationMessage;
    });

    test('Shows notification when native backend with no connections', async () => {
      const mockConfig = makeMockConfig({
        backend: 'native',
        nativeConnections: [],
        nativeSystems: [],
        mockDataDirectory: '',
      });
      installMockZoweMcpConfig(mockConfig);

      const showMessageArgs: [string, string][] = [];
      (
        vscode.window as {
          showInformationMessage: (
            message: string,
            ...items: string[]
          ) => Thenable<string | undefined>;
        }
      ).showInformationMessage = (message: string, ...items: string[]) => {
        showMessageArgs.push([message, items[0] ?? '']);
        return Promise.resolve(undefined);
      };

      showNoConnectionsNotificationIfNeeded();

      await new Promise(resolve => setTimeout(resolve, 0));

      assert.strictEqual(showMessageArgs.length, 1);
      assert.ok(
        showMessageArgs[0][0].includes('No connections are configured'),
        'Message should explain that no connections are configured'
      );
      assert.strictEqual(
        showMessageArgs[0][1],
        'Open Settings',
        'Should offer Open Settings button'
      );
    });

    test('Does not show notification when native connections are set', () => {
      const mockConfig = makeMockConfig({
        nativeConnections: ['user@host'],
        nativeSystems: [],
        mockDataDirectory: '',
      });
      installMockZoweMcpConfig(mockConfig, false);

      let showCalls = 0;
      (
        vscode.window as {
          showInformationMessage: (
            _message: string,
            ..._items: string[]
          ) => Thenable<string | undefined>;
        }
      ).showInformationMessage = () => {
        showCalls++;
        return Promise.resolve(undefined);
      };

      showNoConnectionsNotificationIfNeeded();

      assert.strictEqual(showCalls, 0, 'Should not show notification when connections are set');
    });

    test('Does not show notification when backend is mock', () => {
      const mockConfig = makeMockConfig({
        backend: 'mock',
        nativeConnections: [],
        nativeSystems: [],
        mockDataDirectory: '/path/to/mock',
      });
      installMockZoweMcpConfig(mockConfig, false);

      let showCalls = 0;
      (
        vscode.window as {
          showInformationMessage: (
            _message: string,
            ..._items: string[]
          ) => Thenable<string | undefined>;
        }
      ).showInformationMessage = () => {
        showCalls++;
        return Promise.resolve(undefined);
      };

      showNoConnectionsNotificationIfNeeded();

      assert.strictEqual(showCalls, 0, 'Should not show notification when backend is mock');
    });
  });

  suite('Fresh config server startup', () => {
    const originalGetConfiguration = vscode.workspace.getConfiguration.bind(vscode.workspace);

    suiteSetup(async () => {
      const zoweMcp = findZoweMcpExtension();
      if (zoweMcp && !zoweMcp.isActive) {
        await zoweMcp.activate();
      }
    });

    teardown(() => {
      (
        vscode.workspace as { getConfiguration: typeof originalGetConfiguration }
      ).getConfiguration = originalGetConfiguration;
    });

    test('With fresh config (backend=native default, no connections), server gets native backend and zero systems', async () => {
      const mockConfig = makeMockConfig({
        backend: 'native',
        nativeConnections: [],
        nativeSystems: [],
        mockDataDirectory: '',
      });
      installMockZoweMcpConfig(mockConfig);

      const zoweMcp = findZoweMcpExtension();
      assert.ok(zoweMcp, 'Extension should be present');
      const dummyContext = {
        extensionPath: zoweMcp.extensionPath,
      } as vscode.ExtensionContext;
      const serverModule = path.join(dummyContext.extensionPath, 'server', 'index.js');
      const log = getLog();
      assert.ok(log, 'Log should be initialized after activation');

      const serverConfig = await buildServerConfig(
        dummyContext,
        serverModule,
        '/tmp/discovery',
        'test-workspace-id',
        log
      );

      const args = serverConfig.args;
      assert.ok(args.includes('--native'), 'Fresh config should use native (SSH) backend');
      assert.ok(!args.includes('--mock'), 'Fresh config should not use mock mode');
      const systemFlagCount = args.filter((a: string) => a === '--system').length;
      assert.strictEqual(
        systemFlagCount,
        0,
        'Fresh config should pass zero systems (no --system args)'
      );
    });

    test('With backend=mock and mock dir set, server gets mock backend', async () => {
      const mockConfig = makeMockConfig(
        {
          backend: 'mock',
          nativeConnections: [],
          nativeSystems: [],
          mockDataDirectory: '/tmp/mock-data',
        },
        <T>(key: string) => {
          if (key === 'backend') {
            return { key: 'zoweMCP.backend', globalValue: 'mock' as unknown as T };
          }
          return undefined;
        }
      );
      installMockZoweMcpConfig(mockConfig);

      const zoweMcp = findZoweMcpExtension();
      assert.ok(zoweMcp, 'Extension should be present');
      const dummyContext = {
        extensionPath: zoweMcp.extensionPath,
      } as vscode.ExtensionContext;
      const serverModule = path.join(dummyContext.extensionPath, 'server', 'index.js');
      const log = getLog();
      assert.ok(log, 'Log should be initialized after activation');

      const serverConfig = await buildServerConfig(
        dummyContext,
        serverModule,
        '/tmp/discovery',
        'test-workspace-id',
        log
      );

      const args = serverConfig.args;
      assert.ok(args.includes('--mock'), 'Backend=mock should use mock mode');
      assert.ok(!args.includes('--native'), 'Backend=mock should not use native mode');
      const mockIdx = args.indexOf('--mock');
      assert.strictEqual(
        args[mockIdx + 1],
        '/tmp/mock-data',
        'Mock dir should be passed after --mock'
      );
    });
  });

  suite('Registered commands', () => {
    suiteSetup(async () => {
      const zoweMcp = findZoweMcpExtension();
      if (zoweMcp && !zoweMcp.isActive) {
        await zoweMcp.activate();
      }
    });

    test('Exposes Zowe MCP palette commands', async () => {
      const all = await vscode.commands.getCommands(true);
      for (const id of [
        'zowe-mcp.initMockData',
        'zowe-mcp.clearStoredPassword',
        'zowe-mcp.resetAllSettingsAndState',
      ]) {
        assert.ok(all.includes(id), `Command ${id} should be registered after activation`);
      }
    });
  });

  suite('Bundled MCP server', () => {
    test('server/index.js exists under extension path', () => {
      const zoweMcp = findZoweMcpExtension();
      assert.ok(zoweMcp, 'Zowe MCP extension should be installed');
      const indexJs = path.join(zoweMcp.extensionPath, 'server', 'index.js');
      assert.ok(fs.existsSync(indexJs), `Bundled server entry missing: ${indexJs}`);
    });
  });

  suite('Zowe MCP settings', () => {
    test('zoweMCP configuration section is readable', () => {
      const cfg = vscode.workspace.getConfiguration('zoweMCP');
      const logLevel = cfg.get<string>('logLevel');
      assert.ok(
        logLevel !== undefined && logLevel !== null,
        'logLevel should have a default from package.json contribution'
      );
    });
  });

  suite('MCP server definitions (provider parity)', () => {
    suiteSetup(async () => {
      const zoweMcp = findZoweMcpExtension();
      if (zoweMcp && !zoweMcp.isActive) {
        await zoweMcp.activate();
      }
    });

    test('provideZoweMcpServerDefinitions matches single Zowe stdio definition', async () => {
      const zoweMcp = findZoweMcpExtension();
      assert.ok(zoweMcp, 'Zowe MCP extension should be installed');
      const dummyContext = {
        extensionPath: zoweMcp.extensionPath,
        globalStorageUri: vscode.Uri.file(path.join(zoweMcp.extensionPath, '.vscode-test-global')),
      } as vscode.ExtensionContext;
      const serverModule = path.join(zoweMcp.extensionPath, 'server', 'index.js');
      const log = getLog();
      assert.ok(log);
      const defs = await provideZoweMcpServerDefinitions(
        dummyContext,
        serverModule,
        '/tmp/discovery',
        'test-workspace-id',
        log
      );
      assert.strictEqual(defs.length, 1, 'Exactly one MCP server definition');
      const d = defs[0] as {
        command: string;
        args: string[];
        env: Record<string, string>;
      };
      const direct = await buildServerConfig(
        dummyContext,
        serverModule,
        '/tmp/discovery',
        'test-workspace-id',
        log
      );
      assert.deepStrictEqual(
        { command: d.command, args: d.args, env: d.env },
        {
          command: direct.command,
          args: direct.args,
          env: direct.env,
        },
        'MCP definition should match buildServerConfig output'
      );
    });
  });

  suite('buildServerConfig with real workspace settings', function (this: Mocha.Suite) {
    this.timeout(10000); // Real settings writes can exceed Mocha's 2s default on slow CI runners.
    let previousZowexConnections: string[] | undefined;

    suiteSetup(async () => {
      const zoweMcp = findZoweMcpExtension();
      if (zoweMcp && !zoweMcp.isActive) {
        await zoweMcp.activate();
      }
      const cfg = vscode.workspace.getConfiguration('zoweMCP');
      previousZowexConnections = cfg.get<string[]>('zowexConnections');
      await cfg.update(
        'zowexConnections',
        ['zowemcp-test-user@127.0.0.1'],
        vscode.ConfigurationTarget.Global
      );
    });

    suiteTeardown(async () => {
      const cfg = vscode.workspace.getConfiguration('zoweMCP');
      await cfg.update(
        'zowexConnections',
        previousZowexConnections,
        vscode.ConfigurationTarget.Global
      );
    });

    test('includes configured zowex connection in server args', async () => {
      const zoweMcp = findZoweMcpExtension();
      assert.ok(zoweMcp);
      const dummyContext = {
        extensionPath: zoweMcp.extensionPath,
        globalStorageUri: vscode.Uri.file(path.join(zoweMcp.extensionPath, '.vscode-test-global')),
      } as vscode.ExtensionContext;
      const serverModule = path.join(zoweMcp.extensionPath, 'server', 'index.js');
      const log = getLog();
      assert.ok(log);
      const serverConfig = await buildServerConfig(
        dummyContext,
        serverModule,
        '/tmp/discovery',
        'test-workspace-id',
        log
      );
      assert.ok(
        serverConfig.args.includes('zowemcp-test-user@127.0.0.1'),
        'args should include --system value from real settings'
      );
    });
  });

  suite('pickConfigTarget', () => {
    // workspaceFolders is a getter-only property on the vscode namespace, so a
    // plain assignment throws. Swap in a value descriptor and restore the
    // original accessor afterwards.
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      vscode.workspace,
      'workspaceFolders'
    );

    function setWorkspaceFolders(value: readonly vscode.WorkspaceFolder[] | undefined): void {
      Object.defineProperty(vscode.workspace, 'workspaceFolders', {
        value,
        configurable: true,
        enumerable: true,
      });
    }

    const originalFileDescriptor = Object.getOwnPropertyDescriptor(
      vscode.workspace,
      'workspaceFile'
    );
    const originalGetConfiguration = vscode.workspace.getConfiguration.bind(vscode.workspace);

    function setWorkspaceFile(value: vscode.Uri | undefined): void {
      Object.defineProperty(vscode.workspace, 'workspaceFile', {
        value,
        configurable: true,
        enumerable: true,
      });
    }

    function stubInspect(inspected: object): void {
      (
        vscode.workspace as { getConfiguration: typeof originalGetConfiguration }
      ).getConfiguration = ((section?: string) => {
        const real = originalGetConfiguration(section);
        return { ...real, get: real.get.bind(real), inspect: () => inspected };
      }) as typeof originalGetConfiguration;
    }

    setup(() => {
      // Start from a known "nothing open, no overrides" state.
      setWorkspaceFolders(undefined);
      setWorkspaceFile(undefined);
      stubInspect({});
    });

    teardown(() => {
      assert.ok(originalDescriptor, 'workspaceFolders descriptor should exist');
      Object.defineProperty(vscode.workspace, 'workspaceFolders', originalDescriptor);
      assert.ok(originalFileDescriptor, 'workspaceFile descriptor should exist');
      Object.defineProperty(vscode.workspace, 'workspaceFile', originalFileDescriptor);
      (
        vscode.workspace as { getConfiguration: typeof originalGetConfiguration }
      ).getConfiguration = originalGetConfiguration;
    });

    test('returns Workspace for a folderless .code-workspace', () => {
      setWorkspaceFolders([]);
      setWorkspaceFile(vscode.Uri.file('/tmp/empty.code-workspace'));

      const { target, scopeLabel } = pickConfigTarget();
      assert.strictEqual(target, vscode.ConfigurationTarget.Workspace);
      assert.strictEqual(scopeLabel, 'workspace settings');
    });

    test('respects an existing workspace-level value even without open folders', () => {
      stubInspect({ workspaceValue: '/old/mock' });

      const { target } = pickConfigTarget();
      assert.strictEqual(target, vscode.ConfigurationTarget.Workspace);
    });

    test('returns Workspace/"workspace settings" when a workspace is open', () => {
      setWorkspaceFolders([
        {
          uri: vscode.Uri.file('/tmp/some-workspace'),
          name: 'some-workspace',
          index: 0,
        },
      ]);

      const { target, scopeLabel } = pickConfigTarget();
      assert.strictEqual(target, vscode.ConfigurationTarget.Workspace);
      assert.strictEqual(scopeLabel, 'workspace settings');
    });

    test('returns Global/"user settings" when workspaceFolders is undefined', () => {
      setWorkspaceFolders(undefined);

      const { target, scopeLabel } = pickConfigTarget();
      assert.strictEqual(target, vscode.ConfigurationTarget.Global);
      assert.strictEqual(scopeLabel, 'user settings');
    });

    test('returns Global/"user settings" when workspaceFolders is an empty array', () => {
      setWorkspaceFolders([]);

      const { target, scopeLabel } = pickConfigTarget();
      assert.strictEqual(target, vscode.ConfigurationTarget.Global);
      assert.strictEqual(scopeLabel, 'user settings');
    });
  });

  suite('Command execution (cancel paths, no dialogs)', () => {
    suiteSetup(async () => {
      const zoweMcp = findZoweMcpExtension();
      if (zoweMcp && !zoweMcp.isActive) {
        await zoweMcp.activate();
      }
    });

    test('initMockData exits cleanly when folder dialog is cancelled', async () => {
      const original = vscode.window.showOpenDialog;
      vscode.window.showOpenDialog = () => Promise.resolve(undefined);
      try {
        await vscode.commands.executeCommand('zowe-mcp.initMockData');
      } finally {
        vscode.window.showOpenDialog = original;
      }
    });

    test('clearStoredPassword exits cleanly when input is cancelled', async () => {
      const originalInput = vscode.window.showInputBox;
      const originalPick = vscode.window.showQuickPick;
      vscode.window.showInputBox = () => Promise.resolve(undefined);
      vscode.window.showQuickPick = () => Promise.resolve(undefined);
      try {
        await vscode.commands.executeCommand('zowe-mcp.clearStoredPassword');
      } finally {
        vscode.window.showInputBox = originalInput;
        vscode.window.showQuickPick = originalPick;
      }
    });
  });

  suite('Extension manifest', () => {
    test('declares onStartupFinished activation', () => {
      const ext = vscode.extensions.getExtension('Zowe.zowe-mcp-vscode');
      assert.ok(ext, 'Extension Zowe.zowe-mcp-vscode should be resolvable');
      const pkg = ext.packageJSON as { activationEvents?: string[] };
      assert.ok(
        pkg.activationEvents?.includes('onStartupFinished'),
        'Should activate on startup finished'
      );
    });
  });
});
