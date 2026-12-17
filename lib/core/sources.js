/**
 * sources.js —— 工程源绑定（upstream binding）
 *
 * 背景：技能从工程复制进 ~/.dsh/skills 之后，两边就各走各的了。这里把
 * 「这个装好的技能来自哪个工程的哪个目录」记下来，并给出一个**纯函数状态机**
 * 判断当前处于什么状态（要不要提醒、能不能一键同步）。
 *
 * 设计约束：
 *   - 绑定只是元数据，**不改变任何技能文件**；真正的同步在 routes.js 里
 *     通过 revisions 的 capture/restore 完成（顺带获得自动备份与可回滚）。
 *   - 状态机是纯函数（evaluateStatus），因此它可以被单测穷举，
 *     而不是把判断逻辑散在 UI 的 if/else 里。
 *   - 与 policy 的 state.json 分文件存放：sources.json 坏了不该拖累策略，
 *     反过来也一样。
 */

import path from 'node:path';
import { readJson, writeJsonAtomic } from './fsx.js';

export const STATE_VERSION = 1;
export const SOURCES_FILE = 'sources.json';

/**
 * 绑定模式：
 *   sync  复制安装后受控同步（默认）—— 检测漂移 + 一键拉平
 *   auto  复制安装 + 自动同步 —— 每次检查发现上游有新版本就自动拉平
 *         （同步前自动存一版本地历史，随时可回滚）
 *   watch 实时跟随 —— 本地技能目录换成一个指向工程的链接（Windows 用
 *         junction，不需要管理员权限），工程一改这里立刻生效；
 *         此时 DSH 里改技能就是改工程文件，同步按钮没有意义
 */
export const BINDING_MODES = Object.freeze(['sync', 'auto', 'watch']);

export const STATUS = Object.freeze({
  SYNCED: 'synced',
  UPSTREAM_CHANGED: 'upstream-changed',
  LOCAL_CHANGED: 'local-changed',
  CONFLICT: 'conflict',
  MISSING_UPSTREAM: 'missing-upstream',
  MISSING_INSTALLED: 'missing-installed',
  LINK_BROKEN: 'link-broken',
  ERROR: 'error',
});

export const STATUS_LABEL = Object.freeze({
  [STATUS.SYNCED]: '已同步',
  [STATUS.UPSTREAM_CHANGED]: '上游有更新',
  [STATUS.LOCAL_CHANGED]: '本地改过',
  [STATUS.CONFLICT]: '两边都改过',
  [STATUS.MISSING_UPSTREAM]: '上游不见了',
  [STATUS.MISSING_INSTALLED]: '本地缺失',
  [STATUS.LINK_BROKEN]: '跟随已断开',
  [STATUS.ERROR]: '检查失败',
});

/** 给界面直接用的一句话建议（避免 UI 里再翻译一次状态） */
export const STATUS_HINT = Object.freeze({
  [STATUS.SYNCED]: '工程侧与本地一致，不需要动作。',
  [STATUS.UPSTREAM_CHANGED]: '工程侧技能包已更新，可以一键同步（同步前会逐文件列出差异）。',
  [STATUS.LOCAL_CHANGED]: '你在本地改过这份技能，工程侧没动。同步会覆盖你的改动（旧内容会自动存进版本历史）。',
  [STATUS.CONFLICT]: '两边都改过。建议先看差异，再决定以哪边为准。',
  [STATUS.MISSING_UPSTREAM]: '工程里找不到这个技能目录了（被删除、改名，或工程换了位置）。',
  [STATUS.MISSING_INSTALLED]: '本地已安装的技能不见了，需要重新安装或用扩展功能恢复。',
  [STATUS.LINK_BROKEN]: '这个绑定是"实时跟随"模式，但本地技能已经不是指向工程的链接了。切回复制同步，或重新恢复跟随。',
  [STATUS.ERROR]: '检查过程中出错，展开可以看到具体原因。',
});

/** 绑定的唯一键与策略覆盖用同一套（sourceKey::name），因此两者可以互相对照 */
export function bindingId(sourceKey, name) {
  return `${sourceKey}::${name}`;
}

export function emptyState() {
  return { version: STATE_VERSION, bindings: {}, updatedAt: 0 };
}

