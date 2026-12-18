/**
 * autocapture.js —— 「有过工程来源的就自动导入」
 *
 * 需求（用户 2026-12-17）：
 *   只在 sources.json 里出现过工程来源的技能目录（upstream.projectRoot + relPath 的父目录）才参与自动捕获；
 *   目录里出现的新技能包（子目录含 SKILL.md，且 frontmatter 合法）→ 自动复制进 ~/.dsh/skills → 自动绑定为复制类模式（auto）。
 *   不新增来源配置：来源完全从已有绑定推导，所以「有过工程来源」等价于「本机已有绑定记录」。
 *
 * 设计约束：
 *   - 幂等：已绑定（user-dsh::name）或用户级技能库里已有同名目录的技能一律跳过，不覆盖、不改写；
 *   - 复用：真正的导入/绑定走 routes 里已有的 install / bind 处理器（同一套校验、落盘、回滚语义），本模块只做发现与编排；
 *   - 只读推导：不修改 sources.json 里的既有绑定；新绑定由 bind 处理器写入；
 *   - 失败不致命：单个候选失败记入日志并继续下一个；整轮结果写入 <dataDir>/autocapture.json。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { exists, readJson, readText, writeJsonAtomic } from './fsx.js';
import { parseSkillDocument } from './frontmatter.js';
import { bindingId } from './sources.js';

export const AUTOCAPTURE_FILE = 'autocapture.json';
export const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
export const MIN_INTERVAL_MS = 30 * 1000;
export const MAX_LOG = 100;
const USER_SOURCE_KEY = 'user-dsh';

function normalize(raw) {
  const base = {
    version: 1,
    enabled: true,
    intervalMs: DEFAULT_INTERVAL_MS,
    lastRunAt: null,
    lastResult: null,
    log: [],
  };
  if (!raw || typeof raw !== 'object') return base;
  const intervalMs = Number.isFinite(raw.intervalMs) ? Math.max(MIN_INTERVAL_MS, Math.trunc(raw.intervalMs)) : DEFAULT_INTERVAL_MS;
  return {
    ...base,
    enabled: raw.enabled !== false,
    intervalMs,
    lastRunAt: typeof raw.lastRunAt === 'number' ? raw.lastRunAt : null,
    lastResult: raw.lastResult && typeof raw.lastResult === 'object' ? raw.lastResult : null,
    log: Array.isArray(raw.log) ? raw.log.slice(0, MAX_LOG) : [],
  };
}

function majority(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = 'auto';
  let bestN = 0;
  for (const [v, n] of counts) {
    if (n > bestN) {
      best = v;
      bestN = n;
    }
  }
  return best;
}

/**
 * @param {object} deps
 * @param {string} deps.dataDir                    插件数据目录
 * @param {string} deps.skillsDir                  用户级技能库（~/.dsh/skills）
 * @param {object} deps.sourceStore                createSourceStore 的返回值
 * @param {(name:string, body:object)=>Promise<{status:number, body:any}>} deps.call  调用 routes 里已有的处理器
 * @param {object} [deps.logger]
 */
