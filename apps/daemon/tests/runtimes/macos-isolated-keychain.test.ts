import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  MACOS_KEYCHAIN_DB_REL,
  MACOS_KEYCHAIN_MARKER_REL,
  MACOS_KEYCHAIN_PREFERENCES_REL,
  ensureMacOsIsolatedKeychain,
} from '../../src/runtimes/macos-isolated-keychain.js';
import {
  ensureSandboxRuntimeDirs,
  resolveSandboxRuntimeConfig,
} from '../../src/sandbox-mode.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const macTest = process.platform === 'darwin' ? test : test.skip;

describe('ensureMacOsIsolatedKeychain', () => {
  test('skips non-darwin, relative paths, and real host HOME', () => {
    const dir = makeTempDir('od-kc-ensure-skip-');
    const execSecurity = vi.fn();

    expect(
      ensureMacOsIsolatedKeychain(dir, { platform: 'linux', execSecurity }),
    ).toBe(false);
    expect(
      ensureMacOsIsolatedKeychain('relative/home', {
        platform: 'darwin',
        execSecurity,
      }),
    ).toBe(false);
    expect(
      ensureMacOsIsolatedKeychain(dir, {
        platform: 'darwin',
        hostHome: dir,
        execSecurity,
      }),
    ).toBe(false);
    expect(execSecurity).not.toHaveBeenCalled();
  });

  test('provisions isolated keychain once and unlocks on every call', () => {
    const dir = makeTempDir('od-kc-ensure-ok-');
    const isolatedHome = path.join(dir, 'agent-home');
    mkdirSync(isolatedHome, { recursive: true });
    const calls: string[][] = [];

    const execSecurity = (args: readonly string[]) => {
      calls.push([...args]);
      if (args[0] === 'create-keychain') {
        writeFileSync(args[args.length - 1]!, '');
      } else if (args[0] === 'default-keychain') {
        writeFileSync(path.join(isolatedHome, MACOS_KEYCHAIN_PREFERENCES_REL), '');
      }
    };

    expect(
      ensureMacOsIsolatedKeychain(isolatedHome, {
        platform: 'darwin',
        hostHome: '/Users/real-host',
        execSecurity,
      }),
    ).toBe(true);

    const kcPath = path.join(isolatedHome, MACOS_KEYCHAIN_DB_REL);
    const markerPath = path.join(isolatedHome, MACOS_KEYCHAIN_MARKER_REL);
    const markerPassword = readFileSync(markerPath, 'utf8').trim();
    expect(markerPassword).toMatch(/^[0-9a-f]{32}$/);
    expect(calls).toEqual([
      ['create-keychain', '-p', markerPassword, kcPath],
      ['set-keychain-settings', kcPath],
      ['default-keychain', '-d', 'user', '-s', kcPath],
      ['list-keychains', '-d', 'user', '-s', kcPath],
      ['unlock-keychain', '-p', markerPassword, kcPath],
    ]);

    calls.length = 0;
    expect(
      ensureMacOsIsolatedKeychain(isolatedHome, {
        platform: 'darwin',
        hostHome: '/Users/real-host',
        execSecurity,
      }),
    ).toBe(true);
    expect(calls).toEqual([['unlock-keychain', '-p', markerPassword, kcPath]]);
  });

  test('fails open when security throws', () => {
    const dir = makeTempDir('od-kc-ensure-fail-');
    const isolatedHome = path.join(dir, 'agent-home');
    mkdirSync(isolatedHome, { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(
      ensureMacOsIsolatedKeychain(isolatedHome, {
        platform: 'darwin',
        hostHome: '/Users/real-host',
        execSecurity: () => {
          throw new Error('security unavailable');
        },
      }),
    ).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('macOS native isolated keychain integration', () => {
  macTest(
    'ensureSandboxRuntimeDirs provisions an isolated keychain inside sandbox agent-home',
    () => {
      const dataDir = makeTempDir('od-kc-native-sandbox-');
      const config = resolveSandboxRuntimeConfig(true, dataDir);
      ensureSandboxRuntimeDirs(config);

      const res = spawnSync('/usr/bin/security', ['default-keychain', '-d', 'user'], {
        env: { ...process.env, HOME: config.roots.agentHomeDir },
        encoding: 'utf8',
      });
      expect(res.status).toBe(0);
      const resolved = JSON.parse(res.stdout.trim()) as string;
      expect(realpathSync(resolved)).toBe(
        realpathSync(path.join(config.roots.agentHomeDir, MACOS_KEYCHAIN_DB_REL)),
      );
      expect(resolved.startsWith(homedir() + '/Library/')).toBe(false);
    },
  );
});