function toPosixRel(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeBinding(id, value) {
  if (!value || typeof value !== 'object') return null;
  const { sourceKey, name, installedPath, installedKind, upstream, baseline } = value;
  if (typeof sourceKey !== 'string' || typeof name !== 'string') return null;
  if (typeof installedPath !== 'string' || installedPath === '') return null;
  if (!upstream || typeof upstream.projectRoot !== 'string' || typeof upstream.relPath !== 'string') return null;
  const mode = BINDING_MODES.includes(upstream.mode) ? upstream.mode : 'auto';
  const base = baseline && typeof baseline === 'object' ? baseline : {};
  const now = Date.now();
  return {
    sourceKey,
    name,
    installedPath,
    installedKind: installedKind === 'flat' ? 'flat' : 'bundle',
    upstream: {
      projectRoot: upstream.projectRoot,
      relPath: toPosixRel(upstream.relPath),
      mode,
      label: typeof upstream.label === 'string' && upstream.label !== '' ? upstream.label : path.basename(upstream.projectRoot),
    },
    baseline: {
      contentHash: typeof base.contentHash === 'string' ? base.contentHash : null,
      upstreamHash: typeof base.upstreamHash === 'string' ? base.upstreamHash : null,
      revisionId: typeof base.revisionId === 'string' ? base.revisionId : null,
      gitCommit: typeof base.gitCommit === 'string' ? base.gitCommit : null,
      gitBranch: typeof base.gitBranch === 'string' ? base.gitBranch : null,
      skillVersion: typeof base.skillVersion === 'string' ? base.skillVersion : null,
      syncedAt: Number.isFinite(base.syncedAt) ? base.syncedAt : now,
    },
    createdAt: Number.isFinite(value.createdAt) ? value.createdAt : now,
    updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : now,
  };
}

/** 版本不符整体退空：绑定表是附加能力，读不懂就当没绑定，绝不让它影响技能清单 */
export function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== STATE_VERSION) return emptyState();
  const bindings = {};
  for (const [id, value] of Object.entries(raw.bindings ?? {})) {
    const normalized = normalizeBinding(id, value);
    if (normalized) bindings[id] = normalized;
  }
  return {
    version: STATE_VERSION,
    bindings,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  };
}

/**
 * 漂移判定（纯函数）—— 状态机的全部逻辑都在这里。
 *
 * 判据只有三条：
 *   baseline.contentHash  上次「两侧一致」时的内容指纹
 *   localHash             本地已安装技能此刻的指纹
 *   upstreamHash          工程侧技能目录此刻的指纹
 *
 * 两边相对基线都没动 → 已同步；只有上游动 → 可更新；只有本地动 → 提醒；
 * 两边都动但内容恰好一样 → 仍然算已同步（最常见的"同时改了同一处"）；
 * 两边都动且不一样 → 冲突，必须人来看。
 *
 * @param {object} binding
 * @param {{upstreamHash?:string|null, localHash?:string|null, upstreamExists?:boolean, installedExists?:boolean, error?:string|null}} facts
 */
