/**
 * dsh-skill-manager —— 宿主半
 *
 * 职责（P0b）：
 *   1. 装配核心库（扫描 / 策略 / 版本 / 打包），把数据目录固定到 <DSH_HOME>/skill-manager；
 *   2. 在 Connection 鉴权栅栏内注册 `/api/skill-manager.*` 精确路由，供设置页读写；
 *   3. 注册覆盖 provider，实现不改源文件的"停用/启用/仅模型/仅用户"。
 *
 * 显式约束：
 *   - **零 dsh peerDependencies**：dsh-app-boot 会对每个 @deepseek-ai/dsh-* peer 做 semver 区间检查，
 *     这里的运行环境是 0.2.0-rc.2（prerelease），踩进去只会让插件被判定不兼容而整体不加载。
 *   - 只注入 'skills' 与 'connection' 两个服务；两个都是宿主必装服务。
 *   - 所有副作用都包在 try/catch 里并记日志：插件出错不能带崩宿主启动。
 */

import path from 'node:path';
import os from 'node:os';
import { createPolicyStore } from './core/policy.js';
import { createRevisionStore } from './core/revisions.js';
import { createSourceStore } from './core/sources.js';
import { managedRoots } from './core/roots.js';
import { registerOverlay } from './host/overlay.js';
import { registerRoutes, ROUTES } from './routes.js';
import { exists, writeJsonAtomic } from './core/fsx.js';
import { DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS } from './core/autocapture.js';

export const name = 'dsh-skill-manager';
export const inject = ['skills', 'connection'];

export const PLUGIN_VERSION = '0.11.1';

function defaultHome() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function defaultDshHome() {
  return process.env.DSH_HOME || path.join(defaultHome(), '.dsh');
}

/**
 * 配置项（**故意不导出 Config**）：
 * 官方插件用 zod schema 导出 Config 做校验，而本插件的铁律是零依赖，
 * 因此配置以普通对象的默认值就地解析，宿主传什么就用什么（未传即用默认）。
 *   - dataDir          插件数据目录，默认 <DSH_HOME>/skill-manager
 *   - dshHome          覆盖 DSH_HOME（测试用）
 *   - customSkillDirs  额外扫描根（与官方 customSkillDirs 同义，仅影响本插件清单）
 *   - overlay          是否注册覆盖 provider（false = 只读模式，不改变任何技能可见性）
 *   - writeSnapshot    是否把扫描快照写到数据目录（默认关）
 */
const DEFAULT_CONFIG = Object.freeze({
  dataDir: undefined,
  dshHome: undefined,
  customSkillDirs: undefined,
  overlay: true,
  writeSnapshot: false,
});

