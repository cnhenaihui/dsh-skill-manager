/**
 * autocapture.test.js —— 自动捕获（有过工程来源才自动导入）的纯逻辑测试
 *
 * 只写临时目录；install / bind 用假 call 模拟，验证的是「发现什么、跳过什么、传什么参数、记什么日志」。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir, writeText } from './helpers.js';
import { createAutocapture, DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS } from '../lib/core/autocapture.js';

function skillDoc(name) {
  return `---\nname: ${name}\ndescription: ${name} skill for tests.\n---\n\n# ${name}\n`;
}

async function setup(label) {
  const root = await makeTempDir(label);
  const projectRoot = path.join(root, 'proj');
  const skillsDir = path.join(root, 'skills');
  const dataDir = path.join(root, 'data');
  await fs.mkdir(skillsDir, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  const upstream = path.join(projectRoot, '.agents', 'skills');
  const write = (name) => writeText(path.join(upstream, name, 'SKILL.md'), skillDoc(name));
  return { root, projectRoot, skillsDir, dataDir, upstream, write };
}

function binding(name, projectRoot, relPath, mode = 'auto') {
  return {
    id: `user-dsh::${name}`,
    sourceKey: 'user-dsh',
    name,
    installedPath: '',
    installedKind: 'bundle',
    upstream: { projectRoot, relPath, mode, label: 'proj' },
  };
}

const noopCall = async () => ({ status: 200, body: { ok: true } });

export default function register(t) {
  t('从已有绑定推导工程技能目录：去重 + 多数派模式', async () => {
    const s = await setup('auto-dirs');
    const store = {
      list: async () => [
        binding('alpha', s.projectRoot, '.agents/skills/alpha', 'watch'),
        binding('beta', s.projectRoot, '.agents/skills/beta', 'watch'),
        binding('gamma', s.projectRoot, '.agents/skills/gamma', 'sync'),
        binding('delta', s.projectRoot, '.dsh/skills/delta', 'auto'),
      ],
    };
    const engine = createAutocapture({ dataDir: s.dataDir, skillsDir: s.skillsDir, sourceStore: store, call: noopCall });
    const dirs = await engine.projectSkillDirs();
    assert.equal(dirs.length, 2);
    const agents = dirs.find((d) => d.relDir === '.agents/skills');
    assert.equal(agents.count, 3);
    assert.equal(agents.mode, 'watch');
    const dshDir = dirs.find((d) => d.relDir === '.dsh/skills');
    assert.equal(dshDir.mode, 'auto');
  });

  t('plan：区分新技能 / 已绑定 / 本地已有 / frontmatter 非法', async () => {
    const s = await setup('auto-plan');
    await s.write('alpha');
    await s.write('beta');
    await s.write('gamma');
    await writeText(path.join(s.upstream, 'bad', 'SKILL.md'), '# no frontmatter\n');
    await fs.mkdir(path.join(s.skillsDir, 'beta'), { recursive: true });
    const store = { list: async () => [binding('alpha', s.projectRoot, '.agents/skills/alpha')] };
    const engine = createAutocapture({ dataDir: s.dataDir, skillsDir: s.skillsDir, sourceStore: store, call: noopCall });
    const p = await engine.plan();
    assert.deepEqual(p.candidates.map((c) => c.name), ['gamma']);
    const reasons = new Map(p.skipped.map((x) => [x.name, x.reason]));
    assert.equal(reasons.get('alpha'), 'already-bound');
    assert.equal(reasons.get('beta'), 'exists');
    assert.equal(reasons.get('bad'), 'invalid');
  });

  t('run：只导入新技能、绑定沿用目录模式、日志落盘且二次幂等', async () => {
    const s = await setup('auto-run');
    await s.write('alpha');
    await s.write('beta');
    const calls = [];
    const call = async (name, body) => {
      calls.push({ name, body });
      if (name === 'install') {
        const base = path.posix.basename(body.relPath);
        await writeText(path.join(s.skillsDir, base, 'SKILL.md'), skillDoc(base));
        return { status: 200, body: { ok: true, installed: { fileCount: 2 } } };
      }
      return { status: 200, body: { ok: true } };
    };
    const store = { list: async () => [binding('alpha', s.projectRoot, '.agents/skills/alpha', 'sync')] };
    const engine = createAutocapture({ dataDir: s.dataDir, skillsDir: s.skillsDir, sourceStore: store, call });
    const result = await engine.run({ reason: 'test' });
    assert.deepEqual(result.imported.map((i) => i.name), ['beta']);
    assert.equal(result.imported[0].bound, true);
    assert.equal(result.failed.length, 0);
    const bindCall = calls.find((c) => c.name === 'bind');
    assert.equal(bindCall.body.sourceKey, 'user-dsh');
    assert.equal(bindCall.body.relPath, '.agents/skills/beta');
    assert.equal(bindCall.body.mode, 'sync');

    const state = await engine.raw();
    assert.ok(state.lastRunAt);
    assert.equal(state.log[0].action, 'imported');
    assert.equal(state.log[0].name, 'beta');

    const again = await engine.run({ reason: 'test' });
    assert.equal(again.imported.length, 0);
    assert.ok(again.skipped.some((x) => x.name === 'beta' && x.reason === 'exists'));
  });

  t('run：install 失败的候选记入 failed，不影响其它候选', async () => {
    const s = await setup('auto-fail');
    await s.write('alpha');
    await s.write('beta');
    const call = async (name, body) => {
      if (name === 'install' && path.posix.basename(body.relPath) === 'alpha') {
        return { status: 409, body: { ok: false, message: '用户级技能库里已有同名技能' } };
      }
      if (name === 'install') {
        await writeText(path.join(s.skillsDir, 'beta', 'SKILL.md'), skillDoc('beta'));
        return { status: 200, body: { ok: true, installed: { fileCount: 1 } } };
      }
      return { status: 200, body: { ok: true } };
    };
    const store = { list: async () => [] };
    const engine = createAutocapture({ dataDir: s.dataDir, skillsDir: s.skillsDir, sourceStore: store, call });
    // 没有绑定就推不出任何目录：先造一条绑定，但不指向 alpha（只用于提供目录）
    store.list = async () => [binding('gamma', s.projectRoot, '.agents/skills/gamma')];
    const result = await engine.run({ reason: 'test' });
    assert.deepEqual(result.imported.map((i) => i.name), ['beta']);
    assert.deepEqual(result.failed.map((i) => i.name), ['alpha']);
    assert.match(result.failed[0].message, /同名/);
    const state = await engine.raw();
    assert.ok(state.log.some((l) => l.action === 'failed' && l.name === 'alpha'));
  });

  t('配置读写：默认开启、间隔有下限', async () => {
    const s = await setup('auto-cfg');
    const engine = createAutocapture({
      dataDir: s.dataDir,
      skillsDir: s.skillsDir,
      sourceStore: { list: async () => [] },
      call: noopCall,
    });
    const initial = await engine.raw();
    assert.equal(initial.enabled, true);
    assert.equal(initial.intervalMs, DEFAULT_INTERVAL_MS);
    const off = await engine.save({ enabled: false, intervalMs: 5 });
    assert.equal(off.enabled, false);
    assert.equal(off.intervalMs, MIN_INTERVAL_MS);
    const back = await engine.raw();
    assert.equal(back.enabled, false);
  });
}