export function evaluateStatus(binding, facts = {}) {
  const {
    upstreamHash = null,
    localHash = null,
    upstreamExists = true,
    installedExists = true,
    error = null,
  } = facts;
  const baseline = binding?.baseline?.contentHash ?? null;

  if (error) {
    return {
      status: STATUS.ERROR,
      statusLabel: STATUS_LABEL[STATUS.ERROR],
      hint: STATUS_HINT[STATUS.ERROR],
      error,
      localChanged: null,
      upstreamChanged: null,
      canSync: false,
    };
  }
  if (!upstreamExists) {
    return {
      status: STATUS.MISSING_UPSTREAM,
      statusLabel: STATUS_LABEL[STATUS.MISSING_UPSTREAM],
      hint: STATUS_HINT[STATUS.MISSING_UPSTREAM],
      error: null,
      localChanged: baseline ? localHash !== baseline : null,
      upstreamChanged: null,
      canSync: false,
    };
  }
  if (!installedExists) {
    return {
      status: STATUS.MISSING_INSTALLED,
      statusLabel: STATUS_LABEL[STATUS.MISSING_INSTALLED],
      hint: STATUS_HINT[STATUS.MISSING_INSTALLED],
      error: null,
      localChanged: null,
      upstreamChanged: baseline ? upstreamHash !== baseline : null,
      canSync: false,
    };
  }

  // 没有基线（老数据/手工写入）时按"上游有内容即可同步"处理
  const localChanged = baseline ? localHash !== baseline : false;
  const upstreamChanged = baseline ? upstreamHash !== baseline : true;

  if (!upstreamChanged && !localChanged) {
    return {
      status: STATUS.SYNCED,
      statusLabel: STATUS_LABEL[STATUS.SYNCED],
      hint: STATUS_HINT[STATUS.SYNCED],
      error: null,
      localChanged: false,
      upstreamChanged: false,
      canSync: false,
    };
  }
  if (!upstreamChanged) {
    return {
      status: STATUS.LOCAL_CHANGED,
      statusLabel: STATUS_LABEL[STATUS.LOCAL_CHANGED],
      hint: STATUS_HINT[STATUS.LOCAL_CHANGED],
      error: null,
      localChanged: true,
      upstreamChanged: false,
      canSync: true,
    };
  }
  if (!localChanged) {
    return {
      status: STATUS.UPSTREAM_CHANGED,
      statusLabel: STATUS_LABEL[STATUS.UPSTREAM_CHANGED],
      hint: STATUS_HINT[STATUS.UPSTREAM_CHANGED],
      error: null,
      localChanged: false,
      upstreamChanged: true,
      canSync: true,
    };
  }
  if (localHash !== null && upstreamHash !== null && localHash === upstreamHash) {
    return {
      status: STATUS.SYNCED,
      statusLabel: STATUS_LABEL[STATUS.SYNCED],
      hint: '两边都动过，但内容一致；一次同步即可把基线更新到当前版本。',
      error: null,
      localChanged: true,
      upstreamChanged: true,
      canSync: true,
    };
  }
  return {
    status: STATUS.CONFLICT,
    statusLabel: STATUS_LABEL[STATUS.CONFLICT],
    hint: STATUS_HINT[STATUS.CONFLICT],
    error: null,
    localChanged: true,
    upstreamChanged: true,
    canSync: true,
  };
}

/**
 * 逐文件同步计划：上游相对本地多了什么、少了什么、改了哪些。
 * 用两侧 manifest 直接推，不读文件内容（详情/行级 diff 走 revisions.compare）。
 */
