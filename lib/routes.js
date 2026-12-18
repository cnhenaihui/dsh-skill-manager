/**
 * routes.js —— 宿主 HTTP 路由（客户端设置页的唯一数据通道）
 *
 * 为什么走 `ctx.connection.fetch.register` 而不是自己开 webServer 路由：
 *   1. 该注册表在 Connection 的**鉴权栅栏之内**（受信 Host/Origin + 浏览器 cookie），
 *      自己挂 webServer 是无鉴权裸路由；
 *   2. 路由键是**精确 pathname**（`/api/xxx` 全路径），不会与 dsh-client-connection 拥有的
 *      `/api` 前缀 RPC 通道冲突（往 `/api` 挂前缀路由会恒定 401，这是生态里的真实事故）。
 *
 * 处理器全部是 `(request) => Promise<Response>`，且由 createHandlers 独立构造，
 * 因此可以在 Node 里用假 Request 直接单测，不需要跑起宿主（见 test/host.test.js）。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { managedRoots } from './core/roots.js';
import { inventory, groupByName, listBundleFiles } from './core/scan.js';
import {
  exportFromDisk,
  exportFromRevision,
  mergePackages,
  readPackage,
  planImport,
  applyImport,
} from './core/pack.js';
import { buildManifest } from './core/hash.js';
import { POLICY_IDS, FOLLOW_FILE, describePolicy } from './core/policy.js';
import { parseSkillDocument } from './core/frontmatter.js';
import { exists } from './core/fsx.js';
import { createAutocapture } from './core/autocapture.js';
import {
  UPSTREAM_MAX_DIRS,
  UPSTREAM_MAX_DEPTH,
  discoverProject,
  readGitVersion,
  resolveUpstreamPath,
  toPosix,
  upstreamFingerprint,
} from './core/upstream.js';
import {
  STATUS,
  STATUS_HINT,
  bindingId,
  createSourceStore,
  evaluateStatus,
  planFileChanges,
} from './core/sources.js';

export const ROUTE_PREFIX = '/api/skill-manager.';

export const ROUTES = Object.freeze({
  ping: `${ROUTE_PREFIX}ping`,
  list: `${ROUTE_PREFIX}list`,
  detail: `${ROUTE_PREFIX}detail`,
  policy: `${ROUTE_PREFIX}policy`,
  revisions: `${ROUTE_PREFIX}revisions`,
  capture: `${ROUTE_PREFIX}capture`,
  annotate: `${ROUTE_PREFIX}annotate`,
  restore: `${ROUTE_PREFIX}restore`,
  compare: `${ROUTE_PREFIX}compare`,
  export: `${ROUTE_PREFIX}export`,
  import: `${ROUTE_PREFIX}import`,
  baseline: `${ROUTE_PREFIX}baseline`,
  status: `${ROUTE_PREFIX}status`,
  layout: `${ROUTE_PREFIX}layout`,
  // 0.5.0 工程源绑定：工程里的技能包随工程版本走，这里记住"装好的这份来自哪里"
  sources: `${ROUTE_PREFIX}sources`,
  discover: `${ROUTE_PREFIX}discover`,
  bind: `${ROUTE_PREFIX}bind`,
  unbind: `${ROUTE_PREFIX}unbind`,
  check: `${ROUTE_PREFIX}check`,
  planUpdate: `${ROUTE_PREFIX}plan-update`,
  update: `${ROUTE_PREFIX}update`,
  // 0.6.1 从工程直接导入：工程里的技能本地没有时，一步装进来再绑定
  install: `${ROUTE_PREFIX}install`,
  // 0.6.0 自动跟随：把本地技能换成指向工程的链接（实时），或切回复制同步
  follow: `${ROUTE_PREFIX}follow`,
  unfollow: `${ROUTE_PREFIX}unfollow`,
  // 0.11.0 自动捕获：对已有工程来源的技能目录自动发现新技能并导入 ~/.dsh/skills
  autocapture: `${ROUTE_PREFIX}autocapture`,
  autocaptureSave: `${ROUTE_PREFIX}autocapture-save`,
  autocaptureRun: `${ROUTE_PREFIX}autocapture-run`,
});

const json = (value, init = {}) => Response.json(value, { headers: { 'cache-control': 'no-store' }, ...init });
const badRequest = (message, extra = {}) => json({ error: 'bad-request', message, ...extra }, { status: 400 });
const notFound = (message) => json({ error: 'not-found', message }, { status: 404 });
const serverError = (error) => json({ error: 'server-error', message: error?.message ?? String(error) }, { status: 500 });

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

/**
 * @param {object} deps
 * @param {string} deps.dataDir
 * @param {object} deps.policy   createPolicyStore 的返回值
 * @param {object} deps.store    createRevisionStore 的返回值
 * @param {Function} deps.rootsOf () => 可管理根列表
 * @param {object} [deps.overlay] registerOverlay 的返回值（用于展示覆盖生效情况）
 * @param {Function} [deps.officialCatalog] async () => ctx.skills.snapshot()
 * @param {Function} [deps.onPolicyChanged]
 */
