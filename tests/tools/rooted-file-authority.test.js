import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RootedFileAuthority } from '@agent-core/tools-local';

test('bounded directory reads release their iterator after stopping early', {
  skip: process.platform !== 'linux'
}, async (t) => {
  const location = await mkdtemp(path.join(tmpdir(), 'agent-core-directory-limit-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  await Promise.all(Array.from({ length: 64 }, (_, index) =>
    writeFile(path.join(location, `file-${index}.txt`), '')));
  const root = RootedFileAuthority.adopt(location);
  const directory = await root.openDirectory('.');
  t.after(async () => { await directory.close(); root.close(); });
  const before = (await readdir('/proc/self/fd')).length;
  for (let attempt = 0; attempt < 12; attempt++) {
    const entries = await directory.entries(3);
    assert.equal(entries.length, 3);
    assert(entries.every(entry => entry.type === 'file'));
  }
  assert.equal((await readdir('/proc/self/fd')).length, before);
  assert.equal((await directory.entries()).length, 64);
  assert.deepEqual(await directory.entries(0), []);
  for (const maximum of [NaN, -1, 0.5, Infinity])
    await assert.rejects(directory.entries(maximum), /maximum/);
});

test(
  'derived roots inherit restrictions and own independent handles across generations',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-core-derived-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeFile(path.join(directory, 'source.txt'), 'original');
    const restrictions = ['private'];
    const root = RootedFileAuthority.adopt(directory, { additionalDeniedEntries: restrictions });
    restrictions.length = 0;
    const child = root.derive({ additionalDeniedEntries: ['more'] });
    const grandchild = child.derive({ additionalDeniedEntries: [] });
    t.after(() => {
      root.close();
      child.close();
      grandchild.close();
    });
    assert.deepEqual(child.identity, root.identity);
    for (const entry of ['.agent-core/state', 'nested/private/data', 'more/data'])
      assert.throws(() => grandchild.canonicalPath(entry), /reserved/);
    child.close();
    assert.throws(() => child.derive(), /released/);
    const sibling = root.derive();
    root.close();
    for (const authority of [sibling, grandchild]) {
      const file = await authority.openFile('source.txt');
      assert.equal((await file.readAll(100)).toString(), 'original');
      await file.close();
      authority.close();
    }
  }
);

test(
  'derivation rejects replaced and aliased roots without leaking partial descriptors',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const parent = await mkdtemp(path.join(tmpdir(), 'agent-core-replaced-'));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const directory = path.join(parent, 'workspace');
    const original = path.join(parent, 'original');
    await mkdir(directory);
    const root = RootedFileAuthority.adopt(directory);
    t.after(() => root.close());
    await rename(directory, original);
    await mkdir(directory);
    const before = (await readdir('/proc/self/fd')).length;
    for (let attempt = 0; attempt < 30; attempt++)
      assert.throws(() => root.derive(), /identity changed/);
    assert.equal((await readdir('/proc/self/fd')).length, before);
    await rm(directory, { recursive: true });
    await symlink(original, directory);
    assert.throws(() => root.derive(), /aliased/);
    await rm(directory);
    assert.throws(() => root.derive(), /ENOENT/);
  }
);

test('rooted file authorities fail closed when handle-relative confinement is unavailable', () => {
  if (process.platform === 'linux') return;
  assert.throws(() => RootedFileAuthority.adopt(process.cwd()), /unavailable/iu);
});