export function createAutocapture({ dataDir, skillsDir, sourceStore, call, logger = null }) {
  const file = path.join(dataDir, AUTOCAPTURE_FILE);
  let running = null;

  async function raw() {
    return normalize(await readJson(file, null));
  }

  async function save(patch = {}) {
    const state = await raw();
    const next = {
      ...state,
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : state.enabled,
      intervalMs: Number.isFinite(patch.intervalMs)
        ? Math.max(MIN_INTERVAL_MS, Math.trunc(patch.intervalMs))
        : state.intervalMs,
    };
    await writeJsonAtomic(file, next);
    return next;
  }

  /**
   * 从已有绑定推导「工程侧技能目录」。同一工程下同一技能库目录只算一次；
   * 绑定模式取该目录下既有绑定的多数派（watch 在绑定阶段不被接受，会按 auto 绑定）。
   */
  async function projectSkillDirs(bindings = null) {
    const list = bindings ?? (await sourceStore.list());
    const map = new Map();
    for (const b of list) {
      const up = b?.upstream;
      if (!up || typeof up.projectRoot !== 'string' || typeof up.relPath !== 'string') continue;
      const parentRel = path.posix.dirname(up.relPath);
      const dir = path.resolve(up.projectRoot, parentRel === '.' ? '' : parentRel);
      const key = dir.toLowerCase();
      let rec = map.get(key);
      if (!rec) {
        rec = { dir, projectRoot: up.projectRoot, relDir: parentRel, label: up.label, modes: [], count: 0 };
        map.set(key, rec);
      }
      rec.count += 1;
      if (up.mode) rec.modes.push(up.mode);
    }
    return [...map.values()].map((rec) => ({
      dir: rec.dir,
      projectRoot: rec.projectRoot,
      relDir: rec.relDir,
      label: rec.label || path.basename(rec.projectRoot),
      mode: majority(rec.modes),
      count: rec.count,
    }));
  }

  /** 只算不写：哪些目录、哪些待导入、哪些被跳过 */
  async function plan() {
    const bindings = await sourceStore.list();
    const dirs = await projectSkillDirs(bindings);
    const boundIds = new Set(bindings.map((b) => b.id));
    const candidates = [];
    const skipped = [];
    const seen = new Set();
    for (const d of dirs) {
      let entries;
      try {
        entries = await fs.readdir(d.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const upDir = path.join(d.dir, e.name);
        const skillFile = path.join(upDir, 'SKILL.md');
        // eslint-disable-next-line no-await-in-loop
        if (!(await exists(skillFile))) continue;
        // eslint-disable-next-line no-await-in-loop
        const text = await readText(skillFile, null);
        if (text === null) {
          skipped.push({ name: e.name, dir: upDir, reason: 'unreadable', message: '读不了 SKILL.md' });
          continue;
        }
        let parsed;
        try {
          parsed = parseSkillDocument(text, { path: skillFile });
        } catch (caught) {
          skipped.push({ name: e.name, dir: upDir, reason: 'invalid', message: caught?.message ?? String(caught) });
          continue;
        }
        if (!parsed?.ok) {
          skipped.push({ name: e.name, dir: upDir, reason: 'invalid', message: parsed?.message ?? '解析失败' });
          continue;
        }
        const name = parsed.skill.name;
        if (seen.has(name)) continue;
        seen.add(name);
        const relPath = path.relative(d.projectRoot, upDir).split(path.sep).join('/');
        if (boundIds.has(bindingId(USER_SOURCE_KEY, name))) {
          skipped.push({ name, reason: 'already-bound' });
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        if (await exists(path.join(skillsDir, name))) {
          skipped.push({ name, reason: 'exists' });
          continue;
        }
        candidates.push({ name, projectRoot: d.projectRoot, relPath, dir: upDir, label: d.label, mode: d.mode });
      }
    }
    return { dirs, candidates, skipped };
  }

  /** 跑一轮：导入 + 绑定 + 记日志。并发的第二次调用直接复用在跑的那一轮 */
  async function run({ reason = 'manual' } = {}) {
    if (running) return running;
    running = (async () => {
      const startedAt = Date.now();
      const state = await raw();
      const p = await plan();
      const imported = [];
      const failed = [];
      for (const c of p.candidates) {
        // eslint-disable-next-line no-await-in-loop
        const installed = await call('install', { projectRoot: c.projectRoot, relPath: c.relPath });
        if (!installed.body?.ok) {
          const message = installed.body?.message ?? `导入失败（HTTP ${installed.status}）`;
          failed.push({ name: c.name, relPath: c.relPath, stage: 'install', message });
          // eslint-disable-next-line no-continue
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        const bound = await call('bind', {
          sourceKey: USER_SOURCE_KEY,
          name: c.name,
          projectRoot: c.projectRoot,
          relPath: c.relPath,
          mode: c.mode === 'sync' ? 'sync' : 'auto',
          label: c.label,
        });
        imported.push({
          name: c.name,
          source: c.projectRoot,
          relPath: c.relPath,
          fileCount: installed.body?.installed?.fileCount ?? 0,
          bound: !!bound.body?.ok,
          bindMessage: bound.body?.ok ? null : (bound.body?.message ?? `绑定失败（HTTP ${bound.status}）`),
        });
      }
      const endedAt = Date.now();
      const result = {
        at: endedAt,
        ms: endedAt - startedAt,
        reason,
        imported,
        failed,
        skipped: p.skipped,
        dirs: p.dirs.map((d) => d.dir),
      };
      const newLog = [
        ...result.imported.map((i) => ({ at: endedAt, action: 'imported', name: i.name, source: i.source, relPath: i.relPath, bound: i.bound, message: null })),
        ...result.failed.map((f) => ({ at: endedAt, action: 'failed', name: f.name, source: f.relPath, bound: false, message: f.message })),
      ];
      const next = { ...state, lastRunAt: endedAt, lastResult: result, log: [...newLog, ...state.log].slice(0, MAX_LOG) };
      await writeJsonAtomic(file, next);
      if (result.imported.length + result.failed.length > 0) {
        logger?.info?.(`[skill-manager] 自动捕获：导入 ${result.imported.length} 个，失败 ${result.failed.length} 个`);
      }
      return result;
    })();
    try {
      return await running;
    } finally {
      running = null;
    }
  }

  /** 给界面看的摘要：配置 + 推导出的目录 + 待导入 + 最近日志 */
  async function summary() {
    const state = await raw();
    const p = await plan();
    return {
      ...state,
      dirs: p.dirs,
      pending: p.candidates.map((c) => ({ name: c.name, relPath: c.relPath, source: c.projectRoot })),
      skipped: p.skipped,
    };
  }

  return { raw, save, plan, run, summary, projectSkillDirs, file };
}