export function createHandlers(deps) {
  const {
    dataDir,
    policy,
    store,
    rootsOf,
    rootsFor = () => rootsOf(),
    overlay = null,
    officialCatalog = async () => null,
    onPolicyChanged = () => {},
    version = '0.5.0',
  } = deps;

  // 工程源绑定表（0.5.0）：附加能力。装配方没传就自建一份，这样宿主注入与
  // 单测直接构造 createHandlers 都成立；构造本身不写盘，只有真正 bind 时才落文件。
  const sourceStore = deps.sources ?? createSourceStore({ dataDir });

  // 0.7.0：所有导入/同步一律落用户级 ~/.dsh/skills（官方 provider 默认扫描的用户技能根）。
  // 之前的实现取「最高优先级受管根」：当工作目录是一个带 .dsh/skills 的工程时，技能会被导进
  // 项目级目录，换个目录开会话就看不到了。技能必须装进用户库，才能对所有会话生效。
  const skillsDir = path.resolve(deps.skillsDir ?? path.join(path.dirname(path.resolve(dataDir)), 'skills'));
  const inSkillsDir = (target) => {
    if (typeof target !== 'string' || target === '') return false;
    const rel = path.relative(skillsDir, path.resolve(target));
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  const skillsRoot = () => {
    const root = rootsOf().find((r) => path.resolve(r.dir) === skillsDir);
    if (!root) throw new Error(`宿主没有注册用户级技能根：${skillsDir}`);
    return root;
  };

  /** 全量扫描 + 贴上插件侧策略/版本统计 */
  async function scan() {
    const roots = rootsOf();
    const inv = await inventory({ roots });
    const grouped = groupByName(inv.skills);
    const skills = [];
    for (const skill of inv.skills) {
      // eslint-disable-next-line no-await-in-loop
      const { policy: policyId } = await policy.get(skill.sourceKey, skill.name);
      // eslint-disable-next-line no-await-in-loop
      const revisions = await store.list(skill.sourceKey, skill.name);
      const group = grouped.get(skill.name) ?? [];
      const index = group.findIndex((s) => s.path === skill.path);
      skills.push({
        ...skill,
        policyId,
        policyLabel: describePolicy(policyId),
        followFile: policyId === FOLLOW_FILE,
        filePolicyId: skill.policyId,
        revisionCount: revisions.length,
        lastRevisionAt: revisions[0]?.at ?? null,
        lastRevisionTag: revisions[0]?.tag ?? null,
        shadowed: index > 0,
        shadowedBy: index > 0 ? group[0]?.path ?? null : null,
      });
    }
    const rootInfo = [];
    for (const root of roots) {
      // eslint-disable-next-line no-await-in-loop
      rootInfo.push({
        key: root.key,
        label: root.label,
        rank: root.rank,
        dir: root.dir,
        managed: root.managed !== false,
        exists: await exists(root.dir),
      });
    }
    return { scannedAt: inv.scannedAt, roots: rootInfo, skills, invalid: inv.invalid, warnings: inv.warnings };
  }

  async function targetOf(sourceKey, name) {
    const entry = (await policy.overrides()).find((e) => e.sourceKey === sourceKey && e.name === name);
    if (entry?.path) return entry.path;
    if (entry?.dir) return entry.dir;
    const inv = await scan();
    const skill = inv.skills.find((s) => s.sourceKey === sourceKey && s.name === name);
    if (!skill) return null;
    return skill.kind === 'flat' ? skill.path : skill.dir;
  }

  /** 当前磁盘内容 vs 最后一次修订 */
  async function currentManifest(sourceKey, name) {
    const target = await targetOf(sourceKey, name);
    if (!target) return null;
    const manifest = await buildManifest(target);
    const head = await store.head(sourceKey, name);
    return {
      sha256: manifest.sha256,
      totalBytes: manifest.totalBytes,
      fileCount: manifest.files.length,
      headRevision: head?.contentHash ?? null,
      matchesHead: head ? head.contentHash === manifest.sha256 : null,
      dirty: head ? head.contentHash !== manifest.sha256 : null,
    };
  }

  /** 技能的修订目标：bundle 用目录，平铺用 .md 文件 */
  function targetOfSkill(skill) {
    return skill.kind === 'flat' ? skill.path : skill.dir;
  }

  /** 单个技能的「磁盘现状 vs 最后一次修订」快照（status / baseline 共用） */
  async function snapshotSkill(skill) {
    const manifest = await buildManifest(targetOfSkill(skill));
    const head = await store.head(skill.sourceKey, skill.name);
    return {
      sourceKey: skill.sourceKey,
      name: skill.name,
      currentHash: manifest.sha256,
      totalBytes: manifest.totalBytes,
      fileCount: manifest.files.length,
      headRevision: head?.contentHash ?? null,
      hasRevision: Boolean(head),
      dirty: head ? head.contentHash !== manifest.sha256 : null,
      lastRevisionAt: head?.at ?? null,
    };
  }

  /** 小并发池：status 需要为每个技能算 manifest，串行在技能多时会明显变慢 */
  async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let cursor = 0;
    const workerCount = Math.max(1, Math.min(limit, items.length));
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        // eslint-disable-next-line no-await-in-loop
        results[index] = await fn(items[index], index);
      }
    });
    await Promise.all(workers);
    return results;
  }

  /** 读上游 SKILL.md 里的版本号（没有就 null），用来在界面上显示「1.2.0 → 1.3.0」 */
  async function readUpstreamVersion(dir) {
    if (!dir) return null;
    const skillFile = path.join(dir, 'SKILL.md');
    try {
      const content = await fs.readFile(skillFile, 'utf8');
      const parsed = parseSkillDocument(content, { path: skillFile });
      if (!parsed?.ok) return null;
      const version = parsed.skill.metadata?.version;
      return version === undefined || version === null ? null : String(version);
    } catch {
      return null;
    }
  }

  /**
   * 检查一个绑定：读两侧目录算指纹，再交给 sources.js 的纯函数状态机判定。
   * 「检测提醒」这条主线只有这一个入口 —— 状态判断不散落在 UI 的 if/else 里。
   */
  async function inspectBinding(binding) {
    let upstreamDir = null;
    try {
      upstreamDir = resolveUpstreamPath(binding.upstream.projectRoot, binding.upstream.relPath);
    } catch {
      upstreamDir = null;
    }

    const mode = binding.upstream.mode ?? 'sync';
    let upstreamExists = false;
    let installedExists = false;
    let upstreamHash = null;
    let localHash = null;
    let error = null;
    let link = { isLink: false, target: null };

    try {
      upstreamExists = upstreamDir ? await exists(upstreamDir) : false;
      installedExists = await exists(binding.installedPath);
      if (installedExists) {
        const stat = await fs.lstat(binding.installedPath);
        if (stat.isSymbolicLink()) {
          const raw = await fs.readlink(binding.installedPath).catch(() => null);
          link = {
            isLink: true,
            target: raw ? path.resolve(path.dirname(binding.installedPath), raw) : null,
          };
        }
      }
      if (upstreamExists) upstreamHash = (await upstreamFingerprint(upstreamDir)).sha256;
      if (installedExists) localHash = (await buildManifest(binding.installedPath)).sha256;
    } catch (caught) {
      error = caught?.message ?? String(caught);
    }

    const git = await readGitVersion(binding.upstream.projectRoot).catch(() => null);
    const skillVersion = upstreamExists ? await readUpstreamVersion(upstreamDir) : null;

    const issues = [];
    if (upstreamDir === null) issues.push('绑定里的相对路径不合法（可能被手工改过 sources.json）');
    if (git?.commit && binding.baseline?.gitCommit && git.commit !== binding.baseline.gitCommit) {
      issues.push(`工程已切到新提交 ${git.shortCommit ?? git.commit.slice(0, 7)}`);
    }
    if (link.isLink && upstreamDir && link.target && path.resolve(link.target) !== path.resolve(upstreamDir)) {
      issues.push(`跟随目标与绑定记录不一致：${link.target}`);
    }

    const verdictOf = () => evaluateStatus(binding, { upstreamHash, localHash, upstreamExists, installedExists, error });
    let verdict;
    if (mode === 'watch') {
      if (error || !upstreamExists || !installedExists) {
        verdict = verdictOf();
      } else if (!link.isLink) {
        verdict = {
          status: STATUS.LINK_BROKEN,
          statusLabel: '跟随已断开',
          hint: STATUS_HINT[STATUS.LINK_BROKEN],
          error: null,
          localChanged: null,
          upstreamChanged: null,
          canSync: false,
        };
      } else {
        verdict = {
          status: STATUS.SYNCED,
          statusLabel: '实时跟随中',
          hint: '本地目录直接指向工程：工程一改这里立刻生效，改这里就是改工程文件。',
          error: null,
          localChanged: false,
          upstreamChanged: false,
          canSync: false,
        };
      }
    } else if (link.isLink && !error && upstreamExists && installedExists) {
      // 模式记的是复制，但本地其实是链接：内容本来就跟着工程走，按现状报"跟随中"
      verdict = {
        status: STATUS.SYNCED,
        statusLabel: '实时跟随中',
        hint: '本地是指向工程目录的链接。把模式改成「实时跟随」可以把这件事记下来。',
        error: null,
        localChanged: false,
        upstreamChanged: false,
        canSync: false,
      };
    } else {
      verdict = verdictOf();
    }

    return {
      ...binding,
      mode,
      link,
      upstreamDir,
      upstreamLabel: binding.upstream.label,
      upstreamExists,
      installedExists,
      upstreamHash,
      localHash,
      git,
      skillVersion,
      inSkillsRoot: inSkillsDir(binding.installedPath),
      baselineVersion: binding.baseline?.skillVersion ?? null,
      issues,
      ...verdict,
    };
  }

  async function inspectAll(bindings) {
    return mapLimit(bindings, 3, async (binding) => {
      try {
        return await inspectBinding(binding);
      } catch (caught) {
        return {
          ...binding,
          status: STATUS.ERROR,
          statusLabel: '检查失败',
          hint: caught?.message ?? String(caught),
          error: caught?.message ?? String(caught),
          canSync: false,
        };
      }
    });
  }

  function countStatuses(items) {
    const counts = {
      total: items.length,
      synced: 0,
      upstreamChanged: 0,
      localChanged: 0,
      conflict: 0,
      missingUpstream: 0,
      missingInstalled: 0,
      linkBroken: 0,
      error: 0,
      attention: 0,
    };
    for (const item of items) {
      if (item.status === STATUS.SYNCED) counts.synced += 1;
      else if (item.status === STATUS.UPSTREAM_CHANGED) counts.upstreamChanged += 1;
      else if (item.status === STATUS.LOCAL_CHANGED) counts.localChanged += 1;
      else if (item.status === STATUS.CONFLICT) counts.conflict += 1;
      else if (item.status === STATUS.MISSING_UPSTREAM) counts.missingUpstream += 1;
      else if (item.status === STATUS.MISSING_INSTALLED) counts.missingInstalled += 1;
      else if (item.status === STATUS.LINK_BROKEN) counts.linkBroken += 1;
      else counts.error += 1;
    }
    counts.attention =
      counts.upstreamChanged + counts.localChanged + counts.conflict
      + counts.missingUpstream + counts.missingInstalled + counts.linkBroken + counts.error;
    return counts;
  }

  /** 同步核心动作：capture 上游 → restore 到本地 → 记录基线。update 与 auto 自动同步共用 */
  async function applyUpdate(binding, { tag = null, note = null } = {}) {
    const upstreamDir = resolveUpstreamPath(binding.upstream.projectRoot, binding.upstream.relPath);
    if (!(await exists(upstreamDir))) throw new Error(`上游目录不存在：${upstreamDir}`);
    if (!(await exists(binding.installedPath))) throw new Error(`本地技能不存在：${binding.installedPath}`);

    const git = await readGitVersion(binding.upstream.projectRoot);
    const skillVersion = await readUpstreamVersion(upstreamDir);
    const label = binding.upstream.label || path.basename(binding.upstream.projectRoot);
    const syncNote = note ?? `同步自工程 ${label}${git?.shortCommit ? `@${git.shortCommit}` : ''}`;

    const captured = await store.capture({
      sourceKey: binding.sourceKey,
      name: binding.name,
      target: upstreamDir,
      note: syncNote,
      tag,
    });

    // 内容本来就一致时不写盘：只为"没有变化"制造一次备份是噪音
    const currentLocal = (await buildManifest(binding.installedPath)).sha256;
    const written =
      currentLocal === captured.contentHash
        ? null
        : await store.restore({
            sourceKey: binding.sourceKey,
            name: binding.name,
            id: captured.contentHash,
            target: binding.installedPath,
          });

    const updated = await sourceStore.recordSync(binding.id, {
      contentHash: captured.contentHash,
      upstreamHash: captured.contentHash,
      revisionId: captured.contentHash,
      git,
      skillVersion,
    });

    return { captured, written, git, skillVersion, updated: updated ?? binding, note: syncNote };
  }

  /** auto 模式的绑定：检查时发现工程侧有新版本就顺手拉平（同步前先存本地版本） */
  async function autoSyncItems(items) {
    const autoSynced = [];
    for (const item of items) {
      if (item.mode !== 'auto') continue;
      if (item.status !== STATUS.UPSTREAM_CHANGED) continue;
      try {
        const binding = await sourceStore.get(item.id);
        if (!binding) continue;
        const result = await applyUpdate(binding, { note: '自动同步（工程侧有新版本）' });
        const fresh = await inspectBinding((await sourceStore.get(item.id)) ?? binding);
        Object.assign(item, fresh);
        autoSynced.push({
          id: item.id,
          name: item.name,
          written: Boolean(result.written),
          contentHash: result.captured.contentHash,
        });
      } catch (caught) {
        item.autoSyncError = caught?.message ?? String(caught);
      }
    }
    return autoSynced;
  }

  /** 磁盘扫到的 vs 官方真正认到的（生态里没人做的对照） */
  async function divergence(skills) {
    let official = null;
    try {
      official = await officialCatalog();
    } catch (error) {
      return { available: false, error: error?.message ?? String(error), items: [] };
    }
    if (!official || !Array.isArray(official.skills)) return { available: false, error: null, items: [] };
    const officialNames = new Set(official.skills.map((s) => s.name));
    const diskNames = new Set(skills.map((s) => s.name));
    const items = [];
    for (const skill of skills) {
      if (!officialNames.has(skill.name)) {
        items.push({ name: skill.name, kind: 'disk-only', detail: '磁盘上存在，但官方目录里没有（被同名高优先级技能遮蔽，或 frontmatter 不合法）' });
      }
    }
    for (const name of officialNames) {
      if (!diskNames.has(name)) items.push({ name, kind: 'official-only', detail: '官方目录里有，但磁盘扫描没找到（来自 bundled/runtime 或其它 provider）' });
    }
    return { available: true, complete: official.complete !== false, count: official.skills.length, items };
  }

  // 0.11.0 自动捕获：来源从 sources.json 里已有的工程绑定推导，不额外配置；
  // call 延迟引用 handlers（只在 run 时调用），复用同一套 install / bind 校验与落盘。
  const autocaptureEngine = createAutocapture({
    dataDir,
    skillsDir,
    sourceStore,
    logger: deps.logger ?? null,
    call: async (handlerName, body) => {
      const res = await handlers[handlerName](
        new Request(`http://127.0.0.1${ROUTES.install}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
      let payload = null;
      try {
        payload = await res.clone().json();
      } catch {
        payload = null;
      }
      return { status: res.status, body: payload };
    },
  });

  const handlers = {
    /** 存活探测：确认插件已装载、路由已挂 */
    async ping() {
      return json({
        ok: true,
        plugin: '@cnhenaihui/dsh-skill-manager',
        version,
        dataDir,
        policies: [...POLICY_IDS, FOLLOW_FILE],
        routes: Object.values(ROUTES),
        overlay: overlay?.state ?? null,
      });
    },

    /** 技能清单（磁盘真源）+ 来源/优先级/策略/版本数 + 与官方目录的对照 */
    async list(request) {
      const cwd = new URL(request.url).searchParams.get('cwd') ?? process.cwd();
      const roots = rootsFor(cwd);
      const inv = await inventory({ roots });
      const grouped = groupByName(inv.skills);
      const skills = [];
      for (const skill of inv.skills) {
        // eslint-disable-next-line no-await-in-loop
        const { policy: policyId } = await policy.get(skill.sourceKey, skill.name);
        // eslint-disable-next-line no-await-in-loop
        const revisions = await store.list(skill.sourceKey, skill.name);
        const group = grouped.get(skill.name) ?? [];
        const index = group.findIndex((s) => s.path === skill.path);
        skills.push({
          ...skill,
          policyId,
          policyLabel: describePolicy(policyId),
          followFile: policyId === FOLLOW_FILE,
          filePolicyId: skill.policyId,
          revisionCount: revisions.length,
          lastRevisionAt: revisions[0]?.at ?? null,
          lastRevisionTag: revisions[0]?.tag ?? null,
          shadowed: index > 0,
          shadowedBy: index > 0 ? group[0]?.path ?? null : null,
        });
      }
      const rootInfo = [];
      for (const root of roots) {
        // eslint-disable-next-line no-await-in-loop
        rootInfo.push({ key: root.key, label: root.label, rank: root.rank, dir: root.dir, managed: root.managed !== false, exists: await exists(root.dir) });
      }
      const overlayInfo = overlay ? await overlay.provider.inspect() : { active: [], warnings: [] };
      const knownKeys = new Set(skills.map((s) => `${s.sourceKey}::${s.name}`));
      return json({
        scannedAt: inv.scannedAt,
        roots: rootInfo,
        skills,
        invalid: inv.invalid,
        warnings: inv.warnings,
        official: await divergence(skills),
        overlay: { ...(overlay?.state ?? {}), active: overlayInfo.active, warnings: overlayInfo.warnings },
        // 分组与自定义排序随清单一起下发：界面一次请求就能画出最终顺序，
        // 不需要"先画原始顺序再等排序数据"的第二跳（那会出现可见的重排闪烁）。
        layout: await policy.layout({ knownKeys }),
      });
    },

    /**
     * 分组与排序：GET 读当前布局，POST 局部更新。
     *
     * POST 的 body 三个字段都是可选的：`groups`（含顺序）、`assignments`（技能→分组，
     * 提交即全量替换）、`order`（完整有序 key 数组）。
     */
    async layout(request) {
      if (request.method === 'GET' || request.method === 'HEAD') {
        const inv = await inventory({ roots: rootsOf() });
        const knownKeys = new Set(inv.skills.map((s) => `${s.sourceKey}::${s.name}`));
        return json({ ok: true, layout: await policy.layout({ knownKeys }) });
      }
      const body = await readJsonBody(request);
      if (!body || typeof body !== 'object') return badRequest('请求体必须是 JSON');
      const inv = await inventory({ roots: rootsOf() });
      const knownKeys = new Set(inv.skills.map((s) => `${s.sourceKey}::${s.name}`));
      let next;
      try {
        next = await policy.setLayout(body, { knownKeys });
      } catch (error) {
        if (error?.code === 'bad-layout') return badRequest(error.message);
        throw error;
      }
      return json({ ok: true, layout: next });
    },

    /** 单个技能详情：正文、frontmatter 解析结果、文件清单、版本时间线 */
    async detail(request) {
      const url = new URL(request.url);
      const name = url.searchParams.get('name');
      const sourceKey = url.searchParams.get('sourceKey');
      const revisionId = url.searchParams.get('revisionId') ?? undefined;
      if (!name || !sourceKey) return badRequest('需要 name 与 sourceKey');
      const inv = await scan();
      const skill = inv.skills.find((s) => s.sourceKey === sourceKey && s.name === name) ?? null;
      const revisions = await store.list(sourceKey, name);
      const head = revisionId ?? revisions[0]?.contentHash ?? null;
      let files = [];
      let totalBytes = 0;
      if (head) {
        const manifest = await store.readManifest(sourceKey, name, head);
        if (manifest) {
          files = manifest.files;
          totalBytes = manifest.totalBytes;
        }
      }
      let content = null;
      if (skill) {
        try {
          content = await fs.readFile(skill.path, 'utf8');
        } catch {
          content = null;
        }
      }
      const parsed = content !== null ? parseSkillDocument(content, { path: skill?.path }) : null;
      return json({
        skill,
        parsed: parsed?.ok ? parsed.skill : null,
        parseError: parsed && !parsed.ok ? { code: parsed.code, message: parsed.message } : null,
        content,
        revisions,
        files: { revisionId: head, files, totalBytes },
        current: await currentManifest(sourceKey, name),
      });
    },

    /** 设置策略（四档 + 跟随文件）；改变下一个模型步生效 */
    async policy(request) {
      const body = await readJsonBody(request);
      if (!body || typeof body !== 'object') return badRequest('请求体必须是 JSON');
      const { sourceKey, name, policy: policyId } = body;
      if (typeof sourceKey !== 'string' || typeof name !== 'string') return badRequest('需要 sourceKey 与 name');
      if (policyId !== FOLLOW_FILE && !POLICY_IDS.includes(policyId)) return badRequest(`未知策略 ${JSON.stringify(policyId)}`);
      // 覆盖 provider 必须能定位源文件，因此调用方不传路径时由扫描结果补齐
      const meta = typeof body.meta === 'object' && body.meta !== null ? { ...body.meta } : {};
      if (policyId !== FOLLOW_FILE && !meta.path) {
        const inv = await scan();
        const skill = inv.skills.find((s) => s.sourceKey === sourceKey && s.name === name);
        if (!skill) return notFound(`找不到技能 ${sourceKey}/${name}（无法记录源文件路径）`);
        meta.path = skill.path;
        meta.dir = skill.dir;
        meta.officialRank = skill.rank;
      }
      await policy.setPolicy(sourceKey, name, policyId, meta);
      onPolicyChanged({ sourceKey, name, policy: policyId });
      const overlayInfo = overlay ? await overlay.provider.inspect() : { active: [] };
      return json({
        ok: true,
        sourceKey,
        name,
        policy: policyId,
        policyLabel: describePolicy(policyId),
        overlayActive: overlayInfo.active,
        note: '策略变化在**下一个模型步**生效（目录按需重建，当前回合不变），这是官方行为。',
      });
    },

    /** 版本时间线 + 当前磁盘状态 */
    async revisions(request) {
      const url = new URL(request.url);
      const name = url.searchParams.get('name');
      const sourceKey = url.searchParams.get('sourceKey');
      if (!name || !sourceKey) return badRequest('需要 name 与 sourceKey');
      const entries = await store.list(sourceKey, name);
      return json({
        sourceKey,
        name,
        entries,
        head: entries[0]?.contentHash ?? null,
        current: await currentManifest(sourceKey, name),
      });
    },

    /** 立即捕获一次修订（手动打标签/备注） */
    async capture(request) {
      const body = await readJsonBody(request);
      if (!body || typeof body !== 'object') return badRequest('请求体必须是 JSON');
      const { sourceKey, name, note = null, tag = null, force = false } = body;
      if (typeof sourceKey !== 'string' || typeof name !== 'string') return badRequest('需要 sourceKey 与 name');
      const target = await targetOf(sourceKey, name);
      if (!target) return notFound(`找不到技能 ${sourceKey}/${name}`);
      const result = await store.capture({ sourceKey, name, target, note, tag, force });
      return json({ ok: true, created: result.created, contentHash: result.contentHash, entry: result.entry });
    },

    /** 给已有修订打标签/补备注 */
    async annotate(request) {
      const body = await readJsonBody(request);
      if (!body || typeof body !== 'object') return badRequest('请求体必须是 JSON');
      const { sourceKey, name, revisionId, note, tag } = body;
      if (typeof sourceKey !== 'string' || typeof name !== 'string' || typeof revisionId !== 'string') {
        return badRequest('需要 sourceKey、name 与 revisionId');
      }
      const entry = await store.annotate(sourceKey, name, revisionId, { note, tag });
      if (!entry) return notFound('修订不存在');
      return json({ ok: true, entry });
    },

    /** 回滚到某个修订（先自动备份当前状态，可逆） */
    async restore(request) {
      const body = await readJsonBody(request);
      if (!body || typeof body !== 'object') return badRequest('请求体必须是 JSON');
      const { sourceKey, name, revisionId } = body;
      if (typeof sourceKey !== 'string' || typeof name !== 'string' || typeof revisionId !== 'string') {
        return badRequest('需要 sourceKey、name 与 revisionId');
      }
      const target = await targetOf(sourceKey, name);
      if (!target) return notFound(`找不到技能 ${sourceKey}/${name}`);
      const targetStat = await fs.lstat(target).catch(() => null);
      if (targetStat && targetStat.isSymbolicLink()) {
        return badRequest(
          '这个技能处于「实时跟随」状态（本地指向工程目录）。先取消跟随，再回滚版本，否则会把链接换成普通目录。',
        );
      }
      const result = await store.restore({ sourceKey, name, id: revisionId, target });
      return json({ ok: true, ...result });
    },

    /** 文件级差异 / 单文件行级 diff */
    async compare(request) {
      const url = new URL(request.url);
      const name = url.searchParams.get('name');
      const sourceKey = url.searchParams.get('sourceKey');
      const a = url.searchParams.get('a');
      const b = url.searchParams.get('b');
      const relPath = url.searchParams.get('path');
      if (!name || !sourceKey || !a || !b) return badRequest('需要 name、sourceKey、a、b');
      if (relPath) {
        const fileDiff = await store.fileDiff(sourceKey, name, a, b, relPath);
        if (!fileDiff) return notFound('修订不存在');
        return json(fileDiff);
      }
      const cmp = await store.compare(sourceKey, name, a, b);
      if (!cmp) return notFound('修订不存在');
      return json(cmp);
    },

    /** 导出 zip：磁盘现状或指定历史修订（自带清单 + 逐文件 sha256） */
    async export(request) {
      const body = (await readJsonBody(request)) ?? {};
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) return badRequest('需要 items:[{sourceKey,name,revisionId?}]');
      const inv = await scan();
      const parts = [];
      const live = items.filter((i) => !i.revisionId);
      if (live.length) {
        const skills = [];
        for (const item of live) {
          const skill = inv.skills.find((s) => s.sourceKey === item.sourceKey && s.name === item.name);
          if (!skill) return notFound(`找不到技能 ${item.sourceKey}/${item.name}`);
          skills.push(skill);
        }
        // eslint-disable-next-line no-await-in-loop
        parts.push(await exportFromDisk({ skills }));
      }
      for (const item of items.filter((i) => i.revisionId)) {
        // eslint-disable-next-line no-await-in-loop
        parts.push(
          await exportFromRevision({ store, sourceKey: item.sourceKey, name: item.name, revisionId: item.revisionId }),
        );
      }
      // 多段合并也走 buildPackage：同名副本（不同来源）会自动分配唯一顶层目录，
      // 避免 zip 里出现重名条目被解压器静默覆盖（见 core/pack.js assignEntryRoots）。
      const buffer =
        parts.length === 1
          ? parts[0].buffer
          : mergePackages(parts, { generator: { name: '@cnhenaihui/dsh-skill-manager', version } }).buffer;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      return new Response(buffer, {
        headers: {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="skills-${stamp}.zip"`,
          'cache-control': 'no-store',
        },
      });
    },

    /**
     * 版本状态巡检：逐技能算当前磁盘指纹，和最后一次修订比较。
     * 单独成路由（而不是塞进 list）是为了让清单接口保持轻量：
     * 只有一位用户点开页面时才做这次全量哈希。
     */
    async status() {
      const inv = await scan();
      const items = await mapLimit(inv.skills, 4, async (skill) => {
        try {
          return await snapshotSkill(skill);
        } catch (error) {
          return {
            sourceKey: skill.sourceKey,
            name: skill.name,
            hasRevision: null,
            dirty: null,
            error: error?.message ?? String(error),
          };
        }
      });
      const counts = {
        total: items.length,
        missingBaseline: items.filter((i) => i.hasRevision === false).length,
        dirty: items.filter((i) => i.dirty === true).length,
        errored: items.filter((i) => i.error).length,
      };
      return json({ ok: true, scannedAt: Date.now(), counts, items });
    },

    /**
     * 一键建立版本基线 / 捕获未记录改动（首开体验的关键：让核心能力默认就发生）。
     * mode: 'missing' 只为没有修订的技能建基线；'dirty' 捕获所有有改动的技能；
     *       'all' 全量 capture（内容未变的不会新增修订）。
     */
    async baseline(request) {
      const body = (await readJsonBody(request)) ?? {};
      const mode = ['missing', 'dirty', 'all'].includes(body.mode) ? body.mode : 'missing';
      const inv = await scan();
      const items = [];
      for (const skill of inv.skills) {
        // eslint-disable-next-line no-await-in-loop
        const head = await store.head(skill.sourceKey, skill.name);
        if (mode === 'missing' && head) {
          items.push({ sourceKey: skill.sourceKey, name: skill.name, skipped: 'has-revision' });
          continue;
        }
        try {
          // eslint-disable-next-line no-await-in-loop
          const result = await store.capture({
            sourceKey: skill.sourceKey,
            name: skill.name,
            target: targetOfSkill(skill),
          });
          items.push({
            sourceKey: skill.sourceKey,
            name: skill.name,
            created: result.created,
            contentHash: result.contentHash,
          });
        } catch (error) {
          items.push({ sourceKey: skill.sourceKey, name: skill.name, error: error?.message ?? String(error) });
        }
      }
      const created = items.filter((i) => i.created === true).length;
      const unchanged = items.filter((i) => i.created === false).length;
      const failed = items.filter((i) => i.error);
      return json({
        ok: failed.length === 0,
        mode,
        total: inv.skills.length,
        created,
        unchanged,
        skipped: items.filter((i) => i.skipped).length,
        failed,
        items,
        note:
          mode === 'missing'
            ? '已为没有版本记录的技能建立基线；之后任何一次改坏都能一键回滚。'
            : '已捕获有改动的技能；内容未变的技能不会产生新修订。',
      });
    },

    /** 导入：默认只返回计划（dry-run），?apply=1 才落盘 */
    async import(request) {
      const url = new URL(request.url);
      const apply = url.searchParams.get('apply') === '1';
      const strategy = url.searchParams.get('strategy') ?? 'keep-both';
      const targetDirParam = url.searchParams.get('targetDir');
      let buffer;
      try {
        buffer = Buffer.from(await request.arrayBuffer());
      } catch (error) {
        return badRequest(`读取上传内容失败：${error?.message ?? error}`);
      }
      if (buffer.length === 0) return badRequest('上传内容为空');
      const pkg = await readPackage(buffer);
      const roots = rootsFor(process.cwd());
      const targetDir = targetDirParam ?? roots.find((r) => r.key === 'user-dsh')?.dir;
      if (!targetDir) return badRequest('无法确定导入目标目录');
      const inv = await inventory({ roots: [{ key: 'target', rank: 0, dir: targetDir, label: '导入目标', managed: true }] });
      const plan = planImport({ skills: pkg.skills, existing: inv.skills, strategy });
      if (!apply) return json({ ok: true, applied: false, targetDir, manifest: pkg.manifest, problems: pkg.problems, plan });
      const result = await applyImport({ pkg, plan, targetDir });
      return json({ ok: true, applied: true, targetDir, manifest: pkg.manifest, problems: pkg.problems, plan, written: result.written });
    },

    /**
     * 工程源绑定清单。
     * 默认逐个检查（准、但要读两侧目录）；`?check=0` 只读元数据（快，界面首屏用）。
     */
    async sources(request) {
      const url = new URL(request.url);
      const withCheck = url.searchParams.get('check') !== '0';
      const bindings = await sourceStore.list();
      if (!withCheck) {
        return json({ ok: true, checkedAt: null, counts: null, items: bindings.map((b) => ({ ...b, status: null })) });
      }
      const items = await inspectAll(bindings);
      const autoSynced = await autoSyncItems(items);
      return json({ ok: true, checkedAt: Date.now(), counts: countStatuses(items), items, autoSynced });
    },

    /**
     * 在一个工程目录里找技能包，并给出「本地已经装了哪些同名技能」的匹配建议。
     * 路径不写死：工程里放在 .dsh/skills、.agents/skills、skills/ 还是别处都能扫到。
     */
    async discover(request) {
      const body = (await readJsonBody(request)) ?? {};
      const projectRoot =
        typeof body.projectRoot === 'string' && body.projectRoot.trim() !== '' ? body.projectRoot : process.cwd();
      const maxDepth = Number.isInteger(body.maxDepth)
        ? Math.min(Math.max(body.maxDepth, 1), UPSTREAM_MAX_DEPTH + 4)
        : UPSTREAM_MAX_DEPTH;

      let found;
      try {
        found = await discoverProject({ projectRoot, maxDepth, maxDirs: UPSTREAM_MAX_DIRS });
      } catch (caught) {
        return badRequest(caught?.message ?? String(caught));
      }

      const inv = await scan();
      const bindings = await sourceStore.list();
      const boundIds = new Set(bindings.map((b) => b.id));
      const byName = new Map();
      for (const skill of inv.skills) {
        if (!byName.has(skill.name)) byName.set(skill.name, []);
        byName.get(skill.name).push({
          sourceKey: skill.sourceKey,
          sourceLabel: skill.sourceLabel,
          name: skill.name,
          kind: skill.kind,
          dir: skill.dir,
          path: skill.path,
          rank: skill.rank,
          policyId: skill.policyId,
          shadowed: skill.shadowed,
          bindingId: bindingId(skill.sourceKey, skill.name),
          bound: boundIds.has(bindingId(skill.sourceKey, skill.name)),
          inSkillsRoot: inSkillsDir(skill.dir),
        });
      }

      const skills = found.skills.map((candidate) => ({
        ...candidate,
        installs: byName.get(candidate.name) ?? [],
      }));

      return json({
        ok: true,
        projectRoot: found.projectRoot,
        exists: found.exists,
        git: found.git,
        skills,
        truncated: found.truncated,
        visited: found.visited,
        note: found.exists
          ? skills.length === 0
            ? '这个目录下没找到 SKILL.md（技能包可能不在这个工程里，或还没拉取下来）。'
            : null
          : '这个目录不存在。',
      });
    },

    /**
     * 从工程目录直接导入一个技能包（复制进本机技能根），返回装好的位置。
     * 场景：接手工程时工程里几十个技能本地一个都没有——扫描后全是「先导入再绑定」的死路，
     * 而导入只支持 zip。这里补最短路径：扫描 → 一键装进来 → 立刻绑定。
     */
    async install(request) {
      const body = (await readJsonBody(request)) ?? {};
      if (typeof body.projectRoot !== 'string' || body.projectRoot.trim() === '') {
        return badRequest('需要 projectRoot（工程根目录）');
      }
      if (typeof body.relPath !== 'string' || body.relPath.trim() === '') {
        return badRequest('需要 relPath（技能目录相对工程根的路径）');
      }
      const projectRoot = path.resolve(body.projectRoot);
      let upstreamDir;
      try {
        upstreamDir = resolveUpstreamPath(projectRoot, body.relPath);
      } catch (caught) {
        return badRequest(caught?.message ?? String(caught));
      }
      const upstreamSkillFile = path.join(upstreamDir, 'SKILL.md');
      if (!(await exists(upstreamDir))) return notFound(`工程里没有这个目录：${upstreamDir}`);
      if (!(await exists(upstreamSkillFile))) return badRequest(`上游不是技能目录（缺 SKILL.md）：${upstreamDir}`);

      let parsed;
      try {
        parsed = parseSkillDocument(await fs.readFile(upstreamSkillFile, 'utf8'), { path: upstreamSkillFile });
      } catch (caught) {
        return badRequest(`读不了上游 SKILL.md：${caught?.message ?? caught}`);
      }
      if (!parsed?.ok) return badRequest(`上游 SKILL.md 不合法：${parsed?.message ?? '解析失败'}`);
      const name = parsed.skill.name;

      // 0.7.0：固定落到用户级 ~/.dsh/skills（不是"最高优先级根"）。
      let targetRoot;
      try {
        targetRoot = skillsRoot();
      } catch (caught) {
        return serverError(caught?.message ?? caught);
      }
      await fs.mkdir(targetRoot.dir, { recursive: true });
      const destDir = path.join(targetRoot.dir, name);
      const inv = await scan();
      const existing = inv.skills.find((s) => s.name === name);
      // 只有"用户级技能库里的同名技能"才算冲突；别处有同名副本时允许复制过来，
      // 因为用户要的就是"所有技能都拉到 ~/.dsh/skills"。
      if (existing && inSkillsDir(existing.dir)) {
        return json({
          ok: false,
          error: 'exists',
          message: `用户级技能库里已有同名技能（${existing.sourceLabel}），可以直接绑定，不需要重复导入。`,
          existing: { sourceKey: existing.sourceKey, name, path: existing.path },
        }, { status: 409 });
      }
      if (await exists(destDir)) {
        return json({
          ok: false,
          error: 'exists',
          message: `${destDir} 已经存在，但没有被扫描成同名技能；请先检查该目录。`,
        }, { status: 409 });
      }
      const stage = `${destDir}.dsh-install-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
      let fileCount = 0;
      try {
        await fs.mkdir(stage, { recursive: true });
        const listed = await listBundleFiles(upstreamDir);
        for (const file of listed.files) {
          const target = path.join(stage, file.rel);
          // eslint-disable-next-line no-await-in-loop
          await fs.mkdir(path.dirname(target), { recursive: true });
          // eslint-disable-next-line no-await-in-loop
          await fs.copyFile(file.abs, target);
        }
        fileCount = listed.files.length;
        await fs.rename(stage, destDir);
      } catch (caught) {
        await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
        return serverError(`导入失败：${caught?.message ?? caught}`);
      }

      return json({
        ok: true,
        installed: {
          sourceKey: targetRoot.key,
          sourceLabel: targetRoot.label,
          name,
          dir: destDir,
          path: path.join(destDir, 'SKILL.md'),
          fileCount,
        },
        note: existing
          ? `已复制到用户级技能库 ${skillsDir}。本地其它位置还有一份同名技能，两者会互相遮蔽，建议删掉旧的那份。`
          : '已导入到用户级技能库 ~/.dsh/skills，接下来可以绑定到工程；绑定后工程更新会自动同步。',
      });
    },

    /** 把「一个已安装技能」绑定到「工程里的技能目录」；只写元数据，不动任何文件 */
    async bind(request) {
      const body = (await readJsonBody(request)) ?? {};
      const { sourceKey, name, relPath } = body;
      if (typeof sourceKey !== 'string' || sourceKey === '' || typeof name !== 'string' || name === '') {
        return badRequest('需要 sourceKey 与 name');
      }
      if (typeof body.projectRoot !== 'string' || body.projectRoot.trim() === '') {
        return badRequest('需要 projectRoot（工程根目录）');
      }
      if (typeof relPath !== 'string' || relPath.trim() === '') {
        return badRequest('需要 relPath（技能目录相对工程根的路径）');
      }
      const projectRoot = path.resolve(body.projectRoot);

      let upstreamDir;
      try {
        upstreamDir = resolveUpstreamPath(projectRoot, relPath);
      } catch (caught) {
        return badRequest(caught?.message ?? String(caught));
      }
      const upstreamSkillFile = path.join(upstreamDir, 'SKILL.md');
      if (!(await exists(upstreamSkillFile))) return badRequest(`上游不是技能目录（缺 SKILL.md）：${upstreamDir}`);

      let parsed;
      try {
        parsed = parseSkillDocument(await fs.readFile(upstreamSkillFile, 'utf8'), { path: upstreamSkillFile });
      } catch (caught) {
        return badRequest(`读不了上游 SKILL.md：${caught?.message ?? caught}`);
      }
      if (!parsed?.ok) return badRequest(`上游 SKILL.md 不合法：${parsed?.message ?? '解析失败'}`);
      if (parsed.skill.name !== name) {
        return badRequest(
          `上游技能名是「${parsed.skill.name}」，和要绑定的本地技能「${name}」不一致。`
            + '改名同步会改变技能在 DSH 里的名字，请先让两边同名。',
        );
      }

      const inv = await scan();
      const installed = inv.skills.find((s) => s.sourceKey === sourceKey && s.name === name);
      if (!installed) return notFound(`找不到已安装技能 ${sourceKey}/${name}`);
      if (installed.kind === 'flat') {
        return badRequest('平铺 .md 形态的技能暂不支持绑定工程源（工程侧必须是目录形态的技能包）。');
      }

      const installedPath = targetOfSkill(installed);
      if (!inSkillsDir(installedPath)) {
        return json({
          ok: false,
          error: 'not-in-skills-root',
          message: `这个技能不在用户级技能库 ${skillsDir} 下。请先在扫描结果里“拉取到 ~/.dsh/skills”，再绑定。`,
          dir: installedPath,
        }, { status: 409 });
      }
      const localHash = (await buildManifest(installedPath)).sha256;
      const upstreamHash = (await upstreamFingerprint(upstreamDir)).sha256;
      const git = await readGitVersion(projectRoot);
      const version = parsed.skill.metadata?.version;

      let binding;
      try {
        binding = await sourceStore.bind({
          sourceKey,
          name,
          installedPath,
          installedKind: installed.kind,
          upstream: {
            projectRoot,
            relPath: toPosix(path.relative(projectRoot, upstreamDir)) || '.',
            // 绑定阶段只允许复制类模式；「实时跟随」要在绑定之后单独切换
            mode: body.mode === 'sync' || body.mode === 'auto' ? body.mode : 'auto',
            label: body.label,
          },
          localHash,
          upstreamHash,
          git,
          skillVersion: version === undefined || version === null ? null : String(version),
        });
      } catch (caught) {
        if (caught?.code === 'already-bound' || caught?.code === 'bad-bind') return badRequest(caught.message);
        throw caught;
      }

      return json({
        ok: true,
        binding: await inspectBinding(binding),
        note: '绑定完成：本地文件没有动。第一次检查如果显示「上游有更新」，说明工程侧已经比本地新，可以直接同步。',
      });
    },

    /** 解除绑定：只删来源记录，本地技能与版本历史都保留 */
    async unbind(request) {
      const body = (await readJsonBody(request)) ?? {};
      if (typeof body.id !== 'string' || body.id === '') return badRequest('需要 id');
      try {
        await sourceStore.unbind(body.id);
      } catch (caught) {
        if (caught?.code === 'not-bound') return notFound(caught.message);
        throw caught;
      }
      return json({ ok: true, id: body.id, note: '已解除来源绑定；本地技能和它的版本历史都还在。' });
    },

    /** 自动捕获：配置 + 从已有绑定推导出的工程技能目录 + 待导入 + 最近日志 */
    async autocapture() {
      const state = await autocaptureEngine.summary();
      return json({ ok: true, ...state });
    },

    /** 自动捕获设置：enabled / intervalMs */
    async autocaptureSave(request) {
      const body = (await readJsonBody(request)) ?? {};
      const next = await autocaptureEngine.save(body);
      return json({ ok: true, enabled: next.enabled, intervalMs: next.intervalMs });
    },

    /** 立即跑一轮自动捕获 */
    async autocaptureRun(request) {
      const body = (await readJsonBody(request)) ?? {};
      const reason = typeof body.reason === 'string' && body.reason ? body.reason : 'manual';
      const result = await autocaptureEngine.run({ reason });
      return json({ ok: true, ...result });
    },

    /** 批量检查漂移；不带 ids 检查全部。auto 模式的绑定在发现新版本时会顺手拉平 */
    async check(request) {
      const body = (await readJsonBody(request)) ?? {};
      const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string') : null;
      const bindings = await sourceStore.list();
      const targets = ids && ids.length > 0 ? bindings.filter((b) => ids.includes(b.id)) : bindings;
      const items = await inspectAll(targets);
      const autoSynced = await autoSyncItems(items);
      return json({ ok: true, checkedAt: Date.now(), counts: countStatuses(items), items, autoSynced });
    },

    /**
     * 同步预览：逐文件列出上游相对本地的新增/修改/删除。
     * 这是「一键同步」前的确认步骤，和导出/导入的计划预览是同一套思路。
     */
    async planUpdate(request) {
      const body = (await readJsonBody(request)) ?? {};
      if (typeof body.id !== 'string' || body.id === '') return badRequest('需要 id');
      const binding = await sourceStore.get(body.id);
      if (!binding) return notFound(`没有绑定：${body.id}`);
      if (binding.upstream.mode === 'watch') {
        return badRequest('这个技能是「实时跟随」模式：本地就是工程目录本身，没有"同步"这回事。');
      }

      let upstreamDir;
      try {
        upstreamDir = resolveUpstreamPath(binding.upstream.projectRoot, binding.upstream.relPath);
      } catch (caught) {
        return badRequest(caught?.message ?? String(caught));
      }
      if (!(await exists(upstreamDir))) return notFound(`上游目录不存在：${upstreamDir}`);
      if (!(await exists(binding.installedPath))) return notFound(`本地技能不存在：${binding.installedPath}`);

      const upstreamManifest = await buildManifest(upstreamDir);
      const localManifest = await buildManifest(binding.installedPath);
      const plan = planFileChanges(localManifest, upstreamManifest);
      const git = await readGitVersion(binding.upstream.projectRoot);
      const skillVersion = await readUpstreamVersion(upstreamDir);

      return json({
        ok: true,
        id: body.id,
        name: binding.name,
        upstreamDir,
        installedPath: binding.installedPath,
        upstreamLabel: binding.upstream.label,
        local: { sha256: localManifest.sha256, totalBytes: localManifest.totalBytes, fileCount: localManifest.files.length },
        upstream: {
          sha256: upstreamManifest.sha256,
          totalBytes: upstreamManifest.totalBytes,
          fileCount: upstreamManifest.files.length,
        },
        baseline: binding.baseline,
        git,
        skillVersion,
        plan,
      });
    },

    /**
     * 一键同步：把工程侧技能目录的内容拉到本地。
     *
     * 实现上刻意复用两条现成通道：
     *   1. store.capture({ target: <上游目录> })  —— capture 的 target 本来就接受任意目录，
     *      于是工程侧内容自然成为一条修订（逐文件 sha256 入库、全局去重）；
     *   2. store.restore({ target: <本地技能> })  —— restore 会先把本地现状自动备份成一条
     *      「同步前」修订，再同卷暂存 + 原子 rename 替换。
     * 因此同步天然可回滚、可 diff，且没有引入任何新的写入器。
     */
    async update(request) {
      const body = (await readJsonBody(request)) ?? {};
      if (typeof body.id !== 'string' || body.id === '') return badRequest('需要 id');
      const binding = await sourceStore.get(body.id);
      if (!binding) return notFound(`没有绑定：${body.id}`);
      if (binding.upstream.mode === 'watch') {
        return badRequest('这个技能是「实时跟随」模式：本地就是工程目录本身，不需要同步。');
      }

      let upstreamDir;
      try {
        upstreamDir = resolveUpstreamPath(binding.upstream.projectRoot, binding.upstream.relPath);
      } catch (caught) {
        return badRequest(caught?.message ?? String(caught));
      }
      if (!(await exists(upstreamDir))) return badRequest(`上游目录不存在：${upstreamDir}`);
      if (!(await exists(binding.installedPath))) return badRequest(`本地技能不存在：${binding.installedPath}`);

      const git = await readGitVersion(binding.upstream.projectRoot);
      const skillVersion = await readUpstreamVersion(upstreamDir);
      let result;
      try {
        result = await applyUpdate(binding, { tag: body.tag ?? null });
      } catch (caught) {
        return badRequest(caught?.message ?? String(caught));
      }

      return json({
        ok: true,
        id: body.id,
        name: binding.name,
        captured: { contentHash: result.captured.contentHash, created: result.captured.created, note: result.note },
        written: result.written,
        skillVersion: result.skillVersion,
        git: result.git,
        binding: await inspectBinding(result.updated),
        note: result.written
          ? '已同步。同步前的本地内容自动存进了版本历史，随时可以看差异或回滚。'
          : '两侧内容本来就一致，只更新了基线记录。',
      });
    },

    /**
     * 切换成「实时跟随」：把本地技能目录换成指向工程目录的链接。
     * Windows 用 junction（不需要管理员权限），其他平台用 symlink。
     * 链接本身不是目录复制：工程一改，本地立刻就是新内容，不需要再点同步。
     */
    async follow(request) {
      const body = (await readJsonBody(request)) ?? {};
      if (typeof body.id !== 'string' || body.id === '') return badRequest('需要 id');
      const binding = await sourceStore.get(body.id);
      if (!binding) return notFound(`没有绑定：${body.id}`);
      if (binding.upstream.mode === 'watch') {
        return json({
          ok: true,
          id: body.id,
          name: binding.name,
          changed: false,
          binding: await inspectBinding(binding),
          note: '本来就在实时跟随。',
        });
      }

      let upstreamDir;
      try {
        upstreamDir = resolveUpstreamPath(binding.upstream.projectRoot, binding.upstream.relPath);
      } catch (caught) {
        return badRequest(caught?.message ?? String(caught));
      }
      if (!(await exists(upstreamDir))) return badRequest(`工程侧目录不存在：${upstreamDir}`);
      if (!(await exists(path.join(upstreamDir, 'SKILL.md')))) {
        return badRequest('工程侧目录里没有 SKILL.md，不像是技能目录。');
      }
      if (!(await exists(binding.installedPath))) return badRequest(`本地技能不存在：${binding.installedPath}`);

      const stat = await fs.lstat(binding.installedPath);
      if (stat.isSymbolicLink()) return badRequest('本地技能已经是链接了，不需要切换。');

      const backupRevision = await store
        .capture({
          sourceKey: binding.sourceKey,
          name: binding.name,
          target: binding.installedPath,
          note: '切换实时跟随前的备份',
          tag: null,
        })
        .catch(() => null);

      const backupPath = `${binding.installedPath}.dsh-follow-bak-${Date.now()}`;
      let linked = false;
      try {
        await fs.rename(binding.installedPath, backupPath);
        await fs.symlink(upstreamDir, binding.installedPath, process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
        // 校验：链接真的能读到 SKILL.md 才算可用
        await fs.stat(binding.installedPath);
        await fs.readFile(path.join(binding.installedPath, 'SKILL.md'), 'utf8');
      } catch (caught) {
        if (linked) await fs.rm(binding.installedPath, { recursive: true, force: true }).catch(() => {});
        await fs.rename(backupPath, binding.installedPath).catch(() => {});
        return badRequest(
          `这台机器不允许创建目录链接（${caught?.code ?? caught?.message ?? caught}）。可以改用「自动同步」模式。`,
        );
      }

      await fs.rm(backupPath, { recursive: true, force: true }).catch(() => {});
      const upstreamCapture = await store
        .capture({
          sourceKey: binding.sourceKey,
          name: binding.name,
          target: upstreamDir,
          note: '实时跟随的基线',
          tag: null,
        })
        .catch(() => null);
      await sourceStore.rebind(binding.id, { upstream: { mode: 'watch' } });
      await sourceStore.recordSync(binding.id, {
        contentHash: upstreamCapture?.contentHash ?? null,
        upstreamHash: upstreamCapture?.contentHash ?? null,
        revisionId: upstreamCapture?.contentHash ?? null,
        git: await readGitVersion(binding.upstream.projectRoot).catch(() => null),
        skillVersion: await readUpstreamVersion(upstreamDir).catch(() => null),
      });
      const refreshed = (await sourceStore.get(binding.id)) ?? binding;

      return json({
        ok: true,
        id: body.id,
        name: binding.name,
        changed: true,
        binding: await inspectBinding(refreshed),
        note: '已切换为实时跟随：本地目录直接指向工程，工程一改这里立刻生效；切换前的本地内容已存成一条版本，可随时回滚。',
      });
    },

    /** 取消实时跟随：把链接换成一份真实副本（内容取工程侧当前版本） */
    async unfollow(request) {
      const body = (await readJsonBody(request)) ?? {};
      if (typeof body.id !== 'string' || body.id === '') return badRequest('需要 id');
      const binding = await sourceStore.get(body.id);
      if (!binding) return notFound(`没有绑定：${body.id}`);
      if (binding.upstream.mode !== 'watch') return badRequest('这个技能不是实时跟随模式。');

      let upstreamDir;
      try {
        upstreamDir = resolveUpstreamPath(binding.upstream.projectRoot, binding.upstream.relPath);
      } catch (caught) {
        return badRequest(caught?.message ?? String(caught));
      }
      if (!(await exists(upstreamDir))) return badRequest(`工程侧目录不存在，没法恢复成副本：${upstreamDir}`);

      const stat = await fs.lstat(binding.installedPath).catch(() => null);
      if (!stat) return badRequest(`本地链接不存在：${binding.installedPath}`);
      if (!stat.isSymbolicLink()) return badRequest('本地已经不是链接了，直接改回绑定模式即可。');

      const stage = `${binding.installedPath}.dsh-unfollow-stage-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
      let movedLink = null;
      try {
        await fs.mkdir(stage, { recursive: true });
        const listed = await listBundleFiles(upstreamDir);
        for (const file of listed.files) {
          const from = path.join(upstreamDir, file.rel);
          const to = path.join(stage, file.rel);
          await fs.mkdir(path.dirname(to), { recursive: true });
          await fs.copyFile(from, to);
        }
        movedLink = `${binding.installedPath}.dsh-unfollow-link-${Date.now()}`;
        await fs.rename(binding.installedPath, movedLink);
        await fs.rename(stage, binding.installedPath);
      } catch (caught) {
        await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
        if (movedLink) await fs.rename(movedLink, binding.installedPath).catch(() => {});
        return serverError(`取消跟随失败：${caught?.message ?? caught}`);
      }
      if (movedLink) await fs.rm(movedLink, { recursive: true, force: true }).catch(() => {});

      const captured = await store.capture({
        sourceKey: binding.sourceKey,
        name: binding.name,
        target: binding.installedPath,
        note: '取消实时跟随后的本地副本',
        tag: null,
      });
      await sourceStore.rebind(binding.id, { upstream: { mode: 'sync' } });
      await sourceStore.recordSync(binding.id, {
        contentHash: captured.contentHash,
        upstreamHash: captured.contentHash,
        revisionId: captured.contentHash,
        git: await readGitVersion(binding.upstream.projectRoot).catch(() => null),
        skillVersion: await readUpstreamVersion(upstreamDir).catch(() => null),
      });
      const refreshed = (await sourceStore.get(binding.id)) ?? binding;

      return json({
        ok: true,
        id: body.id,
        name: binding.name,
        changed: true,
        written: { restored: binding.installedPath, revision: captured.entry, backupRevision: null },
        binding: await inspectBinding(refreshed),
        note: '已取消实时跟随：本地现在是工程当前版本的独立副本，回到手动同步模式。',
      });
    },
  };

  return Object.assign(handlers, {
    scan,
    targetOf,
    currentManifest,
    inspectBinding,
    inspectAll,
    countStatuses,
    // 0.11.0 自动捕获引擎：宿主定时器与测试都从这里拿（不要重复构造，避免两份内存态）
    autocaptureEngine,
  });
}