test(
  'rooted file authorities reject lexical escapes, reserved authority, aliases, links, mounts, and special files',
  { skip: process.platform !== 'linux' },
  async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'agent-core-root-capability-'));
    const outside = await mkdtemp(path.join(tmpdir(), 'agent-core-root-outside-'));
    await writeFile(path.join(rootPath, 'safe.txt'), 'safe\n');
    await writeFile(path.join(outside, 'secret.txt'), 'secret\n');
    await mkdir(path.join(rootPath, '.git'));
    await writeFile(path.join(rootPath, '.git', 'config'), 'authority\n');
    await mkdir(path.join(rootPath, 'nested'));
    await mkdir(path.join(rootPath, 'nested', '.git'));
    await writeFile(path.join(rootPath, 'nested', '.git', 'config'), 'nested authority\n');
    await symlink(path.join(outside, 'secret.txt'), path.join(rootPath, 'alias.txt'));
    await symlink(outside, path.join(rootPath, 'alias-dir'), 'dir');
    const rootAlias = path.join(path.dirname(rootPath), `${path.basename(rootPath)}-alias`);
    await symlink(rootPath, rootAlias, 'dir');
    await link(path.join(outside, 'secret.txt'), path.join(rootPath, 'hard.txt'));
    const fifo = spawnSync('mkfifo', [path.join(rootPath, 'pipe')]);
    assert.equal(fifo.status, 0, fifo.stderr?.toString());
    const root = RootedFileAuthority.adopt(rootPath);
    try {
      assert.throws(() => RootedFileAuthority.adopt(rootAlias), /aliased|directory/iu);
      for (const modelOutput of [
        '../secret',
        '/etc/passwd',
        'C:\\Windows\\win.ini',
        '\\\\server\\share\\secret',
        '\\\\?\\C:\\secret',
        'nested/../../secret'
      ]) {
        assert.throws(
          () => root.canonicalPath(modelOutput),
          /not allowed|escapes|Backslash/iu,
          modelOutput
        );
      }
      for (const modelOutput of ['.agent-core/state', '.agent-core-patch-forged-stage']) {
        assert.throws(() => root.canonicalPath(modelOutput), /reserved/iu, modelOutput);
      }
      assert.equal(root.canonicalPath('.git/config'), '.git/config');
      assert.equal(root.canonicalPath('nested/.git/config'), 'nested/.git/config');
      const applicationRoot = RootedFileAuthority.adopt(rootPath, {
        additionalDeniedEntries: ['.git']
      });
      try {
        assert.throws(() => applicationRoot.canonicalPath('.git/config'), /reserved/iu);
        assert.throws(() => applicationRoot.canonicalPath('nested/.git/config'), /reserved/iu);
      } finally {
        applicationRoot.close();
      }
      await assert.rejects(root.openFile('alias.txt'), /symbolic|alias/iu);
      await assert.rejects(root.openFile('alias-dir/secret.txt'), /aliased|directory/iu);
      await assert.rejects(root.openFile('hard.txt'), /multiply linked/iu);
      await assert.rejects(root.openFile('pipe'), /regular file/iu);

      const system = RootedFileAuthority.adopt('/');
      try {
        await assert.rejects(system.openFile('proc/cpuinfo'), /mount/iu);
      } finally {
        system.close();
      }
    } finally {
      root.close();
    }
  }
);

test(
  'an adopted root keeps its original physical authority after its path is replaced',
  { skip: process.platform !== 'linux' },
  async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'agent-core-root-replacement-'));
    const rootPath = path.join(parent, 'root');
    const movedPath = path.join(parent, 'root-original');
    await mkdir(rootPath);
    await writeFile(path.join(rootPath, 'value.txt'), 'original\n');
    const root = RootedFileAuthority.adopt(rootPath);
    const identity = root.identity;
    assert.equal(Object.isFrozen(identity), true);
    assert.equal(identity.canonicalPath, rootPath);
    await rename(rootPath, movedPath);
    await mkdir(rootPath);
    await writeFile(path.join(rootPath, 'value.txt'), 'replacement-secret\n');
    try {
      assert.equal(root.identity, identity);
      const replacement = RootedFileAuthority.adopt(rootPath);
      try {
        assert.notEqual(replacement.identity.inode, identity.inode);
      } finally {
        replacement.close();
      }
      const file = await root.openFile('value.txt');
      try {
        assert.equal((await file.readAll(100)).toString('utf8'), 'original\n');
      } finally {
        await file.close();
      }
    } finally {
      root.close();
    }
  }
);