export function planFileChanges(localManifest, upstreamManifest) {
  const local = new Map((localManifest?.files ?? []).map((f) => [f.path, f]));
  const upstream = new Map((upstreamManifest?.files ?? []).map((f) => [f.path, f]));
  const files = [];
  for (const [relPath, file] of upstream) {
    const current = local.get(relPath);
    if (!current) files.push({ path: relPath, status: 'added', bytes: file.bytes });
    else if (current.sha256 !== file.sha256) {
      files.push({ path: relPath, status: 'changed', bytes: file.bytes, localBytes: current.bytes });
    }
  }
  for (const [relPath, file] of local) {
    if (!upstream.has(relPath)) files.push({ path: relPath, status: 'removed', bytes: 0, localBytes: file.bytes });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const summary = {
    added: files.filter((f) => f.status === 'added').length,
    changed: files.filter((f) => f.status === 'changed').length,
    removed: files.filter((f) => f.status === 'removed').length,
  };
  const bytesDelta =
    (upstreamManifest?.totalBytes ?? 0) - (localManifest?.totalBytes ?? 0);
  return { files, summary, identical: files.length === 0, bytesDelta };
}

/**
 * 绑定存储。<dataDir>/sources.json，原子写。
 */
export function createSourceStore({ dataDir }) {
  const file = path.join(dataDir, SOURCES_FILE);

  async function load() {
    return normalizeState(await readJson(file, null));
  }

  async function save(state) {
    const next = {
      version: STATE_VERSION,
      bindings: state.bindings,
      updatedAt: Date.now(),
    };
    await writeJsonAtomic(file, next);
    return next;
  }

  /** 按技能名排序列出全部绑定（不含哈希计算，纯读盘） */
  async function list() {
    const state = await load();
    return Object.entries(state.bindings)
      .map(([id, binding]) => ({ id, ...binding }))
      .sort((a, b) => (a.name === b.name ? (a.id < b.id ? -1 : 1) : a.name < b.name ? -1 : 1));
  }

  async function get(id) {
    const state = await load();
    const binding = state.bindings[id];
    return binding ? { id, ...binding } : null;
  }

  /**
   * 绑定一个「装好的技能」到「工程里的技能目录」。
   * 绑定时写入的基线取**本地现状**：这样绑定这个动作本身不改变任何东西，
   * 而如果工程侧内容已经比本地新，第一次 check 就会直接显示「上游有更新」。
   */
  async function bind(input) {
    const { sourceKey, name, installedPath, installedKind, upstream, localHash, upstreamHash, git, skillVersion } = input ?? {};
    if (typeof sourceKey !== 'string' || sourceKey === '' || typeof name !== 'string' || name === '') {
      throw codedError('bad-bind', '需要 sourceKey 与 name');
    }
    if (!upstream || typeof upstream.projectRoot !== 'string' || typeof upstream.relPath !== 'string') {
      throw codedError('bad-bind', '需要 upstream.projectRoot 与 upstream.relPath');
    }
    if (typeof installedPath !== 'string' || installedPath === '') {
      throw codedError('bad-bind', '需要 installedPath（本地已安装技能的位置）');
    }
    const mode = BINDING_MODES.includes(upstream.mode) ? upstream.mode : 'auto';
    const id = bindingId(sourceKey, name);
    const state = await load();
    if (state.bindings[id]) {
      throw codedError('already-bound', `技能「${name}」已绑定到工程源；先解除绑定再重新绑定`);
    }
    const now = Date.now();
    const binding = normalizeBinding(id, {
      sourceKey,
      name,
      installedPath,
      installedKind,
      upstream: {
        projectRoot: path.resolve(upstream.projectRoot),
        relPath: toPosixRel(upstream.relPath),
        mode,
        label: upstream.label,
      },
      baseline: {
        contentHash: localHash ?? null,
        upstreamHash: upstreamHash ?? null,
        revisionId: localHash ?? null,
        gitCommit: git?.commit ?? null,
        gitBranch: git?.branch ?? null,
        skillVersion: skillVersion ?? null,
        syncedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    });
    state.bindings[id] = binding;
    await save(state);
    return { id, ...binding };
  }

  /** 解除绑定：只删元数据，不动本地文件，也不删版本历史 */
  async function unbind(id) {
    const state = await load();
    if (!state.bindings[id]) throw codedError('not-bound', `没有绑定：${id}`);
    delete state.bindings[id];
    await save(state);
    return { id };
  }

  /** 同步完成后推进基线（contentHash 变成"两侧此时一致"的那个指纹） */
  async function recordSync(id, patch = {}) {
    const state = await load();
    const binding = state.bindings[id];
    if (!binding) throw codedError('not-bound', `没有绑定：${id}`);
    binding.baseline = {
      ...binding.baseline,
      contentHash: patch.contentHash ?? binding.baseline.contentHash,
      upstreamHash: patch.upstreamHash ?? binding.baseline.upstreamHash,
      revisionId: patch.revisionId ?? binding.baseline.revisionId,
      gitCommit: patch.git?.commit ?? binding.baseline.gitCommit,
      gitBranch: patch.git?.branch ?? binding.baseline.gitBranch,
      skillVersion: patch.skillVersion ?? binding.baseline.skillVersion,
      syncedAt: Date.now(),
    };
    binding.updatedAt = Date.now();
    state.bindings[id] = binding;
    await save(state);
    return { id, ...binding };
  }

  /** 换一个工程位置/模式，但保留基线内容（用于工程搬家、junction 改复制等） */
  async function rebind(id, patch = {}) {
    const state = await load();
    const binding = state.bindings[id];
    if (!binding) throw codedError('not-bound', `没有绑定：${id}`);
    if (patch.upstream) {
      binding.upstream = {
        ...binding.upstream,
        ...(typeof patch.upstream.projectRoot === 'string'
          ? { projectRoot: path.resolve(patch.upstream.projectRoot) }
          : {}),
        ...(typeof patch.upstream.relPath === 'string' ? { relPath: toPosixRel(patch.upstream.relPath) } : {}),
        ...(BINDING_MODES.includes(patch.upstream.mode) ? { mode: patch.upstream.mode } : {}),
        ...(typeof patch.upstream.label === 'string' ? { label: patch.upstream.label } : {}),
      };
    }
    binding.updatedAt = Date.now();
    state.bindings[id] = binding;
    await save(state);
    return { id, ...binding };
  }

  return { file, statePath: file, load, save, list, get, bind, unbind, recordSync, rebind };
}