/** 把处理器挂进 Connection 的鉴权栅栏（精确路由，自动随插件卸载） */
export function registerRoutes(ctx, deps) {
  const handlers = createHandlers(deps);
  const table = [
    [ROUTES.ping, ['GET'], handlers.ping],
    [ROUTES.list, ['GET'], handlers.list],
    [ROUTES.detail, ['GET'], handlers.detail],
    [ROUTES.policy, ['POST'], handlers.policy],
    [ROUTES.revisions, ['GET'], handlers.revisions],
    [ROUTES.capture, ['POST'], handlers.capture],
    [ROUTES.annotate, ['POST'], handlers.annotate],
    [ROUTES.restore, ['POST'], handlers.restore],
    [ROUTES.compare, ['GET'], handlers.compare],
    [ROUTES.export, ['POST'], handlers.export],
    [ROUTES.import, ['POST'], handlers.import],
    [ROUTES.baseline, ['POST'], handlers.baseline],
    [ROUTES.status, ['GET'], handlers.status],
    // layout 同时接受 GET（读）与 POST（写）：一个路由两种方法，
    // 客户端只需处理一处，也不必记两条路径。
    [ROUTES.layout, ['GET', 'POST'], handlers.layout],
    // 0.5.0 工程源绑定（工程里的技能包随工程版本走）
    [ROUTES.sources, ['GET'], handlers.sources],
    [ROUTES.discover, ['POST'], handlers.discover],
    [ROUTES.bind, ['POST'], handlers.bind],
    [ROUTES.unbind, ['POST'], handlers.unbind],
    [ROUTES.check, ['POST'], handlers.check],
    [ROUTES.planUpdate, ['POST'], handlers.planUpdate],
    [ROUTES.update, ['POST'], handlers.update],
    // 0.6.0 实时跟随（junction/symlink）
    [ROUTES.follow, ['POST'], handlers.follow],
    [ROUTES.unfollow, ['POST'], handlers.unfollow],
    // 0.6.1 从工程直接导入（复制一份进本机技能根）
    [ROUTES.install, ['POST'], handlers.install],
    // 0.11.0 自动捕获（来源从已有工程绑定推导）
    [ROUTES.autocapture, ['GET'], handlers.autocapture],
    [ROUTES.autocaptureSave, ['POST'], handlers.autocaptureSave],
    [ROUTES.autocaptureRun, ['POST'], handlers.autocaptureRun],
  ];
  const disposers = [];
  for (const [routePath, methods, fetch] of table) {
    disposers.push(
      ctx.connection.fetch.register({
        path: routePath,
        methods,
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            return await fetch(request);
          } catch (error) {
            try {
              ctx.logger?.error?.(`[skill-manager] ${routePath} 处理失败：${error?.stack ?? error}`);
            } catch {
              /* 忽略 */
            }
            return serverError(error);
          }
        },
      }),
    );
  }
  // 注册完成后自查一遍：ROUTES 里声明了、但没进这张表的路径，就是"界面上永远 404"的根因。
  // 把它作为返回值的一部分，宿主启动自检才能把它喊出来（而不是只数条数）。
  const registered = table.map(([routePath]) => routePath);
  const missing = Object.values(ROUTES).filter((routePath) => !registered.includes(routePath));
  return {
    handlers,
    routes: Object.values(ROUTES),
    registered,
    missing,
    dispose: () => disposers.forEach((d) => d?.()),
    autocapture: handlers.autocaptureEngine,
  };
}