test(
  'a hostile process cannot redirect an admitted read through a swapped parent',
  { skip: process.platform !== 'linux' },
  async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'agent-core-root-race-'));
    const outside = await mkdtemp(path.join(tmpdir(), 'agent-core-root-race-outside-'));
    await mkdir(path.join(rootPath, 'branch'));
    await writeFile(path.join(rootPath, 'branch', 'value.txt'), 'inside\n');
    await writeFile(path.join(outside, 'value.txt'), 'outside-secret\n');
    const fixture = path.resolve('tests/fixtures/hostile-path-swap.mjs');
    const child = spawn(process.execPath, [fixture, rootPath, outside], {
      stdio: ['ignore', 'pipe', 'inherit']
    });
    await new Promise((resolve, reject) => {
      child.stdout.once('data', resolve);
      child.once('error', reject);
      child.once('exit', (code) =>
        reject(new Error(`Hostile fixture exited early: ${String(code)}`))
      );
    });
    const root = RootedFileAuthority.adopt(rootPath);
    try {
      for (let attempt = 0; attempt < 500; attempt += 1) {
        try {
          const file = await root.openFile('branch/value.txt');
          try {
            assert.equal((await file.readAll(100)).toString('utf8'), 'inside\n');
          } finally {
            await file.close();
          }
        } catch (error) {
          assert.doesNotMatch(
            error instanceof Error ? error.message : String(error),
            /outside-secret/iu
          );
        }
      }
    } finally {
      root.close();
      child.kill('SIGKILL');
      await new Promise((resolve) => child.once('close', resolve));
    }
  }
);

test(
  'released rooted file authorities reject later authority use',
  { skip: process.platform !== 'linux' },
  async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'agent-core-root-release-'));
    await writeFile(path.join(rootPath, 'value.txt'), 'value\n');
    const root = RootedFileAuthority.adopt(rootPath);
    const file = await root.openFile('value.txt');
    const directory = await root.openDirectory('.');
    root.close();
    assert.throws(() => root.identity, /released/iu);
    assert.throws(() => root.canonicalPath('.'), /released/iu);
    await assert.rejects(root.openDirectory('.'), /released/iu);
    await assert.rejects(file.readAll(100), /released/iu);
    await assert.rejects(directory.entries(), /released/iu);
    await file.close();
    await directory.close();
  }
);

test('host tools share one target for sibling and absolute paths while default roots stay confined',
  { skip: process.platform !== 'linux' }, async (t) => {
    const { applyPatchTool, listDirectoryTool, readFilesTool } = await import('@agent-core/tools-local');
    const { invokeToolCall, textToolCall, jsonToolCall } = await import('../tool-call-helpers.js');
    const base = await mkdtemp(path.join(tmpdir(), 'host-tools-'));
    const root = path.join(base, 'project');
    const other = path.join(base, 'other');
    await mkdir(root);
    await mkdir(other);
    const restricted = RootedFileAuthority.adopt(root);
    const host = RootedFileAuthority.adopt(root, { allowHostPaths: true });
    t.after(async () => { restricted.close(); host.close(); await rm(base, { recursive: true, force: true }); });
    assert.throws(() => restricted.canonicalPath('../other'));
    assert.throws(() => restricted.canonicalPath(other));
    assert.equal(host.canonicalPath('../other'), other);
    assert.equal(host.canonicalPath(root), '.');
    assert.throws(() => host.canonicalPath('../other/.agent-core/key'));
    const directory = await host.commandDirectory('../other');
    await directory.close();
    const context = { policy: { allowedRisks: ['read', 'write'] }, services: { rootedFileAuthority: host } };
    const patch = textToolCall('apply_patch', '*** Begin Patch\n*** Add File: ../other/src/test.txt\n+outside\n*** End Patch');
    const applied = await invokeToolCall(patch, [applyPatchTool], context);
    assert.equal(applied.output.applicationStatus, 'applied', applied.summary);
    const listed = await invokeToolCall(jsonToolCall('list_directory', { path: '../other' }), [listDirectoryTool], context);
    assert.equal(listed.output.counts?.returned, 1, listed.summary);
    const file = path.join(other, 'src/test.txt');
    const read = await invokeToolCall(jsonToolCall('read_files', { files: [{ path: file }] }), [readFilesTool], context);
    assert.match(JSON.stringify(read.output), /outside/);
  });
