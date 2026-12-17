/**
 * upstream.js —— 「工程侧技能源」的发现与指纹
 *
 * 解决什么：
 *   接手的项目工程自带技能包，随工程版本一起迭代。技能一旦被**复制**进
 *   ~/.dsh/skills，DSH 侧就冻结在复制那一刻的版本；工程 git pull 之后没有任何东西
 *   会告诉用户"你手上这份已经落后了"。
 *
 * 本模块只做两件不发散的事：
 *   1. 在一个工程目录里**找到技能包**（不假设固定路径——每个工程放的地方都不一样）；
 *   2. 给出可比较的指纹（内容 manifest 由 core/hash.js 提供）与能读到的 git 版本。
 *
 * 它不写任何东西、不碰 DSH 安装目录：落盘同步在 routes.js 里通过
 * revisions 的 capture/restore 完成（这样可以免费获得自动备份与回滚）。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { buildManifest } from './hash.js';
import { parseSkillDocument } from './frontmatter.js';
import { exists, readText } from './fsx.js';

/**
 * 深挖时跳过的目录名。
 * 比 scan.js 的忽略清单多一批构建产物：工程里 `dist/`、`node_modules/` 里的
 * SKILL.md 是依赖自带的，不是本工程的技能包。
 */
const SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.idea',
  '.vscode',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.venv',
  'venv',
  'env',
  'vendor',
  '.pnpm-store',
  '.cache',
  '.next',
  '.nuxt',
  '.turbo',
  'tmp',
]);

/**
 * 允许进入的隐藏目录。
 * 工程级技能根恰好是 `./.dsh/skills` 与 `./.agents/skills` 这两种（官方 rank 100/200），
 * 所以不能一刀切跳过所有点目录。
 */
const ALLOWED_HIDDEN = new Set(['.dsh', '.agents']);

export const UPSTREAM_MAX_DEPTH = 6;
export const UPSTREAM_MAX_DIRS = 3000;

/** 统一成 posix 相对路径，便于跨平台比较与存进 sources.json */
export function toPosix(value) {
  return String(value).replace(/\\/g, '/');
}

/**
 * 把绑定里存的相对路径解析成绝对路径，并拒绝任何逃逸出工程根的值。
 * 这是 sources.json 的唯一写入口，必须在这里兜住 `../..` 之类的输入。
 */
export function resolveUpstreamPath(projectRoot, relPath) {
  const root = path.resolve(projectRoot);
  const segments = toPosix(relPath ?? '')
    .split('/')
    .filter((s) => s && s !== '.');
  if (segments.includes('..')) throw new Error(`上游相对路径不合法：${JSON.stringify(relPath)}`);
  const abs = path.resolve(root, ...segments);
  const rel = path.relative(root, abs);
  if (path.isAbsolute(rel) || rel.split(path.sep).includes('..')) {
    throw new Error(`上游相对路径逃逸：${JSON.stringify(relPath)}`);
  }
  return abs;
}

/**
 * 广度优先找出所有「技能目录」（含 SKILL.md 的目录）。
 *
 * 找到 SKILL.md 就**不再往下钻**：有些技能包在 `examples/` 里也放了 SKILL.md，
 * 那是示范而不是独立技能。
 *
 * @param {string} root 工程（或任一候选目录）绝对路径
 * @returns {Promise<{dirs:string[], truncated:boolean, visited:number}>}
 */
export async function walkSkillDirs(root, { maxDepth = UPSTREAM_MAX_DEPTH, maxDirs = UPSTREAM_MAX_DIRS } = {}) {
  const found = [];
  const queue = [{ dir: path.resolve(root), depth: 0 }];
  let visited = 0;
  let truncated = false;

  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    visited += 1;
    if (visited > maxDirs) {
      truncated = true;
      break;
    }

    if (await exists(path.join(dir, 'SKILL.md'))) {
      found.push(dir);
      continue;
    }
    if (depth >= maxDepth) continue;

    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const isDir = entry.isDirectory()
        || (entry.isSymbolicLink() && (await fs.stat(path.join(dir, entry.name)).then((s) => s.isDirectory()).catch(() => false)));
      if (!isDir) continue;
      const name = entry.name;
      if (name.startsWith('.') && !ALLOWED_HIDDEN.has(name)) continue;
      if (SKIP_DIRS.has(name)) continue;
      queue.push({ dir: path.join(dir, name), depth: depth + 1 });
    }
    // queue.shift() + 上面的 await 让这一轮是串行读取目录；用广度优先控制住宽度，
    // 在真实工程（几千个目录）上实测不会把启动卡住。
  }

  return { dirs: found, truncated, visited };
}