export function apply(ctx, config = {}) {
  const options = { ...DEFAULT_CONFIG, ...(config ?? {}) };
  const dshHome = options.dshHome ?? defaultDshHome();
  const dataDir = path.resolve(options.dataDir ?? path.join(dshHome, 'skill-manager'));
  // 0.7.0：导入/同步的目标根固定为用户级技能库 <DSH_HOME>/skills
  const skillsDir = path.resolve(path.join(dshHome, 'skills'));
  const customSkillDirs = Array.isArray(options.customSkillDirs)
    ? options.customSkillDirs
    : (() => {
        const raw = process.env.DSH_CUSTOM_SKILL_DIRS;
        return raw ? raw.split(path.delimiter).filter(Boolean) : [];
      })();

  const policy = createPolicyStore({ dataDir });
  const store = createRevisionStore({ dataDir });
  // 0.5.0 工程源绑定：只记「装好的这份来自哪个工程」，真正的同步走 store 的 capture/restore
  const sources = createSourceStore({ dataDir });
  const rootsOf = () => managedRoots({ cwd: process.cwd(), customSkillDirs });

  let overlay = null;
  if (options.overlay !== false) {
    try {
      overlay = registerOverlay(ctx, { policy, logger: ctx.logger ?? console });
    } catch (error) {
      ctx.logger?.error?.(`[skill-manager] 覆盖 provider 注册失败（"停用"将不生效）：${error?.stack ?? error}`);
    }
  }

  const routes = registerRoutes(ctx, {
    dataDir,
    skillsDir,
    policy,
    store,
    sources,
    rootsOf,
    rootsFor: (cwd) => managedRoots({ cwd, customSkillDirs }),
    overlay,
    officialCatalog: async () => {
      try {
        return await ctx.skills.snapshot({ cwd: process.cwd() });
      } catch (error) {
        ctx.logger?.warn?.(`[skill-manager] 读取官方技能目录失败：${error?.message ?? error}`);
        return null;
      }
    },
    onPolicyChanged: ({ sourceKey, name, policy: policyId }) => {
      ctx.logger?.info?.(`[skill-manager] 策略更新 ${sourceKey}/${name} → ${policyId}（下一个模型步生效）`);
      overlay?.invalidate();
    },
    version: PLUGIN_VERSION,
    logger: ctx.logger ?? null,
  });

  // 只读自检：确认插件装配完成、路由可用、磁盘清单与官方目录都读得到。
  // 这里**真的调用处理器**（而不是只打印配置），因此能在宿主进程里验证接线。
  ctx.effect(() => {
    let disposed = false;
    (async () => {
      try {
        const state = await policy.raw();
        const overrides = Object.values(state.overrides ?? {}).reduce((n, byName) => n + Object.keys(byName).length, 0);
        ctx.logger?.info?.(
          `[skill-manager] 已装载 v${PLUGIN_VERSION}：${routes.registered.length} 条路由已注册、` +
            `${overrides} 条策略覆盖、数据目录 ${dataDir}`,
        );

        // 自检必须能发现"路由漏注册"。之前这里只打印条数，ROUTES 里有 layout 而注册表里
        // 没有时，日志看上去一切正常，界面上却永远 404 —— 只在真实宿主里才能发现。
        if (routes.missing.length > 0) {
          ctx.logger?.error?.(
            `[skill-manager] 路由漏注册：${routes.missing.join(', ')}。`
              + '这些路径在 ROUTES 里存在但没有挂到 connection.fetch，界面上会表现为 HTTP 404。',
          );
        }

        const ping = await routes.handlers.ping(new Request('http://127.0.0.1/api/skill-manager.ping'));
        const pingBody = await ping.json();
        const list = await routes.handlers.list(new Request('http://127.0.0.1/api/skill-manager.list'));
        const listBody = await list.json();
        ctx.logger?.info?.(
          `[skill-manager] 自检：ping=${pingBody.ok ? 'ok' : 'fail'}、磁盘技能 ${listBody.skills.length} 个、` +
            `非法条目 ${listBody.invalid.length} 个、官方目录 ${
              listBody.official.available ? `${listBody.official.count} 个（差异 ${listBody.official.items.length} 处）` : '不可读'
            }、` +
            `覆盖生效 ${listBody.overlay.active.length} 条（全局注册=${listBody.overlay.global === true}）`,
        );
        const names = listBody.skills.filter((s) => s.policyId === 'disabled').map((s) => s.name);
        if (names.length) ctx.logger?.info?.(`[skill-manager] 当前被停用：${names.join(', ')}`);

        if (options.writeSnapshot) {
          const inv = await routes.handlers.scan();
          if (!disposed) await writeJsonAtomic(path.join(dataDir, 'last-scan.json'), inv);
        }
      } catch (error) {
        ctx.logger?.warn?.(`[skill-manager] 自检失败：${error?.message ?? error}`);
      }
    })();

    // 0.11.0 自动捕获：只对「已经有工程来源绑定」的技能目录生效——定时扫这些目录，
    // 发现新技能就自动导入 ~/.dsh/skills 并绑定。首轮延后 8 秒，避开宿主启动高峰。
    let autoTimer = null;
    let autoBoot = null;
    const autoTick = async () => {
      if (disposed) return;
      try {
        const config = await routes.autocapture.raw();
        if (!config.enabled) return;
        const result = await routes.autocapture.run({ reason: 'timer' });
        if (result.imported.length > 0) {
          ctx.logger?.info?.(
            `[skill-manager] 自动导入 ${result.imported.length} 个技能：${result.imported.map((i) => i.name).join(', ')}`,
          );
        }
      } catch (error) {
        ctx.logger?.warn?.(`[skill-manager] 自动捕获失败：${error?.message ?? error}`);
      }
    };
    (async () => {
      try {
        const config = await routes.autocapture.raw();
        const intervalMs = Math.max(MIN_INTERVAL_MS, config.intervalMs || DEFAULT_INTERVAL_MS);
        autoTimer = setInterval(() => {
          void autoTick();
        }, intervalMs);
        autoTimer.unref?.();
      } catch {
        /* 配置读不到就用默认值跳过：下一轮由手动触发兜底 */
      }
    })();
    // 首跑等 45 秒：首次开启时往往有成批的待导入技能（真实数据里一次 37 个），
    // 留出一点时间让人在面板里先看一眼、必要时先关掉。
    autoBoot = setTimeout(() => {
      void autoTick();
    }, 45000);
    autoBoot.unref?.();

    return () => {
      disposed = true;
      if (autoTimer) clearInterval(autoTimer);
      if (autoBoot) clearTimeout(autoBoot);
      try {
        routes.dispose();
      } catch {
        /* 忽略 */
      }
      try {
        overlay?.dispose();
      } catch {
        /* 忽略 */
      }
    };
  }, 'skill-manager: startup self-check');
}

/** 供排障使用：确认数据目录是否已经建好 */
export async function installed({ dshHome = defaultDshHome() } = {}) {
  const dataDir = path.join(dshHome, 'skill-manager');
  return { dataDir, exists: await exists(dataDir) };
}
