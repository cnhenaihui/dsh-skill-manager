/**
 * upstream.test.js —— 工程侧技能源：发现、git 版本、路径安全、指纹一致性
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import {
  discoverProject,
  readGitVersion,
  resolveUpstreamPath,
  upstreamFingerprint,
  walkSkillDirs,
} from '../lib/core/upstream.js';
import { buildManifest } from '../lib/core/hash.js';
import { makeTempDir, writeText } from './helpers.js';

const SKILL_MD = (name, extra = '') =>
  `---\nname: ${name}\ndescription: ${name} 的说明\n${extra}---\n\n# ${name}\n\n正文\n`;

export default function register(t) {
  t('discover：任意深度都能找到技能包，且跳过 node_modules / dist', async () => {
    const root = await makeTempDir('upstream-discover');
    await writeText(path.join(root, 'tools', 'skills', 'alpha', 'SKILL.md'), SKILL_MD('alpha', 'metadata:\n  version: 1.2.0\n'));
    await writeText(path.join(root, 'tools', 'skills', 'alpha', 'examples', 'SKILL.md'), SKILL_MD('nested-example'));
    await writeText(path.join(root, '.dsh', 'skills', 'beta', 'SKILL.md'), SKILL_MD('beta'));
    await writeText(path.join(root, 'node_modules', 'pkg', 'SKILL.md'), SKILL_MD('dep-skill'));
    await writeText(path.join(root, 'dist', 'SKILL.md'), SKILL_MD('built-skill'));

    const found = await discoverProject({ projectRoot: root });
    assert.equal(found.exists, true);
    const names = found.skills.map((s) => s.name).sort();
    // alpha 找到后不再下钻，因此 examples 里的 SKILL.md 不算独立技能
    assert.deepEqual(names, ['alpha', 'beta']);

    const alpha = found.skills.find((s) => s.name === 'alpha');
    assert.equal(alpha.relPath, 'tools/skills/alpha');
    assert.equal(alpha.version, '1.2.0');
    assert.equal(alpha.dirName, 'alpha');
    const beta = found.skills.find((s) => s.name === 'beta');
    assert.equal(beta.relPath, '.dsh/skills/beta', '点目录 .dsh 必须能被扫到');
    assert.equal(beta.version, null);
  });

  t('discover：目录不存在时返回 exists:false 而不是抛错', async () => {
    const missing = path.join(await makeTempDir('upstream-missing'), 'not-there');
    const found = await discoverProject({ projectRoot: missing });
    assert.equal(found.exists, false);
    assert.deepEqual(found.skills, []);
    await assert.rejects(() => discoverProject({}), /projectRoot/);
  });

  t('walkSkillDirs：返回找到的目录本身，供绑定记录相对路径', async () => {
    const root = await makeTempDir('upstream-walk');
    await writeText(path.join(root, 'a', 'SKILL.md'), SKILL_MD('a'));
    await writeText(path.join(root, 'b', 'c', 'SKILL.md'), SKILL_MD('c'));
    const walk = await walkSkillDirs(root);
    assert.equal(walk.dirs.length, 2);
    assert.equal(walk.truncated, false);
    assert.ok(walk.visited >= 4);
  });

  t('git：从 .git/HEAD + refs 读出分支与 commit', async () => {
    const root = await makeTempDir('upstream-git');
    const commit = 'a'.repeat(40);
    await writeText(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeText(path.join(root, '.git', 'refs', 'heads', 'main'), `${commit}\n`);
    const version = await readGitVersion(root);
    assert.equal(version.commit, commit);
    assert.equal(version.branch, 'main');
    assert.equal(version.shortCommit, 'aaaaaaa');
    assert.equal(version.tag, null);
  });

  t('git：packed-refs 里的分支也能读（clone 出来的仓基本都是这种）', async () => {
    const root = await makeTempDir('upstream-git-packed');
    const commit = 'b'.repeat(40);
    await writeText(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/dev\n');
    await writeText(
      path.join(root, '.git', 'packed-refs'),
      `# pack-refs with: peeled fully-peeled sorted\n${commit} refs/heads/dev\n`,
    );
    const version = await readGitVersion(root);
    assert.equal(version.commit, commit);
    assert.equal(version.branch, 'dev');
  });

  t('git：.git 是文件（worktree / submodule）时按 gitdir 指针走', async () => {
    const root = await makeTempDir('upstream-git-file');
    const realGit = path.join(root, 'real-git-dir');
    const commit = 'c'.repeat(40);
    await writeText(path.join(realGit, 'HEAD'), `${commit}\n`);
    await writeText(path.join(root, '.git'), `gitdir: ${realGit}\n`);
    const version = await readGitVersion(root);
    assert.equal(version.commit, commit);
    assert.equal(version.shortCommit, 'ccccccc');
    assert.equal(version.branch, null, '分离头指针没有分支名');
  });

  t('git：不是仓库时返回 null（绑定照常可用，只是不显示 commit）', async () => {
    const root = await makeTempDir('upstream-no-git');
    assert.equal(await readGitVersion(root), null);
  });

  t('路径：相对路径安全解析，拒绝逃逸出工程根', () => {
    const root = path.resolve('C:', 'proj');
    assert.equal(resolveUpstreamPath(root, 'skills/alpha'), path.join(root, 'skills', 'alpha'));
    assert.equal(resolveUpstreamPath(root, '.dsh\\skills\\beta'), path.join(root, '.dsh', 'skills', 'beta'));
    assert.equal(resolveUpstreamPath(root, './tools//skills/alpha/'), path.join(root, 'tools', 'skills', 'alpha'));
    assert.throws(() => resolveUpstreamPath(root, '../evil'), /不合法|逃逸/);
    assert.throws(() => resolveUpstreamPath(root, 'skills/../../evil'), /不合法|逃逸/);
    assert.throws(() => resolveUpstreamPath(root, '..'), /不合法|逃逸/);
  });

  t('指纹：与版本历史的 manifest 算法完全一致（因此两边哈希可以直接比）', async () => {
    const root = await makeTempDir('upstream-fp');
    await writeText(path.join(root, 'SKILL.md'), SKILL_MD('fp'));
    await writeText(path.join(root, 'references', 'note.md'), 'note\n');
    const fp = await upstreamFingerprint(root);
    const manifest = await buildManifest(root);
    assert.equal(fp.sha256, manifest.sha256);
    assert.equal(fp.fileCount, 2);
    assert.equal(fp.totalBytes, manifest.totalBytes);

    // 改一个字节就换指纹：这是"上游有更新"能被检测到的根本原因
    await writeText(path.join(root, 'references', 'note.md'), 'note!\n');
    const after = await upstreamFingerprint(root);
    assert.notEqual(after.sha256, fp.sha256);
  });
}