/**
 * 扫描一个工程，列出它自带的技能包。
 *
 * @param {{projectRoot:string, maxDepth?:number, maxDirs?:number}} params
 */
export async function discoverProject({ projectRoot, maxDepth, maxDirs } = {}) {
  if (typeof projectRoot !== 'string' || projectRoot.trim() === '') throw new Error('需要 projectRoot');
  const root = path.resolve(projectRoot);
  if (!(await exists(root))) {
    return { projectRoot: root, exists: false, skills: [], git: null, truncated: false, visited: 0 };
  }

  const walk = await walkSkillDirs(root, { maxDepth, maxDirs });
  const skills = [];
  for (const dir of walk.dirs) {
    const skillFile = path.join(dir, 'SKILL.md');
    // eslint-disable-next-line no-await-in-loop
    const content = await readText(skillFile, null);
    if (content === null) continue;
    let parsed;
    try {
      parsed = parseSkillDocument(content, { path: skillFile });
    } catch {
      continue;
    }
    if (!parsed?.ok) continue;
    const version = parsed.skill.metadata?.version;
    skills.push({
      name: parsed.skill.name,
      dirName: path.basename(dir),
      dir,
      relPath: toPosix(path.relative(root, dir)),
      description: parsed.skill.description ?? null,
      whenToUse: parsed.skill.whenToUse ?? null,
      version: version === undefined || version === null ? null : String(version),
    });
  }
  skills.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  return {
    projectRoot: root,
    exists: true,
    skills,
    git: await readGitVersion(root),
    truncated: walk.truncated,
    visited: walk.visited,
  };
}

/** `.git` 可能是目录，也可能是 worktree/submodule 的纯文本指针文件 */
async function resolveGitDir(root) {
  const candidate = path.join(root, '.git');
  let stat;
  try {
    stat = await fs.stat(candidate);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return candidate;
  const text = await readText(candidate, '');
  const match = /^gitdir:\s*(.+)$/m.exec(text ?? '');
  if (!match) return null;
  return path.resolve(root, match[1].trim());
}

/** ref 没出现在 .git/refs 下时，去 packed-refs 里找（clone 出来的仓几乎都是这种） */
async function readPackedRef(gitDir, ref) {
  const text = await readText(path.join(gitDir, 'packed-refs'), null);
  if (!text) return null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('^')) continue;
    const [sha, name] = trimmed.split(/\s+/);
    if (name === ref && /^[0-9a-f]{40}$/i.test(sha ?? '')) return sha.toLowerCase();
  }
  return null;
}

/**
 * 只读解析当前 git 版本，**不执行 git 命令**：
 *   - 调 git 需要子进程，插件运行在宿主进程里，起子进程会带来权限与卡顿问题；
 *   - 同步提示只需要「和上次相比变没变」，commit 与分支名足够。
 *
 * 读不到（不是 git 仓、或者 .git 结构异常）就返回 null，绑定仍然可用，
 * 只是提示语里不会出现 commit。
 *
 * @returns {Promise<null|{commit:string|null, shortCommit:string|null, branch:string|null, tag:string|null}>}
 */
export async function readGitVersion(root) {
  const gitDir = await resolveGitDir(root);
  if (!gitDir) return null;

  const head = (await readText(path.join(gitDir, 'HEAD'), '')).trim();
  if (!head) return null;

  let commit = null;
  let branch = null;
  let tag = null;

  if (head.startsWith('ref:')) {
    const ref = head.slice(4).trim();
    const refFile = path.join(gitDir, ...ref.split('/'));
    const direct = (await readText(refFile, '')).trim();
    commit = /^[0-9a-f]{40}$/i.test(direct) ? direct.toLowerCase() : await readPackedRef(gitDir, ref);
    if (ref.startsWith('refs/heads/')) branch = ref.slice('refs/heads/'.length);
    else if (ref.startsWith('refs/tags/')) tag = ref.slice('refs/tags/'.length);
  } else if (/^[0-9a-f]{40}$/i.test(head)) {
    // 分离头指针：只在 HEAD 里存着 commit
    commit = head.toLowerCase();
  }

  if (!commit) return { commit: null, shortCommit: null, branch, tag };
  return { commit, shortCommit: commit.slice(0, 7), branch, tag };
}

/** 上游目录的内容指纹（和修订历史用同一套 manifest 算法，因此可直接互相比对） */
export async function upstreamFingerprint(dir) {
  const manifest = await buildManifest(dir);
  return { sha256: manifest.sha256, totalBytes: manifest.totalBytes, fileCount: manifest.files.length, files: manifest.files };
}
