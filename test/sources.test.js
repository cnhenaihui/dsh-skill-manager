/**
 * sources.test.js —— 工程源绑定：状态机穷举 + 绑定存储
 *
 * 状态机是纯函数，所以这里把它能出现的每种组合都点一遍：
 * 这条链子一旦判断错，界面就会在「该提醒时不提醒」或者「把本地改动悄悄覆盖掉」。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  STATUS,
  bindingId,
  createSourceStore,
  emptyState,
  evaluateStatus,
  normalizeState,
  planFileChanges,
} from '../lib/core/sources.js';
import { makeTempDir } from './helpers.js';

/** 基线内容指纹 'B'；'A'/'C' 代表两侧各自改动后的新内容 */
const BASELINE = 'B';

function makeBinding(overrides = {}) {
  return {
    sourceKey: 'user-dsh',
    name: 'alpha',
    installedPath: path.join('C:', 'skills', 'alpha'),
    installedKind: 'bundle',
    upstream: { projectRoot: path.join('C:', 'proj'), relPath: 'skills/alpha', mode: 'sync', label: 'proj' },
    baseline: {
      contentHash: BASELINE,
      upstreamHash: BASELINE,
      revisionId: BASELINE,
      gitCommit: 'c0ffee',
      gitBranch: 'main',
      skillVersion: '1.0.0',
      syncedAt: 1,
    },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeBindInput(overrides = {}) {
  return {
    sourceKey: 'user-dsh',
    name: 'alpha',
    installedPath: path.join('C:', 'skills', 'alpha'),
    installedKind: 'bundle',
    upstream: { projectRoot: path.join('C:', 'proj'), relPath: 'skills/alpha', mode: 'sync', label: 'proj' },
    localHash: BASELINE,
    upstreamHash: BASELINE,
    git: { commit: 'c0ffee', branch: 'main' },
    skillVersion: '1.0.0',
    ...overrides,
  };
}

export default function register(t) {
  t('状态机：两侧都等于基线 → 已同步，不建议同步', () => {
    const verdict = evaluateStatus(makeBinding(), { upstreamHash: BASELINE, localHash: BASELINE });
    assert.equal(verdict.status, STATUS.SYNCED);
    assert.equal(verdict.canSync, false);
    assert.equal(verdict.localChanged, false);
    assert.equal(verdict.upstreamChanged, false);
  });

  t('状态机：只有上游变 → 上游有更新，可一键同步', () => {
    const verdict = evaluateStatus(makeBinding(), { upstreamHash: 'A', localHash: BASELINE });
    assert.equal(verdict.status, STATUS.UPSTREAM_CHANGED);
    assert.equal(verdict.canSync, true);
    assert.equal(verdict.upstreamChanged, true);
    assert.equal(verdict.localChanged, false);
  });

  t('状态机：只有本地变 → 本地改过（同步会覆盖，因此必须先告知）', () => {
    const verdict = evaluateStatus(makeBinding(), { upstreamHash: BASELINE, localHash: 'C' });
    assert.equal(verdict.status, STATUS.LOCAL_CHANGED);
    assert.equal(verdict.canSync, true);
    assert.match(verdict.hint, /覆盖/);
  });

  t('状态机：两边都变且内容不同 → 冲突', () => {
    const verdict = evaluateStatus(makeBinding(), { upstreamHash: 'A', localHash: 'C' });
    assert.equal(verdict.status, STATUS.CONFLICT);
    assert.equal(verdict.localChanged, true);
    assert.equal(verdict.upstreamChanged, true);
  });

  t('状态机：两边都变但内容相同 → 仍算已同步，只刷新基线', () => {
    const verdict = evaluateStatus(makeBinding(), { upstreamHash: 'A', localHash: 'A' });
    assert.equal(verdict.status, STATUS.SYNCED);
    assert.equal(verdict.canSync, true);
  });

  t('状态机：上游目录消失 → 上游不见了，不可同步', () => {
    const verdict = evaluateStatus(makeBinding(), { upstreamExists: false, localHash: BASELINE });
    assert.equal(verdict.status, STATUS.MISSING_UPSTREAM);
    assert.equal(verdict.canSync, false);
  });

  t('状态机：本地技能消失 → 本地缺失', () => {
    const verdict = evaluateStatus(makeBinding(), { installedExists: false, upstreamHash: 'A' });
    assert.equal(verdict.status, STATUS.MISSING_INSTALLED);
    assert.equal(verdict.canSync, false);
  });

  t('状态机：检查出错 → error，且绝不建议同步', () => {
    const verdict = evaluateStatus(makeBinding(), { error: 'EACCES: permission denied' });
    assert.equal(verdict.status, STATUS.ERROR);
    assert.equal(verdict.canSync, false);
    assert.match(verdict.hint, /出错/);
  });

  t('状态机：没有基线（老数据）时把上游视为有更新', () => {
    const binding = makeBinding({ baseline: { contentHash: null, syncedAt: 0 } });
    const verdict = evaluateStatus(binding, { upstreamHash: 'A', localHash: 'A' });
    assert.equal(verdict.status, STATUS.UPSTREAM_CHANGED);
    assert.equal(verdict.canSync, true);
  });

  t('同步计划：逐文件给出 added / changed / removed 与字节差', () => {
    const local = {
      totalBytes: 30,
      files: [
        { path: 'SKILL.md', bytes: 20, sha256: 'old' },
        { path: 'references/legacy.md', bytes: 10, sha256: 'legacy' },
      ],
    };
    const upstream = {
      totalBytes: 45,
      files: [
        { path: 'SKILL.md', bytes: 25, sha256: 'new' },
        { path: 'references/cached.md', bytes: 20, sha256: 'fresh' },
      ],
    };
    const plan = planFileChanges(local, upstream);
    assert.equal(plan.identical, false);
    assert.deepEqual(plan.summary, { added: 1, changed: 1, removed: 1 });
    const byPath = Object.fromEntries(plan.files.map((f) => [f.path, f.status]));
    assert.equal(byPath['SKILL.md'], 'changed');
    assert.equal(byPath['references/cached.md'], 'added');
    assert.equal(byPath['references/legacy.md'], 'removed');
    assert.equal(plan.bytesDelta, 15);
  });

  t('同步计划：两侧完全一致时 identical=true', () => {
    const manifest = { totalBytes: 20, files: [{ path: 'SKILL.md', bytes: 20, sha256: 'same' }] };
    const plan = planFileChanges(manifest, manifest);
    assert.equal(plan.identical, true);
    assert.equal(plan.summary.added + plan.summary.changed + plan.summary.removed, 0);
  });

  t('绑定存储：bind 校验必填、落盘、重开可读回', async () => {
    const dir = await makeTempDir('sources-store');
    const store = createSourceStore({ dataDir: dir });

    await assert.rejects(() => store.bind({}), /需要 sourceKey 与 name/);
    await assert.rejects(() => store.bind(makeBindInput({ upstream: null })), /upstream/);
    await assert.rejects(() => store.bind(makeBindInput({ installedPath: '' })), /installedPath/);

    const created = await store.bind(makeBindInput());
    assert.equal(created.id, bindingId('user-dsh', 'alpha'));
    assert.equal(created.upstream.mode, 'sync', '显式传 sync 时保持 sync');
    assert.equal(created.baseline.contentHash, BASELINE);

    const raw = JSON.parse(await fs.readFile(path.join(dir, 'sources.json'), 'utf8'));
    assert.equal(raw.version, 1);
    assert.ok(raw.bindings[created.id], 'sources.json 里应有这条绑定');

    // 新进程/重启：从磁盘读回
    const reopened = createSourceStore({ dataDir: dir });
    const list = await reopened.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'alpha');
    assert.equal(list[0].upstream.relPath, 'skills/alpha');
  });

  t('绑定存储：重复绑定被拒，解除后不可再解除', async () => {
    const dir = await makeTempDir('sources-dupe');
    const store = createSourceStore({ dataDir: dir });
    const created = await store.bind(makeBindInput());
    await assert.rejects(() => store.bind(makeBindInput()), /已绑定/);
    await store.unbind(created.id);
    assert.equal(await store.get(created.id), null);
    await assert.rejects(() => store.unbind(created.id), /没有绑定/);
  });

  t('绑定存储：recordSync 推进基线（内容 + git + 版本号）', async () => {
    const dir = await makeTempDir('sources-sync');
    const store = createSourceStore({ dataDir: dir });
    const created = await store.bind(makeBindInput());
    const updated = await store.recordSync(created.id, {
      contentHash: 'NEW',
      upstreamHash: 'NEW',
      revisionId: 'NEW',
      git: { commit: 'd15ea5e', branch: 'release/1.2' },
      skillVersion: '1.3.0',
    });
    assert.equal(updated.baseline.contentHash, 'NEW');
    assert.equal(updated.baseline.revisionId, 'NEW');
    assert.equal(updated.baseline.gitCommit, 'd15ea5e');
    assert.equal(updated.baseline.gitBranch, 'release/1.2');
    assert.equal(updated.baseline.skillVersion, '1.3.0');
    assert.ok(updated.baseline.syncedAt > 0);

    // 推进基线之后，同一个上游内容就是「已同步」
    const verdict = evaluateStatus(updated, { upstreamHash: 'NEW', localHash: 'NEW' });
    assert.equal(verdict.status, STATUS.SYNCED);
  });

  t('绑定存储：rebind 只换工程位置，不动基线', async () => {
    const dir = await makeTempDir('sources-rebind');
    const store = createSourceStore({ dataDir: dir });
    const created = await store.bind(makeBindInput());
    const moved = await store.rebind(created.id, {
      upstream: { projectRoot: path.join('D:', 'work', 'emp-platform'), relPath: 'tools/skills/alpha', mode: 'watch' },
    });
    assert.equal(moved.upstream.projectRoot, path.join('D:', 'work', 'emp-platform'));
    assert.equal(moved.upstream.relPath, 'tools/skills/alpha');
    assert.equal(moved.upstream.mode, 'watch');
    assert.equal(moved.baseline.contentHash, BASELINE);
  });

  t('绑定存储：不传模式时默认自动同步', async () => {
    const dir = await makeTempDir('sources-default-mode');
    const store = createSourceStore({ dataDir: dir });
    const input = makeBindInput();
    delete input.upstream.mode;
    assert.equal((await store.bind(input)).upstream.mode, 'auto');
  });

  t('绑定存储：sources.json 损坏或版本不符时退空，不影响其它能力', async () => {
    const dir = await makeTempDir('sources-corrupt');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'sources.json'), '{"version":99,"bindings":{"x":{}}}', 'utf8');
    const store = createSourceStore({ dataDir: dir });
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(normalizeState(null), emptyState());
    assert.deepEqual(normalizeState({ version: 1, bindings: { bad: { name: 'only-name' } } }).bindings, {});
  });

  t('三种同步模式与跟随断开状态都已定义', async () => {
    const { BINDING_MODES, STATUS_LABEL, STATUS_HINT } = await import('../lib/core/sources.js');
    assert.deepEqual([...BINDING_MODES], ['sync', 'auto', 'watch']);
    assert.equal(STATUS.LINK_BROKEN, 'link-broken');
    assert.ok(STATUS_LABEL[STATUS.LINK_BROKEN].length > 0);
    assert.ok(STATUS_HINT[STATUS.LINK_BROKEN].length > 0);
  });
}
