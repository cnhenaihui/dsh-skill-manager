/**
 * dsh-skill-manager —— 浏览器半（设置页 · 技能管理）
 *
 * 设计原则（v0.3）：**默认只给一屏能看完的东西**。
 *   1. 一屏一览：每行 = 技能名 + 一行描述 + 来源/版本/时间。原来 10 列的表格收进这一行。
 *   2. 按需展开：点一行展开版本历史、差异、SKILL.md 原文；同一时刻只展开一个。
 *   3. 低频入口收纳：导入进对话框；诊断（被官方丢弃的条目 / 扫描告警 / 覆盖层状态）折叠到底部。
 *   4. 只常驻有意义的操作：主按钮「导入」「导出全部」，其余操作出现在其上下文里。
 *   5. 零运行时依赖：图标是内联 SVG，样式全部用宿主语义令牌（--dsw-*）并带兜底值，
 *      不 require 任何官方包，不改变 README §5.5 的装载约束。
 *
 * 数据全部来自宿主 `/api/skill-manager.*` 精确路由（Connection 的 cookie 鉴权栅栏内）。
 */

window.__ModuleLoader__.load({
  id: '@cnhenaihui/dsh-skill-manager',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useRef, useCallback } = React;

    const R = {
      ping: '/api/skill-manager.ping',
      list: '/api/skill-manager.list',
      detail: '/api/skill-manager.detail',
      policy: '/api/skill-manager.policy',
      capture: '/api/skill-manager.capture',
      annotate: '/api/skill-manager.annotate',
      restore: '/api/skill-manager.restore',
      compare: '/api/skill-manager.compare',
      export: '/api/skill-manager.export',
      import: '/api/skill-manager.import',
      baseline: '/api/skill-manager.baseline',
      status: '/api/skill-manager.status',
      layout: '/api/skill-manager.layout',
      // 0.5.0 工程技能源：技能与「正在开发的工程里的技能包」之间的绑定与同步
      sources: '/api/skill-manager.sources',
      discover: '/api/skill-manager.discover',
      bind: '/api/skill-manager.bind',
      unbind: '/api/skill-manager.unbind',
      check: '/api/skill-manager.check',
      planUpdate: '/api/skill-manager.plan-update',
      update: '/api/skill-manager.update',
      // 0.6.0 实时跟随：把本地目录换成指向工程的链接，工程一改本地立刻是新的
      follow: '/api/skill-manager.follow',
      unfollow: '/api/skill-manager.unfollow',
      // 0.6.1 从工程直接导入：本地没有同名技能时，一步装进来
      install: '/api/skill-manager.install',
      // 0.11.0 自动捕获：有过工程来源的技能自动导入 ~/.dsh/skills
      autocapture: '/api/skill-manager.autocapture',
      autocaptureSave: '/api/skill-manager.autocapture-save',
      autocaptureRun: '/api/skill-manager.autocapture-run',
    };

    /**
     * 工程来源的状态 → 界面上的说法与色调。
     * 文案要点：永远先说「影响是什么」，再说「你能不能点」。
     */
    const SOURCE_STATUS = {
      synced: { tone: 'ok', label: '已同步', hint: '本地与工程侧内容一致' },
      'upstream-changed': { tone: 'warn', label: '有更新', hint: '工程侧比本地新，可以一键同步' },
      'local-changed': { tone: 'muted', label: '本地改过', hint: '本地内容改动过；同步会以工程侧为准' },
      conflict: { tone: 'warn', label: '需确认', hint: '两边都改过，同步前先看差异' },
      'missing-upstream': { tone: 'muted', label: '工程里没了', hint: '工程目录里找不到这个技能了' },
      'missing-installed': { tone: 'err', label: '本地缺失', hint: '本地技能目录不见了' },
      'link-broken': { tone: 'warn', label: '跟随已断开', hint: '本地原本是指向工程的链接，链接失效了；可按差异重新同步' },
      error: { tone: 'err', label: '检查失败', hint: '检查过程出错，详情见提示' },
    };

    /**
     * 三种同步模式 —— 用户在绑定面板里能直接选，选完就能在行里一路走到底。
     * 默认 auto：绑定即生效，不需要人再记得点。
     */
    const BINDING_MODES = [
      { id: 'auto', label: '自动同步', hint: '每次打开/检查时，工程有新版本就自动拉平（先存本地版本）' },
      { id: 'sync', label: '手动同步', hint: '检测到新版本后，点「同步」才更新' },
      { id: 'watch', label: '实时跟随', hint: '本地目录直接指向工程（快捷方式）；ds 里永远是该工程当前内容' },
    ];
    const BINDING_MODE_MAP = Object.fromEntries(BINDING_MODES.map((m) => [m.id, m]));

    const POLICIES = [
      { id: 'follow', label: '跟随文件', short: '跟随文件', hint: '由 SKILL.md 的 frontmatter 决定', tone: 'soft' },
      { id: 'enabled', label: '启用', short: '启用', hint: '模型与用户都可用', tone: 'ok' },
      { id: 'userOnly', label: '仅用户可调用', short: '仅用户', hint: '不出现在模型技能目录，仍可用 /名字 调用', tone: 'soft' },
      { id: 'modelOnly', label: '仅模型可调用', short: '仅模型', hint: '不出现在 / 菜单', tone: 'soft' },
      { id: 'disabled', label: '停用', short: '已停用', hint: '两路都不可见', tone: 'off' },
    ];
    const POLICY_MAP = Object.fromEntries(POLICIES.map((p) => [p.id, p]));

    const FILTERS = [
      { id: 'all', label: '全部' },
      { id: 'disabled', label: '已停用' },
      { id: 'dirty', label: '有未捕获改动' },
      { id: 'missing', label: '未建基线' },
      { id: 'issue', label: '有提示' },
    ];

    /** 虚拟组 id，与 lib/core/layout.js 的 UNGROUPED 保持一致。 */
    const UNGROUPED = '__ungrouped';

    /**
     * 前端只做"把顺序算出来"，不做排序语义判断 —— 语义全在 lib/core/layout.js，
     * 那里有离线测试覆盖。这里保留同一套纯函数的最小副本，是因为 Client 半
     * 无法 import 宿主的 ESM 模块（浏览器侧没有文件系统）。
     */
    function sortKeysByOrder(keys, order) {
      const rank = new Map();
      (order ?? []).forEach((key, index) => {
        if (!rank.has(key)) rank.set(key, index);
      });
      const UNRANKED = Number.MAX_SAFE_INTEGER;
      return keys
        .map((key, index) => ({ key, index, rank: rank.has(key) ? rank.get(key) : UNRANKED }))
        .sort((a, b) => (a.rank === b.rank ? a.index - b.index : a.rank - b.rank))
        .map((entry) => entry.key);
    }

    function moveInList(list, key, targetKey, after) {
      const from = list.indexOf(key);
      if (from < 0 || key === targetKey) return list.slice();
      const rest = list.filter((k) => k !== key);
      const at = rest.indexOf(targetKey);
      if (at < 0) return [...rest, key];
      rest.splice(after ? at + 1 : at, 0, key);
      return rest;
    }

    /**
     * 判断鼠标落在目标元素的上半区还是下半区。
     *
     * 测量失败（元素不可见、rect 全 0、没有 clientY）时返回 null，由调用方决定默认值。
     * **不能把 0 坐标当成真实位置**：隐藏元素会被一律判成 before，
     * 而拖拽失效最难查的一种表现就是"怎么拖都插在最前面"。
     */
    function edgeAt(element, clientY) {
      if (!element || typeof element.getBoundingClientRect !== 'function') return null;
      if (typeof clientY !== 'number' || !(clientY > 0)) return null;
      const box = element.getBoundingClientRect();
      if (!(box.height > 0)) return null;
      return clientY < box.top + box.height / 2 ? 'before' : 'after';
    }

    /* ---------------- 图标（内联 SVG，零依赖，线性 1.1px 与宿主体例一致） ---------------- */

    function svg(paths, size) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, paths.map((d, i) => h('path', { key: i, d })));
    }
    const IconChevron = (p) => svg(['M6 4l4 4-4 4'], (p && p.size) || 11);
    const IconRefresh = (p) => svg(['M13 8a5 5 0 1 1-1.47-3.54', 'M13.2 2.9v2.5h-2.5'], (p && p.size) || 14);
    const IconImport = (p) => svg(['M8 11V2.8', 'M5 5.8 8 2.8l3 3', 'M2.8 10.5v1.8c0 .8.6 1.4 1.4 1.4h7.6c.8 0 1.4-.6 1.4-1.4v-1.8'], (p && p.size) || 14);
    const IconExport = (p) => svg(['M8 2.8V11', 'M5 8l3 3 3-3', 'M2.8 10.5v1.8c0 .8.6 1.4 1.4 1.4h7.6c.8 0 1.4-.6 1.4-1.4v-1.8'], (p && p.size) || 14);
    const IconSearch = (p) => svg(['M7.2 2.8a4.4 4.4 0 1 1 0 8.8 4.4 4.4 0 0 1 0-8.8Z', 'M10.4 10.4 13.4 13.4'], (p && p.size) || 13);
    const IconWarning = (p) => svg(['M8 2.8 13.8 12.8H2.2L8 2.8Z', 'M8 6.6v2.5', 'M8 11.1v.2'], (p && p.size) || 14);
    // 拖动手柄：两列小圆点，是"可拖动"最通用的视觉信号
    const IconGrip = (p) => h('svg', {
      width: (p && p.size) || 12,
      height: (p && p.size) || 12,
      viewBox: '0 0 16 16',
      fill: 'currentColor',
      'aria-hidden': 'true',
      focusable: 'false',
    }, [3.2, 8, 12.8].flatMap((cy) => [-2.6, 2.6].map((cx) => h('circle', {
      key: `${cy}:${cx}`, cx: 8 + cx, cy, r: 1.15,
    }))));
    const IconFolder = (p) => svg(['M2.2 5.4c0-.8.6-1.4 1.4-1.4h2.6l1.4 1.6h4.8c.8 0 1.4.6 1.4 1.4v4.6c0 .8-.6 1.4-1.4 1.4H3.6c-.8 0-1.4-.6-1.4-1.4V5.4Z'], (p && p.size) || 13);
    const IconPlus = (p) => svg(['M8 3.4v9.2', 'M3.4 8h9.2'], (p && p.size) || 13);
    const IconTrash = (p) => svg(['M3.4 4.6h9.2', 'M6.4 4.6V3.2h3.2v1.4', 'M4.8 4.6l.6 8.2h5.2l.6-8.2'], (p && p.size) || 12);
    const IconClose = (p) => svg(['M4 4l8 8', 'M12 4l-8 8'], (p && p.size) || 12);
    // 链环：表示"这个技能与工程里的目录绑定"
    const IconLink = (p) => svg([
      'M6.6 9.4a2.6 2.6 0 0 0 3.7 0l1.9-1.9a2.6 2.6 0 0 0-3.7-3.7l-1 .9',
      'M9.4 6.6a2.6 2.6 0 0 0-3.7 0L3.8 8.5a2.6 2.6 0 0 0 3.7 3.7l1-.9',
    ], (p && p.size) || 13);
    // 侧栏入口：一本翻开的技能手册
    const SkillIcon = (p) => h('svg', {
      width: (p && p.size) || 18,
      height: (p && p.size) || 18,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    }, [
      h('path', { key: 'a', d: 'M4 5.2c2.6-.9 5.2-.7 8 .9v12.2c-2.8-1.6-5.4-1.8-8-.9V5.2Z' }),
      h('path', { key: 'b', d: 'M20 5.2c-2.6-.9-5.2-.7-8 .9v12.2c2.8-1.6 5.4-1.8 8-.9V5.2Z' }),
    ]);

    /* ---------------- 小工具 ---------------- */

    function fmtBytes(n) {
      if (typeof n !== 'number') return '-';
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / 1024 / 1024).toFixed(2)} MB`;
    }

    function fmtTime(ms) {
      if (!ms) return '-';
      const d = new Date(ms);
      const p = (x) => String(x).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    /** 相对时间：列表里「2 小时前」比完整时间戳更好扫读 */
    function relTime(ms) {
      if (!ms) return '';
      const diff = Date.now() - ms;
      if (diff < 0) return fmtTime(ms);
      if (diff < 60e3) return '刚刚';
      if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
      if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} 小时前`;
      if (diff < 172800e3) return '昨天';
      if (diff < 7 * 86400e3) return `${Math.floor(diff / 86400e3)} 天前`;
      const d = new Date(ms);
      return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}`;
    }

    async function api(path, options) {
      const response = await fetch(path, { credentials: 'same-origin', ...(options ?? {}) });
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const body = await response.json();
          if (body && body.message) message = body.message;
        } catch {
          /* 非 JSON 错误体 */
        }
        throw new Error(message);
      }
      return response.json();
    }

    async function postJson(path, body) {
      return api(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    async function downloadZip(items, filename) {
      const response = await fetch(R.export, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items }),
      });
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const body = await response.json();
          if (body && body.message) message = body.message;
        } catch {
          /* 忽略 */
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename ?? 'skills.zip';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }

    const rowKey = (skill) => `${skill.sourceKey}::${skill.name}`;

    /** 从 rowKey 反解技能名（`sourceKey::name`），只用于提示文案。 */
    const skillNameFromKey = (key) => {
      const text = String(key ?? '');
      const at = text.indexOf('::');
      return at >= 0 ? text.slice(at + 2) : text;
    };

    /* ---------------- 样式（注入一次，全部挂在 .skm- 命名空间下） ---------------- */

    function installStyle() {
      if (typeof document === 'undefined') return () => {};
      // 每次装载都换一份新样式：热重载/重挂载时不会残留旧规则，也不会互删对方的 style 标签
      document.querySelectorAll('style[data-plugin="dsh-skill-manager"]').forEach((node) => node.remove());
      const style = document.createElement('style');
      style.dataset.plugin = 'dsh-skill-manager';
      style.textContent = `
.skm-root {
  --skm-label: var(--dsw-alias-label-primary, #1f2329);
  --skm-label-2: var(--dsw-alias-label-secondary, #5c6370);
  --skm-label-3: var(--dsw-alias-label-tertiary, #8b929e);
  --skm-border-1: var(--dsw-alias-border-l1, #eceef1);
  --skm-border-2: var(--dsw-alias-border-l2, #e2e5ea);
  --skm-border-3: var(--dsw-alias-border-l3, #d5d9e0);
  --skm-layer-1: var(--dsw-alias-bg-layer-1, #f7f8fa);
  --skm-layer-2: var(--dsw-alias-bg-layer-2, #eef0f4);
  --skm-hover: var(--dsw-alias-interactive-bg-hover, rgba(20, 24, 32, .05));
  --skm-brand: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4d6bfe));
  --skm-brand-fg: var(--dsw-alias-label-primary-foreground, #fff);
  --skm-ok: var(--dsw-alias-state-success-primary, #16a34a);
  --skm-warn: var(--dsw-alias-state-warn-primary, #c2740a);
  --skm-err: var(--dsw-alias-state-error-primary, #dc2626);
  --skm-radius-sm: var(--dsw-radius-sm, 6px);
  --skm-radius-md: var(--dsw-radius-md, 8px);
  --skm-elevation: var(--dsw-elevation-prominent, 0 8px 28px rgba(16, 20, 28, .18));
  --skm-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  display: block;
  height: 100%;
  overflow: auto;
  padding: 30px 34px 64px;
  color: var(--skm-label);
  font-size: 13px;
  line-height: 1.55;
}
.skm-page {
  width: 100%;
  max-width: 1020px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
}
.skm-root *, .skm-root *::before, .skm-root *::after { box-sizing: border-box; }
.skm-root button, .skm-root input, .skm-root select, .skm-root textarea { font-family: inherit; font-size: inherit; color: inherit; }
.skm-root button { cursor: pointer; }
.skm-root button:disabled { cursor: not-allowed; opacity: .45; }
.skm-root :focus-visible { outline: 2px solid var(--skm-brand); outline-offset: 1px; }

/* 页头 */
.skm-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.skm-head h2 { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: -.01em; }
.skm-head .skm-meta { margin: 4px 0 0; color: var(--skm-label-3); font-size: 12px; }
.skm-head-actions { display: flex; align-items: center; gap: 6px; flex: none; }

/* 按钮 */
.skm-btn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 28px; padding: 0 10px; border: none; border-radius: var(--skm-radius-sm); background: transparent; color: inherit; font-size: 12px; white-space: nowrap; }
.skm-btn:hover:not(:disabled) { background: var(--skm-hover); }
.skm-btn.outline { border: .5px solid var(--skm-border-3); }
.skm-btn.primary { background: var(--skm-brand); color: var(--skm-brand-fg); }
.skm-btn.primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--skm-brand)); }
.skm-btn.quiet { color: var(--skm-label-2); }
.skm-btn.icon-only { width: 28px; padding: 0; color: var(--skm-label-2); }
.skm-btn.sm { height: 24px; padding: 0 7px; font-size: 11.5px; }
.skm-btn.danger:hover:not(:disabled) { color: var(--skm-err); background: color-mix(in srgb, var(--skm-err) 10%, transparent); }

/* 工具条 */
.skm-toolbar { display: flex; align-items: center; gap: 8px; margin-top: 14px; flex-wrap: wrap; }
.skm-search { flex: 1 1 200px; min-width: 150px; display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 9px; border: .5px solid var(--skm-border-2); border-radius: var(--skm-radius-sm); color: var(--skm-label-3); }
.skm-search:focus-within { border-color: var(--skm-brand); }
.skm-search input { flex: 1; min-width: 0; height: 100%; border: none; outline: none; background: transparent; font-size: 12.5px; }
.skm-search input::placeholder { color: var(--skm-label-3); }
.skm-select { height: 30px; padding: 0 6px; border: .5px solid var(--skm-border-2); border-radius: var(--skm-radius-sm); background: transparent; color: var(--skm-label-2); font-size: 12px; }
.skm-spacer { flex: 1; }
.skm-selbar { display: flex; align-items: center; gap: 2px; font-size: 11.5px; color: var(--skm-label-2); }

/* 提示条 */
.skm-banner { display: flex; align-items: center; gap: 10px; margin-top: 14px; padding: 9px 12px; border-radius: var(--skm-radius-md); background: color-mix(in srgb, var(--skm-warn) 12%, transparent); color: var(--skm-warn); font-size: 12px; }
.skm-banner .skm-banner-text { flex: 1; color: var(--skm-label-2); }
.skm-banner strong { color: var(--skm-warn); font-weight: 600; }
.skm-banner .skm-btn { color: var(--skm-warn); border-color: currentColor; }
.skm-alert { display: flex; align-items: flex-start; gap: 8px; margin-top: 12px; padding: 8px 10px; border-radius: var(--skm-radius-sm); font-size: 12px; }
.skm-alert.err { background: color-mix(in srgb, var(--skm-err) 12%, transparent); color: var(--skm-err); }
.skm-alert.ok { background: color-mix(in srgb, var(--skm-ok) 12%, transparent); color: var(--skm-ok); }
.skm-alert .skm-alert-text { flex: 1; color: var(--skm-label); }
.skm-alert .skm-btn.icon-only { width: 22px; height: 22px; color: inherit; }

/* 列表 */
.skm-list { list-style: none; margin: 14px 0 0; padding: 0; border-top: .5px solid var(--skm-border-1); }
.skm-row { border-bottom: .5px solid var(--skm-border-1); }
/* 工程来源需要处理的技能：左侧细色条，扫一眼就能找到 */
.skm-row.src-warn .skm-row-line { box-shadow: inset 2px 0 0 0 var(--skm-warn); }
.skm-row.src-err .skm-row-line { box-shadow: inset 2px 0 0 0 var(--skm-err); }
.skm-row-line { display: flex; align-items: flex-start; gap: 8px; padding: 10px 6px; border-radius: var(--skm-radius-sm); }
.skm-row-line:hover { background: color-mix(in srgb, var(--skm-label) 3%, transparent); }
.skm-check { flex: none; width: 14px; height: 14px; margin: 4px 0 0 2px; accent-color: var(--skm-brand); }
.skm-row-main { flex: 1; min-width: 0; display: flex; align-items: flex-start; gap: 6px; padding: 0; border: none; background: transparent; text-align: left; }
.skm-chev { flex: none; margin-top: 3px; color: var(--skm-label-3); display: inline-flex; transition: transform .15s ease; }
.skm-row.open .skm-chev { transform: rotate(90deg); }
.skm-body { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.skm-title-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.skm-title { font-weight: 600; font-size: 13px; }
.skm-desc { color: var(--skm-label-2); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.skm-meta-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: var(--skm-label-3); font-size: 11px; }
.skm-dot { width: 5px; height: 5px; border-radius: 50%; background: currentColor; display: inline-block; flex: none; }
.skm-side { display: flex; align-items: center; gap: 6px; flex: none; padding-top: 1px; }
.skm-badge { font-size: 10px; padding: 0 5px; border-radius: 4px; white-space: nowrap; }
.skm-badge.warn { background: color-mix(in srgb, var(--skm-warn) 16%, transparent); color: var(--skm-warn); }
.skm-badge.ok { background: color-mix(in srgb, var(--skm-ok) 16%, transparent); color: var(--skm-ok); }
.skm-badge.err { background: color-mix(in srgb, var(--skm-err) 16%, transparent); color: var(--skm-err); }
.skm-badge.muted { background: var(--skm-layer-2); color: var(--skm-label-2); }

/* 分组 */
.skm-groups { margin-top: 14px; border-top: .5px solid var(--skm-border-1); }
.skm-group { border-bottom: .5px solid var(--skm-border-1); }
.skm-group-head { display: flex; align-items: center; gap: 7px; padding: 7px 2px 6px; }
.skm-group-toggle { display: flex; align-items: center; gap: 7px; min-width: 0; padding: 0; border: none; background: transparent; color: var(--skm-label); text-align: left; }
.skm-group-toggle .skm-chev { margin-top: 0; }
.skm-group.closed .skm-group-toggle .skm-chev { transform: none; }
.skm-group.open .skm-group-toggle .skm-chev { transform: rotate(90deg); }
.skm-group-name { font-weight: 600; font-size: 12.5px; }
.skm-group-count { color: var(--skm-label-3); font-size: 11px; }
.skm-group-acts { display: flex; align-items: center; gap: 2px; margin-left: auto; opacity: 0; transition: opacity .12s ease; }
.skm-group-head:hover .skm-group-acts, .skm-group-acts:focus-within { opacity: 1; }
.skm-group-body { padding-left: 2px; }
.skm-group-empty { padding: 6px 2px 10px 22px; color: var(--skm-label-3); font-size: 11.5px; }
.skm-group.ungrouped .skm-group-name { color: var(--skm-label-2); font-weight: 500; }

/* 整理（拖动排序）模式 */
.skm-organize { margin-top: 10px; padding: 9px 10px; border: .5px solid color-mix(in srgb, var(--skm-brand) 34%, var(--skm-border-2)); border-radius: var(--skm-radius-md); background: color-mix(in srgb, var(--skm-brand) 5%, transparent); }
.skm-organize-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; color: var(--skm-label-2); }
.skm-organize-head .skm-spacer { flex: 1; }
.skm-grip { flex: none; width: 16px; display: inline-flex; align-items: center; justify-content: center; margin-top: 2px; color: var(--skm-label-3); cursor: grab; border-radius: 3px; }
.skm-grip:active { cursor: grabbing; }
.skm-row.dragging { opacity: .45; }
.skm-row.drop-before { box-shadow: inset 0 2px 0 var(--skm-brand); }
.skm-row.drop-after { box-shadow: inset 0 -2px 0 var(--skm-brand); }
.skm-row-line.selectable { cursor: pointer; }
.skm-gname-input { height: 24px; flex: 1 1 120px; min-width: 0; padding: 0 7px; border: .5px solid var(--skm-border-2); border-radius: var(--skm-radius-sm); background: transparent; font-size: 12px; }
.skm-group-head.drop-target { background: color-mix(in srgb, var(--skm-brand) 12%, transparent); border-radius: var(--skm-radius-sm); box-shadow: inset 0 0 0 1px var(--skm-brand); }
.skm-organize-new { display: flex; align-items: center; gap: 6px; margin-top: 7px; }
.skm-organize-new .skm-gname-input { flex: 1 1 auto; height: 26px; }

/* 拖拽中的分组投放栏：所有分组都在眼前，不必边拖边滚 */
.skm-dropbar { position: sticky; top: 0; z-index: 30; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; padding: 8px 10px; border: .5px solid color-mix(in srgb, var(--skm-brand) 40%, var(--skm-border-2)); border-radius: var(--skm-radius-md); background: color-mix(in srgb, var(--skm-brand) 8%, var(--dsw-alias-bg-module-platform, var(--skm-layer-1))); box-shadow: var(--skm-elevation); }
.skm-dropbar-label { font-size: 11.5px; color: var(--skm-label-2); }
.skm-dropbar-chips { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; flex: 1 1 auto; min-width: 0; }
.skm-dropchip { display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 9px; border: .5px dashed color-mix(in srgb, var(--skm-brand) 50%, var(--skm-border-2)); border-radius: 999px; background: transparent; color: var(--skm-label-2); font-size: 11.5px; max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.skm-dropchip:hover { background: color-mix(in srgb, var(--skm-brand) 10%, transparent); color: var(--skm-label); }
.skm-dropchip.active { background: var(--skm-brand); border-color: var(--skm-brand); color: var(--dsw-alias-label-primary-foreground, #fff); }
.skm-moveto { min-width: 96px; }

/* 策略 chip + 菜单 */
.skm-menu-wrap { position: relative; }
.skm-chip { height: 22px; display: inline-flex; align-items: center; gap: 4px; padding: 0 8px; border: .5px solid var(--skm-border-2); border-radius: 999px; background: transparent; color: var(--skm-label-2); font-size: 11.5px; }
.skm-chip:hover:not(:disabled) { background: var(--skm-hover); }
.skm-chip.ok { color: var(--skm-ok); border-color: color-mix(in srgb, var(--skm-ok) 40%, var(--skm-border-2)); }
.skm-chip.off { color: var(--skm-err); border-color: color-mix(in srgb, var(--skm-err) 40%, var(--skm-border-2)); }
.skm-chip.soft { color: var(--skm-warn); border-color: color-mix(in srgb, var(--skm-warn) 40%, var(--skm-border-2)); }
.skm-menu { position: absolute; top: calc(100% + 4px); right: 0; z-index: 40; width: 232px; padding: 4px; border: .5px solid var(--skm-border-2); border-radius: var(--skm-radius-md); background: var(--dsw-alias-bg-module-platform, var(--skm-layer-1)); box-shadow: var(--skm-elevation); }
.skm-menu-item { display: flex; flex-direction: column; gap: 1px; width: 100%; padding: 5px 8px; border: none; border-radius: var(--skm-radius-sm); background: transparent; text-align: left; }
.skm-menu-item:hover { background: var(--skm-hover); }
.skm-menu-item[aria-checked="true"] { background: var(--skm-layer-2); }
.skm-menu-label { font-size: 12px; }
.skm-menu-hint { font-size: 10.5px; color: var(--skm-label-3); }

/* 展开区 */
.skm-detail { margin: 0 0 10px 22px; padding: 10px 12px; border-radius: var(--skm-radius-md); background: var(--skm-layer-2); }
.skm-detail .skm-lede { margin: 0 0 8px; color: var(--skm-label-2); font-size: 11.5px; }
.skm-kv { display: grid; grid-template-columns: 52px minmax(0, 1fr); gap: 3px 8px; margin: 0 0 10px; font-size: 11.5px; }
.skm-kv dt { color: var(--skm-label-3); }
.skm-kv dd { margin: 0; color: var(--skm-label-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.skm-kv dd.mono { font-family: var(--skm-mono); font-size: 11px; }
.skm-group-select { height: 22px; padding: 0 4px; font-size: 11.5px; color: var(--skm-label-2); }
.skm-capture { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.skm-field { height: 26px; min-width: 84px; flex: 1 1 96px; padding: 0 7px; border: .5px solid var(--skm-border-2); border-radius: var(--skm-radius-sm); background: transparent; font-size: 11.5px; }
.skm-field::placeholder { color: var(--skm-label-3); }
.skm-field.tag { flex: 0 0 84px; min-width: 0; }
.skm-vhead { display: flex; align-items: baseline; gap: 6px; margin: 14px 0 4px; font-size: 12px; font-weight: 600; }
.skm-vhead span { color: var(--skm-label-3); font-weight: 400; font-size: 11px; }
.skm-versions { list-style: none; margin: 0; padding: 0; max-height: 180px; overflow: auto; }
.skm-rev { display: flex; align-items: center; gap: 8px; width: 100%; padding: 5px 6px; border: none; border-top: .5px solid var(--skm-border-1); border-radius: 4px; background: transparent; text-align: left; font-size: 11.5px; }
.skm-versions li:first-child .skm-rev { border-top: none; }
.skm-rev:hover { background: var(--skm-hover); }
.skm-rev[aria-selected="true"] { background: var(--skm-layer-1); box-shadow: inset 0 0 0 1px var(--skm-border-3); }
.skm-hash { flex: none; font-family: var(--skm-mono); font-size: 11px; color: var(--skm-label-2); }
.skm-vt { flex: none; color: var(--skm-label-3); }
.skm-vnote { color: var(--skm-label-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.skm-anno { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
.skm-diff { margin-top: 8px; }
.skm-diff-head { display: flex; align-items: baseline; gap: 6px; color: var(--skm-label-3); font-size: 11px; margin-bottom: 4px; flex-wrap: wrap; }
.skm-pre { margin: 0; padding: 8px 10px; border-radius: var(--skm-radius-sm); background: var(--skm-layer-1); font-family: var(--skm-mono); font-size: 11px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; max-height: 300px; overflow: auto; }
.skm-pre div { min-height: 1.5em; }
.skm-add { color: var(--skm-ok); }
.skm-del { color: var(--skm-err); }
.skm-filechips { display: flex; flex-wrap: wrap; gap: 4px; margin: 4px 0 0; }
.skm-filechip { padding: 1px 7px; border: .5px solid var(--skm-border-2); border-radius: 999px; background: transparent; color: var(--skm-label-2); font-size: 10.5px; }
.skm-filechip:hover { background: var(--skm-hover); color: var(--skm-label); }
.skm-raw { margin-top: 10px; }
.skm-raw summary { cursor: pointer; color: var(--skm-label-2); font-size: 11.5px; }
.skm-raw pre { margin: 6px 0 0; padding: 8px 10px; border-radius: var(--skm-radius-sm); background: var(--skm-layer-1); color: var(--skm-label-2); font-family: var(--skm-mono); font-size: 11px; white-space: pre-wrap; word-break: break-word; max-height: 240px; overflow: auto; }

/* 空态 / 加载 */
.skm-empty { padding: 32px 0; text-align: center; color: var(--skm-label-3); font-size: 12px; }
.skm-empty p { margin: 0 0 4px; }
.skm-skeleton { padding: 10px 2px; }
.skm-skeleton div { height: 10px; margin: 6px 0; border-radius: 4px; background: var(--skm-layer-2); }

/* 诊断 */
.skm-diag { margin-top: 16px; padding-top: 10px; border-top: .5px solid var(--skm-border-1); }
.skm-diag summary { display: flex; align-items: center; gap: 6px; cursor: pointer; color: var(--skm-label-2); font-size: 12px; list-style: none; }
.skm-diag summary::-webkit-details-marker { display: none; }
.skm-diag[open] summary .skm-chev { transform: rotate(90deg); }
.skm-diag .skm-diag-count { color: var(--skm-warn); }
.skm-diag-body { display: flex; flex-direction: column; gap: 14px; margin-top: 12px; }
.skm-diag-body h3 { margin: 0 0 4px; font-size: 12px; font-weight: 600; }
.skm-diag-body p { margin: 0; color: var(--skm-label-3); font-size: 11px; }
.skm-diag-list { list-style: none; margin: 4px 0 0; padding: 0; }
.skm-diag-list li { display: flex; align-items: baseline; gap: 6px; padding: 4px 0; border-top: .5px solid var(--skm-border-1); font-size: 11.5px; color: var(--skm-label-2); }
.skm-diag-list code { flex: none; font-family: var(--skm-mono); font-size: 11px; color: var(--skm-label); }

/* 对话框 */
.skm-veil { position: fixed; inset: 0; z-index: 1200; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(12, 15, 20, .48); }
.skm-dialog { width: min(560px, 100%); max-height: min(78vh, 640px); display: flex; flex-direction: column; border-radius: 12px; background: var(--dsw-alias-bg-module-platform, #fff); box-shadow: var(--skm-elevation); overflow: hidden; }
.skm-dialog-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 14px 16px 8px; }
.skm-dialog-head h3 { margin: 0; font-size: 14px; font-weight: 600; }
.skm-dialog-body { padding: 4px 16px 8px; overflow: auto; font-size: 12px; }
.skm-dialog-foot { display: flex; justify-content: flex-end; gap: 6px; padding: 10px 16px 14px; border-top: .5px solid var(--skm-border-1); }
.skm-drop { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 10px 0; }
.skm-plan-summary { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0; }
.skm-planbox { margin-top: 6px; padding: 8px 10px 10px; background: var(--skm-layer-2); border-radius: var(--skm-radius-sm); }
.skm-planbox .skm-plan-summary { margin: 0 0 6px; }
.skm-plan { width: 100%; border-collapse: collapse; font-size: 11.5px; }
.skm-plan th { text-align: left; font-weight: 600; color: var(--skm-label-3); padding: 4px 6px; border-bottom: .5px solid var(--skm-border-1); }
.skm-plan td { padding: 4px 6px; border-bottom: .5px solid var(--skm-border-1); }
.skm-discover-list { max-height: 320px; overflow-y: auto; margin-top: 4px; }

/* ================= 0.9.0 科幻星图 ================= */
.skm-root {
  --skm-cyan: #22d3ee;
  --skm-violet: #8b5cf6;
  --skm-neon: #5eead4;
  background-image:
    radial-gradient(1100px 520px at 12% -8%, color-mix(in srgb, var(--skm-brand) 16%, transparent), transparent 62%),
    radial-gradient(900px 460px at 92% 2%, color-mix(in srgb, var(--skm-violet) 14%, transparent), transparent 60%),
    linear-gradient(color-mix(in srgb, var(--skm-label) 4%, transparent) 1px, transparent 1px),
    linear-gradient(90deg, color-mix(in srgb, var(--skm-label) 4%, transparent) 1px, transparent 1px);
  background-size: auto, auto, 44px 44px, 44px 44px;
  background-repeat: no-repeat, no-repeat, repeat, repeat;
  background-attachment: local;
}
.skm-head h2 {
  font-size: 22px;
  letter-spacing: .06em;
  background: linear-gradient(90deg, var(--skm-label) 10%, var(--skm-brand) 55%, var(--skm-violet) 95%);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.skm-head .skm-meta { font-family: var(--skm-mono); font-size: 11.5px; letter-spacing: .02em; }
.skm-btn.outline {
  border: 1px solid color-mix(in srgb, var(--skm-brand) 32%, transparent);
  background: color-mix(in srgb, var(--skm-layer-1) 62%, transparent);
  backdrop-filter: blur(6px);
}
.skm-btn.primary {
  background: linear-gradient(135deg, var(--skm-brand), var(--skm-violet));
  box-shadow: 0 0 16px color-mix(in srgb, var(--skm-brand) 42%, transparent);
}
.skm-search { background: color-mix(in srgb, var(--skm-layer-1) 62%, transparent); backdrop-filter: blur(6px); }
.skm-select { background: color-mix(in srgb, var(--skm-layer-1) 62%, transparent); }
.skm-viewswitch {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--skm-brand) 26%, var(--skm-border-2));
  background: color-mix(in srgb, var(--skm-layer-1) 60%, transparent);
}
.skm-viewswitch .skm-btn { height: 24px; padding: 0 12px; border-radius: 999px; font-size: 11.5px; }
.skm-viewswitch .skm-btn.primary { background: linear-gradient(135deg, var(--skm-brand), var(--skm-violet)); box-shadow: none; }

.skm-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(248px, 1fr));
  gap: 14px;
  margin-top: 18px;
}
.skm-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 14px 15px 13px;
  border-radius: 14px;
  border: 1px solid color-mix(in srgb, var(--skm-brand) 20%, var(--skm-border-1));
  background: linear-gradient(160deg,
    color-mix(in srgb, var(--skm-layer-1) 88%, transparent),
    color-mix(in srgb, var(--skm-layer-2) 68%, transparent));
  box-shadow: inset 0 1px 0 color-mix(in srgb, #fff 16%, transparent), 0 6px 22px rgba(8, 12, 24, .10);
  backdrop-filter: blur(10px);
  cursor: pointer;
  transition: transform .16s ease, border-color .16s ease, box-shadow .16s ease;
}
.skm-card:hover {
  transform: translateY(-2px);
  border-color: color-mix(in srgb, var(--skm-cyan) 52%, var(--skm-brand));
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--skm-cyan) 22%, transparent), 0 12px 32px color-mix(in srgb, var(--skm-brand) 20%, transparent);
}
.skm-card::before {
  content: '';
  position: absolute;
  left: 14px;
  right: 14px;
  top: 0;
  height: 1px;
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--skm-cyan) 70%, transparent), transparent);
}
.skm-card-top { display: flex; align-items: center; gap: 8px; }
.skm-card-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--skm-cyan); box-shadow: 0 0 9px var(--skm-cyan); }
.skm-card-dot.off { background: var(--skm-label-3); box-shadow: none; }
.skm-card-dot.warn { background: var(--skm-warn); box-shadow: 0 0 9px var(--skm-warn); }
.skm-card-dot.err { background: var(--skm-err); box-shadow: 0 0 9px var(--skm-err); }
.skm-card-name {
  flex: 1;
  min-width: 0;
  font-family: var(--skm-mono);
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: .015em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.skm-card-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--skm-label-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.skm-card-foot { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
.skm-card-tag {
  font-size: 10.5px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--skm-brand) 26%, transparent);
  color: var(--skm-label-2);
  background: color-mix(in srgb, var(--skm-brand) 8%, transparent);
}
.skm-card-tag.warn { border-color: color-mix(in srgb, var(--skm-warn) 40%, transparent); color: var(--skm-warn); background: color-mix(in srgb, var(--skm-warn) 10%, transparent); }

/* 深空星图：固定深色，不跟随宿主明暗——这是唯一的「沉浸区」 */
.skm-mapwrap {
  position: relative;
  margin-top: 18px;
  border-radius: 18px;
  border: 1px solid rgba(90, 190, 255, .22);
  background:
    radial-gradient(760px 420px at 50% 46%, rgba(28, 96, 190, .30), transparent 68%),
    radial-gradient(1100px 620px at 50% 108%, rgba(46, 210, 220, .18), transparent 62%),
    radial-gradient(520px 320px at 8% 4%, rgba(122, 92, 255, .16), transparent 70%),
    #05070f;
  box-shadow: inset 0 0 120px rgba(8, 22, 48, .9), 0 24px 60px rgba(3, 6, 16, .45);
  overflow: hidden;
  isolation: isolate;
}
.skm-mapwrap::before {
  content: '';
  position: absolute;
  inset: 0;
  background-image:
    radial-gradient(circle at 12% 18%, rgba(255,255,255,.55) 0 1px, transparent 1.4px),
    radial-gradient(circle at 38% 72%, rgba(160,220,255,.45) 0 1px, transparent 1.4px),
    radial-gradient(circle at 66% 26%, rgba(255,255,255,.4) 0 1px, transparent 1.4px),
    radial-gradient(circle at 86% 64%, rgba(180,230,255,.5) 0 1px, transparent 1.4px),
    radial-gradient(circle at 24% 88%, rgba(255,255,255,.35) 0 1px, transparent 1.4px);
  background-size: 220px 190px, 260px 240px, 300px 210px, 240px 280px, 200px 260px;
  opacity: .5;
  pointer-events: none;
}
.skm-map { display: block; width: 100%; height: auto; position: relative; z-index: 1; }
.skm-map text { font-family: var(--skm-mono); }

/* 节点 */
.skm-map .skm-node { cursor: pointer; }
.skm-map .skm-node.is-dim { opacity: .22; }
.skm-map .skm-node-halo { opacity: .10; }
.skm-map .skm-node-pulse {
  transform-box: fill-box;
  transform-origin: center;
  animation: skmPulse 3.4s ease-in-out infinite;
}
.skm-map .skm-node-ring { fill: none; stroke-width: 1; opacity: .55; }
.skm-map .skm-node-core { transition: filter .18s ease, r .18s ease; }
.skm-map .skm-node:hover .skm-node-core { filter: drop-shadow(0 0 10px currentColor) brightness(1.25); }
.skm-map .skm-node-label {
  font-size: 12.5px;
  fill: rgba(219, 237, 255, .92);
  letter-spacing: .01em;
  paint-order: stroke;
  stroke: rgba(5, 10, 24, .92);
  stroke-width: 3.2px;
  stroke-linejoin: round;
  pointer-events: none;
  transition: fill .15s ease;
}
.skm-map .skm-node:hover .skm-node-label { fill: #eaf6ff; }

/* 光纤：底层暗线 + 上层流动光点 */
.skm-map .skm-edge-base { fill: none; stroke-linecap: round; }
.skm-map .skm-edge-flow {
  fill: none;
  stroke-linecap: round;
  stroke-dasharray: 2 16;
  animation: skmFlow 2.4s linear infinite;
}
.skm-map .skm-edge.is-dim { opacity: .07; }
@keyframes skmFlow { from { stroke-dashoffset: 0; } to { stroke-dashoffset: -54; } }
@keyframes skmPulse {
  0%, 100% { opacity: .10; transform: scale(.86); }
  50% { opacity: .30; transform: scale(1.28); }
}

/* 中心核心 */
.skm-map .skm-core-aura {
  transform-box: fill-box;
  transform-origin: center;
  animation: skmCore 5.6s ease-in-out infinite;
}
.skm-map .skm-core-ring { fill: none; stroke: rgba(120, 205, 255, .28); stroke-dasharray: 1 9; }
@keyframes skmCore {
  0%, 100% { opacity: .55; transform: scale(1); }
  50% { opacity: .9; transform: scale(1.09); }
}
/* 系统开了「减少动态效果」就停掉呼吸/流光：这不是装饰品，是有人会头晕。 */
@media (prefers-reduced-motion: reduce) {
  .skm-map .skm-edge-flow,
  .skm-map .skm-node-pulse,
  .skm-map .skm-core-aura { animation: none; }
}
/* 0.10.1：暂停或滚出视口时，连 CSS 的流光/呼吸也一起停，别让 GPU 空转。 */
.skm-map.is-paused .skm-edge-flow,
.skm-map.is-paused .skm-node-pulse,
.skm-map.is-paused .skm-core-aura { animation-play-state: paused; }
.skm-map .skm-core-label {
  fill: #dff1ff;
  font-size: 12.5px;
  letter-spacing: .18em;
  text-anchor: middle;
}
.skm-map .skm-core-sub { fill: rgba(150, 196, 240, .7); font-size: 10px; letter-spacing: .1em; text-anchor: middle; }

.skm-map .skm-cluster-count {
  font-size: 17px;
  font-weight: 600;
  text-anchor: middle;
  fill: #f4fbff;
  pointer-events: none;
}
.skm-map .skm-dust circle { pointer-events: none; }

/* 簇标签 */
.skm-map .skm-cluster-name {
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: .06em;
  fill: rgba(190, 226, 255, .84);
  paint-order: stroke;
  stroke: rgba(5, 10, 24, .92);
  stroke-width: 4px;
  stroke-linejoin: round;
  pointer-events: none;
}
.skm-map .skm-cluster-bubble { cursor: pointer; pointer-events: all; transition: fill .18s ease, stroke .18s ease; }
.skm-map .skm-cluster-bubble:hover { fill: rgba(170, 230, 255, .055); stroke: rgba(190, 238, 255, .28); stroke-width: 1px; }
.skm-map .skm-cluster-bubble:focus { outline: none; stroke: rgba(210, 246, 255, .72); stroke-width: 1.5px; }
.skm-map-legend {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  padding: 10px 16px 13px;
  font-size: 11px;
  color: rgba(160, 200, 240, .62);
  border-top: 1px solid rgba(90, 160, 230, .14);
  position: relative;
  z-index: 1;
}
.skm-map-crumb {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 11px 16px 0;
  font-size: 11.5px;
  color: rgba(200, 226, 255, .8);
  letter-spacing: .06em;
  position: relative;
  z-index: 1;
}
.skm-map-crumb .skm-btn { color: rgba(200, 226, 255, .82); }
.skm-map-crumb .skm-btn:hover:not(:disabled) { background: rgba(90, 170, 255, .16); }
.skm-map-hint { margin-left: auto; color: rgba(150, 190, 235, .55); }
.skm-legend-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 5px; vertical-align: middle; }
.skm-legend-line { display: inline-block; width: 16px; height: 0; border-top: 1px solid currentColor; vertical-align: middle; margin-right: 5px; }

.skm-drawer-veil {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: flex;
  justify-content: flex-end;
  background: rgba(5, 8, 15, .42);
  backdrop-filter: blur(2px);
}
.skm-drawer {
  width: min(720px, 100%);
  height: 100%;
  overflow: auto;
  padding: 18px 20px 44px;
  background: color-mix(in srgb, var(--dsw-alias-bg-module-platform, var(--skm-layer-1)) 94%, var(--skm-brand));
  border-left: 1px solid color-mix(in srgb, var(--skm-cyan) 38%, transparent);
  box-shadow: -22px 0 64px rgba(3, 6, 14, .38);
}
.skm-drawer-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.skm-drawer-title { font-family: var(--skm-mono); font-size: 15.5px; font-weight: 600; letter-spacing: .02em; }
.skm-drawer-desc { margin: 5px 0 12px; font-size: 12.5px; line-height: 1.6; color: var(--skm-label-2); }
.skm-drawer-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 4px; }
.skm-drawer .skm-detail { margin: 6px 0 0; padding: 0; border: none; background: transparent; }
`;
      document.head.appendChild(style);
      return () => {
        if (style.parentNode) style.parentNode.removeChild(style);
      };
    }

    /* ---------------- 小组件 ---------------- */

    function Btn(props) {
      const { variant, size, icon, children, className, ...rest } = props;
      const cls = ['skm-btn', variant || '', size || '', className || ''].filter(Boolean).join(' ');
      return h('button', { type: 'button', className: cls, ...rest },
        icon ? h('span', { style: { display: 'inline-flex' }, 'aria-hidden': 'true' }, icon) : null,
        children);
    }
    /** 策略 chip：点开一列候选策略，当前项打勾。原生 select 无法保留 token 外观，这里自绘。 */
    function PolicyChip(props) {
      const { value, disabled, onChange, label } = props;
      const [open, setOpen] = useState(false);
      const wrap = useRef(null);
      const conf = POLICY_MAP[value] ?? POLICY_MAP.follow;

      useEffect(() => {
        if (!open) return undefined;
        const onDown = (event) => {
          if (wrap.current && !wrap.current.contains(event.target)) setOpen(false);
        };
        const onKey = (event) => {
          if (event.key === 'Escape') {
            setOpen(false);
            const button = wrap.current && wrap.current.querySelector('button');
            if (button) button.focus();
          }
        };
        document.addEventListener('pointerdown', onDown, true);
        document.addEventListener('keydown', onKey, true);
        return () => {
          document.removeEventListener('pointerdown', onDown, true);
          document.removeEventListener('keydown', onKey, true);
        };
      }, [open]);

      return h('div', { className: 'skm-menu-wrap', ref: wrap },
        h('button', {
          type: 'button',
          className: `skm-chip ${conf.tone}`,
          title: `调用策略：${conf.label}`,
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          'aria-label': `${label ?? ''} 当前策略 ${conf.label}，点此更改`,
          disabled: !!disabled,
          onClick: () => setOpen((v) => !v),
        }, conf.short, h(IconChevron, { size: 9 })),
        open ? h('div', { className: 'skm-menu', role: 'menu', 'aria-label': '调用策略' },
          POLICIES.map((policy) => h('button', {
            key: policy.id,
            type: 'button',
            role: 'menuitemradio',
            'aria-checked': policy.id === value,
            className: 'skm-menu-item',
            onClick: () => {
              setOpen(false);
              if (policy.id !== value) onChange(policy.id);
            },
          },
            h('span', { className: 'skm-menu-label' }, policy.label),
            h('span', { className: 'skm-menu-hint' }, policy.hint)))) : null);
    }

    function DiffView(props) {
      // 路由返回 { path, status, diff: '<unified diff 文本>' }
      const raw = props.diff;
      const text = typeof raw === 'string' ? raw : (raw && (raw.text || raw.diff)) || '';
      const lines = text.split('\n');
      return h('pre', { className: 'skm-pre' },
        lines.map((line, index) => h('div', {
          key: index,
          className: line.startsWith('+') && !line.startsWith('+++')
            ? 'skm-add'
            : line.startsWith('-') && !line.startsWith('---') ? 'skm-del' : undefined,
        }, line || ' ')));
    }

    function Versions(props) {
      const {
        revisions, current, head, selectedId, onSelect, busy,
        note, tag, onNote, onTag, onCapture, onCompare, onExport, onExportCurrent, onRestore, onAnnotate, cmp,
        onFile, diff, annoOpen, onAnnoToggle,
      } = props;

      const selected = revisions.find((rev) => rev.contentHash === selectedId) ?? null;
      const isHead = Boolean(selected) && selected.contentHash === head;

      return h('div', null,
        h('div', { className: 'skm-capture' },
          h('input', {
            className: 'skm-field',
            placeholder: '备注（可选，随新版本保存）',
            value: note,
            onChange: (e) => onNote(e.target.value),
            'aria-label': '新版本备注',
          }),
          h('input', {
            className: 'skm-field tag',
            placeholder: '标签',
            value: tag,
            onChange: (e) => onTag(e.target.value),
            'aria-label': '新版本标签',
          }),
          h(Btn, {
            variant: 'primary',
            disabled: !!busy,
            onClick: onCapture,
          }, busy === 'capture' ? '捕获中…' : '捕获当前为新版本'),
          h('span', { className: 'skm-spacer' }),
          h(Btn, {
            size: 'sm',
            variant: 'outline',
            disabled: !!busy,
            onClick: onExportCurrent,
          }, '导出当前')),

        h('div', { className: 'skm-vhead' }, '版本历史', h('span', null, `${revisions.length} 个修订`)),

        revisions.length === 0
          ? h('p', { className: 'skm-lede', style: { margin: '2px 0 0' } },
              '还没有版本记录。点上面的「捕获当前为新版本」建立基线，之后任何一次改坏都能回滚。')
          : h('ul', { className: 'skm-versions' },
              revisions.map((rev, index) => h('li', { key: `${rev.contentHash}-${rev.at}` },
                h('button', {
                  type: 'button',
                  className: 'skm-rev',
                  'aria-selected': rev.contentHash === selectedId,
                  onClick: () => onSelect(rev.contentHash),
                },
                  h('span', { className: 'skm-hash' }, rev.contentHash.slice(0, 10)),
                  index === 0 ? h('span', { className: 'skm-badge ok' }, '最新') : null,
                  current && current.headRevision === rev.contentHash && current.dirty
                    ? h('span', { className: 'skm-badge warn' }, '旧于磁盘') : null,
                  h('time', { className: 'skm-vt' }, relTime(rev.at)),
                  h('span', { className: 'skm-vnote' }, rev.note || rev.tag || '—'))))),

        selected
          ? h('div', { className: 'skm-selbar', style: { marginTop: 8, padding: '7px 8px', border: '.5px solid var(--skm-border-2)', borderRadius: 'var(--skm-radius-sm)' } },
              h('span', { style: { marginRight: 4 } }, '已选 ', h('code', { style: { fontFamily: 'var(--skm-mono)' } }, selected.contentHash.slice(0, 10))),
              h(Btn, { size: 'sm', disabled: !!busy || isHead, onClick: () => onCompare(selected) }, '对比最新'),
              h(Btn, { size: 'sm', disabled: !!busy, onClick: () => onExport(selected) }, '导出'),
              h(Btn, { size: 'sm', disabled: !!busy || isHead, onClick: () => onRestore(selected) },
                busy === 'restore' ? '回滚中…' : '回滚到此版本'),
              h(Btn, { size: 'sm', onClick: onAnnoToggle }, annoOpen ? '收起备注' : '加备注'))
          : null,

        selected && annoOpen
          ? h('div', { className: 'skm-anno' },
              h('input', {
                className: 'skm-field',
                placeholder: '备注',
                value: note,
                onChange: (e) => onNote(e.target.value),
                'aria-label': '所选版本的备注',
              }),
              h('input', {
                className: 'skm-field tag',
                placeholder: '标签',
                value: tag,
                onChange: (e) => onTag(e.target.value),
                'aria-label': '所选版本的标签',
              }),
              h(Btn, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: () => onAnnotate(selected) }, '保存到所选版本'))
          : null,

        cmp
          ? h('div', { className: 'skm-diff' },
              h('div', { className: 'skm-diff-head' },
                `从所选版本到最新：新增 ${cmp.added.length} · 修改 ${cmp.changed.length} · 删除 ${cmp.removed.length}`),
              h('div', { className: 'skm-filechips' },
                cmp.changed.concat(cmp.added, cmp.removed).slice(0, 16).map((file) =>
                  h('button', {
                    key: file.path,
                    type: 'button',
                    className: 'skm-filechip',
                    onClick: () => onFile(file.path),
                    title: file.path,
                  }, file.path))) )
          : null,

        diff
          ? h('div', { className: 'skm-diff' },
              h('div', { className: 'skm-diff-head' }, `行级差异：${diff.path}（${diff.status}）`),
              h(DiffView, { diff }))
          : null);
    }

    function DemoSkeleton() {
      return h('div', { className: 'skm-skeleton', 'aria-hidden': 'true' },
        [0, 1, 2].map((i) => h('div', { key: i, style: { width: `${72 - i * 12}%` } })));
    }

    /**
     * 一个分组：可折叠标题（组名 + 数量 + 重命名/删除/拖动）+ 组内技能行。
     * 未分组是虚拟组，不给重命名/删除，但同样可折叠、可作为拖放目标。
     */
    function GroupSection(props) {
      const {
        group, open, onToggleOpen, organize, drag,
        onRename, onRemove, onAddHere, onDragGroupStart, onDragGroupOver, onDropGroup, onDragGroupEnd,
        onGroupDropSkills, dragKeyRef,
        children,
      } = props;
      const [editing, setEditing] = useState(false);
      const [draft, setDraft] = useState(group.name);
      const [hovering, setHovering] = useState(false);
      const inputRef = useRef(null);
      const isUngrouped = group.id === UNGROUPED;
      // 投放区是否激活：读的是父组件传下来的实时 ref（同步），不是异步 state。
      // 若用 state 判断，dragstart 之后浏览器立刻派发的第一个 dragover 会被忽略，
      // 投放区永远不亮、drop 也永远不触发 —— 这是拖拽"看起来没反应"的根因。
      const isSkillDrag = () => Boolean(organize && dragKeyRef && dragKeyRef.current);

      useEffect(() => {
        if (editing && inputRef.current) {
          inputRef.current.focus();
          inputRef.current.select();
        }
      }, [editing]);

      useEffect(() => {
        setDraft(group.name);
      }, [group.name]);

      const commit = () => {
        const name = draft.trim();
        setEditing(false);
        if (name && name !== group.name) onRename(group.id, name);
        else setDraft(group.name);
      };

      return h('section', {
        className: `skm-group${open ? ' open' : ' closed'}${isUngrouped ? ' ungrouped' : ''}${hovering ? ' drop-target' : ''}`,
        'data-group-id': group.id,
        draggable: organize && !isUngrouped ? true : undefined,
        onDragStart: organize && !isUngrouped ? (event) => onDragGroupStart(event, group.id) : undefined,
        onDragOver: organize && !isUngrouped ? (event) => onDragGroupOver(event, group.id) : undefined,
        onDrop: organize && !isUngrouped ? (event) => onDropGroup(event, group.id) : undefined,
        onDragEnd: organize && !isUngrouped ? () => onDragGroupEnd() : undefined,
      },
        h('div', {
          className: `skm-group-head${hovering ? ' drop-target' : ''}`,
          // 把技能拖到组标题上 → 归入该组。判断用 ref，不用 state（见上方注释）。
          onDragOver: (event) => {
            if (!isSkillDrag()) return;
            event.preventDefault();
            event.stopPropagation();
            try { event.dataTransfer.dropEffect = 'move'; } catch { /* 忽略 */ }
            if (!hovering) setHovering(true);
          },
          onDragLeave: () => { if (hovering) setHovering(false); },
          onDrop: (event) => {
            if (!isSkillDrag()) return;
            event.preventDefault();
            event.stopPropagation();
            setHovering(false);
            onGroupDropSkills(group.id);
          },
        },
          h('button', {
            type: 'button',
            className: 'skm-group-toggle',
            'aria-expanded': open,
            onClick: () => onToggleOpen(group.id),
          },
            h('span', { className: 'skm-chev' }, h(IconChevron, { size: 11 })),
            h(IconFolder, { size: 12 }),
            editing
              ? null
              : h('span', { className: 'skm-group-name' }, group.name),
            h('span', { className: 'skm-group-count' }, `${group.skills.length}`)),
          editing
            ? h('input', {
              className: 'skm-gname-input',
              ref: inputRef,
              value: draft,
              onChange: (e) => setDraft(e.target.value),
              onBlur: commit,
              onKeyDown: (e) => {
                if (e.key === 'Enter') commit();
                else if (e.key === 'Escape') { setDraft(group.name); setEditing(false); }
              },
              'aria-label': '分组名称',
            })
            : null,
          h('div', { className: 'skm-group-acts' },
            editing
              ? null
              : h(Btn, {
                size: 'sm',
                onClick: () => setEditing(true),
                title: '重命名分组',
              }, '重命名'),
            isUngrouped
              ? null
              : h(Btn, {
                className: 'icon-only',
                onClick: () => {
                  if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
                    if (!window.confirm(`删除分组「${group.name}」？组内 ${group.skills.length} 个技能会回到「未分组」，技能本身不受影响。`)) return;
                  }
                  onRemove(group.id);
                },
                title: '删除分组',
                'aria-label': `删除分组 ${group.name}`,
              }, h(IconTrash, { size: 12 })),
            organize
              ? h(Btn, {
                size: 'sm',
                onClick: () => onAddHere(group.id),
                title: '加入分组',
              }, '加')
              : null)),
        open
          ? h('div', { className: 'skm-group-body' },
            group.skills.length === 0
              ? h('p', { className: 'skm-group-empty' }, organize ? '把技能拖到这里' : '这个分组还没有技能')
              : children)
          : null);
    }

    function SkillRow(props) {
      const {
        skill, open, status, busy, checked, onToggle, onOpen, onChangePolicy,
        detailState,
        // 整理模式（拖拽排序）相关：不传即普通模式，行为完全不变
        organize, groupId, drag, onDragStart, onDragOver, onDragEnd, onDrop,
      } = props;
      const key = rowKey(skill);
      const statusKnown = status && !status.error;
      const dirty = Boolean(status && status.dirty);

      const meta = [
        h('span', { key: 'src' }, skill.sourceLabel),
        h('span', { key: 'd1' }, '·'),
        h('span', { key: 'rev' }, skill.revisionCount ? `${skill.revisionCount} 版` : '无版本'),
      ];
      if (skill.lastRevisionAt) {
        meta.push(h('span', { key: 'd2' }, '·'));
        meta.push(h('span', { key: 'at', title: fmtTime(skill.lastRevisionAt) }, relTime(skill.lastRevisionAt)));
      }
      if (dirty) {
        meta.push(h('span', { key: 'd3', className: 'skm-dot', style: { color: 'var(--skm-warn)' }, 'aria-hidden': 'true' }));
        meta.push(h('span', { key: 'dirty', style: { color: 'var(--skm-warn)' } }, '未捕获改动'));
      } else if (statusKnown && status && status.hasRevision === false) {
        meta.push(h('span', { key: 'd4', className: 'skm-dot', style: { color: 'var(--skm-label-3)' }, 'aria-hidden': 'true' }));
        meta.push(h('span', { key: 'nb' }, '未建基线'));
      }
      if (status && status.error) {
        meta.push(h('span', { key: 'd5', className: 'skm-dot', style: { color: 'var(--skm-err)' }, 'aria-hidden': 'true' }));
        meta.push(h('span', { key: 'err', style: { color: 'var(--skm-err)' } }, '巡检失败'));
      }

      const isDragSource = Boolean(drag && drag.key === key);
      const dropEdge = drag && drag.overKey === key && drag.key !== key ? drag.edge : null;
      const sourceTone = props.source && props.source.status !== 'synced' && SOURCE_STATUS[props.source.status]
        ? SOURCE_STATUS[props.source.status].tone
        : null;
      const rowClass = [
        'skm-row',
        sourceTone ? `src-${sourceTone}` : '',
        open ? 'open' : '',
        isDragSource ? 'dragging' : '',
        dropEdge === 'before' ? 'drop-before' : '',
        dropEdge === 'after' ? 'drop-after' : '',
      ].filter(Boolean).join(' ');

      return h('li', {
        className: rowClass,
        draggable: organize ? true : undefined,
        onDragStart: organize ? (event) => onDragStart(event, key) : undefined,
        onDragOver: organize ? (event) => onDragOver(event, key, groupId) : undefined,
        onDrop: organize ? (event) => onDrop(event, key, groupId) : undefined,
        onDragEnd: organize ? () => onDragEnd() : undefined,
      },
        h('div', {
          className: 'skm-row-line',
          // 整理模式下整行可点：点哪都能选中，不必瞄准标题
          onClick: organize ? () => onToggle(key) : undefined,
          role: organize ? 'button' : undefined,
          tabIndex: organize ? 0 : undefined,
          onKeyDown: organize ? (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onToggle(key);
            }
          } : undefined,
        },
          organize
            ? h('span', { className: 'skm-grip', 'aria-hidden': 'true' }, h(IconGrip, { size: 12 }))
            : h('input', {
              type: 'checkbox',
              className: 'skm-check',
              checked,
              onChange: () => onToggle(key),
              'aria-label': `选择 ${skill.name}`,
            }),
          h('button', {
            type: 'button',
            className: 'skm-row-main',
            'aria-expanded': open,
            'aria-label': `${open ? '收起' : '展开'} ${skill.name} 的详情`,
            onClick: (event) => {
              if (organize) event.stopPropagation();
              onOpen(skill);
            },
          },
            h('span', { className: 'skm-chev' }, h(IconChevron, { size: 11 })),
            h('span', { className: 'skm-body' },
              h('span', { className: 'skm-title-line' },
                h('span', { className: 'skm-title' }, skill.name),
                skill.shadowed ? h('span', { className: 'skm-badge warn', title: skill.shadowedBy ? `被 ${skill.shadowedBy} 遮蔽` : '被同名副本遮蔽' }, '被遮蔽') : null,
                skill.diagnostics && skill.diagnostics.length
                  ? h('span', { className: 'skm-badge muted' }, `${skill.diagnostics.length} 项提示`)
                  : null,
                // 工程来源状态：只有和工程绑定的技能才有，且"已同步"不占地方
                props.source && props.source.status !== 'synced' && SOURCE_STATUS[props.source.status]
                  ? h('span', {
                      className: `skm-badge ${SOURCE_STATUS[props.source.status].tone}`,
                      title: SOURCE_STATUS[props.source.status].hint,
                    }, SOURCE_STATUS[props.source.status].label)
                  : null),
              h('span', { className: 'skm-desc', title: skill.description || '' }, skill.description || '（无描述）'),
              h('span', { className: 'skm-meta-line' }, meta))),
          h('span', { className: 'skm-side' },
            h(PolicyChip, {
              value: skill.policyId,
              label: skill.name,
              disabled: busy === key,
              onChange: (next) => onChangePolicy(skill, next),
            }))),
        open ? h(RowDetail, { skill, detailState, ...props }) : null);
    }

    function RowDetail(props) {
      const {
        skill, detailState, busy, onCapture, onNote, onTag, note, tag,
        revisionsFromDetail, onSelectRev, selectedRev, onExportRev, onRestore, onCompare,
        onFile, diff, cmp, annoOpen, onAnnoToggle, onAnnotate, current, onRefreshDetail,
        groups, groupOf, onAssignGroup,
        // 工程来源（0.5.0）：未绑定时为 null，界面按老样子渲染
        source, onSourcePlan, onSourceSync, onSourceUnbind, onSourceBind, onSourceFollow, onSourceUnfollow,
      } = props;

      const data = detailState && detailState.data;
      const loading = detailState && detailState.loading;
      const error = detailState && detailState.error;

      if (loading && !data) {
        return h('div', { className: 'skm-detail' }, h(DemoSkeleton));
      }
      if (error && !data) {
        return h('div', { className: 'skm-detail' },
          h('div', { className: 'skm-alert err', style: { marginTop: 0 } },
            h('span', { className: 'skm-alert-text' }, `读取详情失败：${error}`),
            h(Btn, { className: 'icon-only', onClick: onRefreshDetail, 'aria-label': '重试' }, h(IconRefresh, { size: 12 }))));
      }

      const policy = POLICY_MAP[skill.policyId] ?? POLICY_MAP.follow;
      const revisions = revisionsFromDetail || (data && data.revisions) || [];
      const state = current || (data && data.current) || null;
      const parsed = (data && data.parsed) || null;
      const parseError = data && data.parseError;

      return h('div', { className: 'skm-detail' },
        h('p', { className: 'skm-lede' },
          `策略「${policy.label}」：${policy.hint}。`,
          skill.followFile ? '当前由文件内 frontmatter 决定。' : '策略变化在下一个模型步生效。'),

        h('dl', { className: 'skm-kv' },
          h('dt', null, '路径'), h('dd', { className: 'mono', title: skill.path }, skill.path),
          h('dt', null, '来源'), h('dd', null, `${skill.sourceLabel}（优先级 ${skill.rank}）`),
          h('dt', null, '体积'), h('dd', null, `${skill.fileCount} 个文件 · ${fmtBytes(skill.bytes)}`),
          h('dt', null, '所属分组'), h('dd', null,
            h('select', {
              className: 'skm-select skm-group-select',
              value: groupOf(skill),
              onChange: (e) => onAssignGroup(skill, e.target.value),
              'aria-label': `${skill.name} 的所属分组`,
            },
              h('option', { value: UNGROUPED }, '未分组'),
              (groups || []).map((g) => h('option', { key: g.id, value: g.id }, g.name)),
              // 磁盘上还没有任何分组时，给一个明确的行动提示而不是空白下拉
              (groups || []).length === 0
                ? h('option', { value: '', disabled: true }, '（还没有分组，先在工具条点「整理」新建）')
                : null)),
          h('dt', null, '状态'), h('dd', null, state
            ? (state.matchesHead === null
                ? '未建立基线'
                : state.matchesHead ? '与最新版本一致' : '有未捕获的改动')
            : '—'),
          h('dt', null, '工程来源'),
          source
            ? h('dd', { className: 'mono', title: `${source.upstream.projectRoot}\\${source.upstream.relPath}` },
                `${source.upstream.label} · ${source.upstream.relPath}`)
            : h('dd', { style: { overflow: 'visible', whiteSpace: 'normal' } },
                h(Btn, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: onSourceBind },
                  h(IconLink, { size: 12 }), ' 绑定到工程'),
                h('span', { style: { marginLeft: 8, fontSize: 11, color: 'var(--skm-label-3)' } },
                  '绑定后，工程更新时这里会提醒你同步')),
          source && source.inSkillsRoot === false
            ? [h('dt', { key: 'wdt' }, ''), h('dd', { key: 'wdd', style: { fontSize: 11, color: 'var(--skm-warn)' } },
                '这个技能不在用户级技能库 ~/.dsh/skills 下，先去工程来源里「拉取到 ~/.dsh/skills」再绑定。')]
            : null,
          source ? h('dt', null, '同步方式') : null,
          source
            ? h('dd', null, (BINDING_MODE_MAP[source.upstream.mode] || BINDING_MODE_MAP.sync).label)
            : null,
          source ? h('dt', null, '同步状态') : null,
          source
            ? h('dd', { style: { overflow: 'visible', whiteSpace: 'normal' } },
                h('span', { className: `skm-badge ${SOURCE_STATUS[source.status].tone}`, title: source.hint },
                  SOURCE_STATUS[source.status].label),
                h('span', { style: { display: 'inline-flex', gap: 6, marginLeft: 8, verticalAlign: 'middle' } },
                  h(Btn, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: onSourcePlan }, '差异'),
                  source.upstream.mode === 'watch'
                    ? h(Btn, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: onSourceUnfollow }, '取消跟随')
                    : [
                        source.canSync
                          ? h(Btn, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: onSourceSync }, '同步')
                          : null,
                        h(Btn, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: onSourceFollow }, '跟随'),
                      ],
                  h(Btn, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: onSourceUnbind }, '解除')))
            : null),

        parseError
          ? h('p', { className: 'skm-lede', style: { color: 'var(--skm-err)' } }, `frontmatter 不合法：${parseError.message}`)
          : null,
        parsed && parsed.whenToUse
          ? h('p', { className: 'skm-lede' }, `何时使用：${parsed.whenToUse}`)
          : null,
        parsed && parsed.extraKeys && parsed.extraKeys.length
          ? h('p', { className: 'skm-lede' }, `未知键（官方忽略、本插件保留）：${parsed.extraKeys.join(', ')}`)
          : null,

        h(Versions, {
          revisions,
          current: state,
          head: revisions[0] ? revisions[0].contentHash : null,
          selectedId: selectedRev,
          onSelect: onSelectRev,
          busy,
          note,
          tag,
          onNote,
          onTag,
          onCapture,
          onCompare,
          onExport: onExportRev,
          onExportCurrent: () => onExportRev(null),
          onRestore,
          onAnnotate,
          cmp,
          onFile,
          diff,
          annoOpen,
          onAnnoToggle,
        }),

        h('details', { className: 'skm-raw' },
          h('summary', null, '查看 SKILL.md 原文'),
          h('pre', null, (data && data.content) || '（读不到内容）')));
    }

    function Diagnostics(props) {
      const { listData } = props;
      const invalid = (listData && listData.invalid) || [];
      const warnings = (listData && listData.warnings) || [];
      const overlay = (listData && listData.overlay) || {};
      const count = invalid.length + warnings.length;
      if (count === 0) return null;

      return h('details', { className: 'skm-diag' },
        h('summary', null,
          h('span', { className: 'skm-chev' }, h(IconChevron, { size: 10 })),
          '诊断',
          h('span', { className: 'skm-diag-count' },
            [
              invalid.length ? `${invalid.length} 条被官方静默丢弃` : null,
              warnings.length ? `${warnings.length} 条扫描告警` : null,
            ].filter(Boolean).join(' · '))),
        h('div', { className: 'skm-diag-body' },
          invalid.length
            ? h('div', null,
                h('h3', null, '被官方静默丢弃的条目'),
                h('p', null, '官方 dsh-skill-filesystem 遇到非法 frontmatter 会直接跳过且不报错，所以这些技能「看起来在磁盘上但用不了」。'),
                h('ul', { className: 'skm-diag-list' },
                  invalid.map((item, index) => h('li', { key: index },
                    h('span', { className: 'skm-badge err' }, item.code),
                    h('code', { title: item.path }, item.path),
                    h('span', null, item.message)))))
            : null,
          warnings.length
            ? h('div', null,
                h('h3', null, '扫描告警'),
                h('ul', { className: 'skm-diag-list' },
                  warnings.map((item, index) => h('li', { key: index }, h('span', null, item)))))
            : null,
          h('div', null,
            h('h3', null, '覆盖层与扫描范围'),
            h('p', null,
              `覆盖 provider：全局${overlay && overlay.global ? '已注册' : '未注册'}，agent 作用域 ${overlay ? overlay.scopes : 0} 个；生效覆盖 ${overlay && overlay.active ? overlay.active.length : 0} 条。`),
            h('p', { title: ((listData && listData.roots) || []).map((root) => root.dir).join('\n') },
              `扫描范围：${((listData && listData.roots) || []).map((root) => root.label || root.key).join('、') || '—'}`))));
    }

    /* ---------------- 0.9.0 协作星图 ---------------- */

    function skillFamilyOf(name) {
      const m = /^([a-z][a-z0-9]+)-/i.exec(String(name || ''));
      return m ? m[1].toLowerCase() : null;
    }

    /** 把技能按「同分组 / 互相引用 / 同工程来源 / 命名族」归并成协作簇，供星图与卡片使用。 */
    function deriveConstellations(skills, groupOf, sourceOf, groupName) {
      const list = (skills || []).filter(Boolean);
      const parent = list.map((_, i) => i);
      const find = (i) => {
        let cur = i;
        while (parent[cur] !== cur) cur = parent[cur];
        while (parent[i] !== cur) { const next = parent[i]; parent[i] = cur; i = next; }
        return cur;
      };
      const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[rb] = ra; };
      const edges = [];

      // 1) 引用：一个技能在描述或正文里以 `$name` 点名了另一个技能，
      //    或者描述里直接写了对方的名字（「转 srs-prototype-functional-tester 处理」）。
      //    refs 由扫描阶段从 SKILL.md 正文抽出；没有这个字段的旧清单退回到只看描述。
      const byLower = new Map();
      list.forEach((skill, i) => byLower.set(String(skill.name || '').toLowerCase(), i));
      list.forEach((skill, i) => {
        const text = String(skill.description || '');
        const refs = new Set((Array.isArray(skill.refs) ? skill.refs : []).map((r) => String(r || '').toLowerCase()));
        list.forEach((other, j) => {
          if (i === j) return;
          const nm = String(other.name || '');
          if (refs.has(nm.toLowerCase()) || text.includes('$' + nm)) {
            edges.push({ from: i, to: j, kind: 'ref' });
            union(i, j);
            return;
          }
          if (nm.length < 4) return;
          const escaped = nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp('(^|[^a-z0-9-])' + escaped + '($|[^a-z0-9-])', 'i');
          if (re.test(text)) {
            edges.push({ from: i, to: j, kind: 'ref' });
            union(i, j);
          }
        });
      });

      // 2) 同分组
      const groupMembers = new Map();
      list.forEach((skill, i) => {
        const gid = groupOf ? groupOf(skill) : null;
        if (!gid || gid === UNGROUPED) return;
        if (!groupMembers.has(gid)) groupMembers.set(gid, []);
        groupMembers.get(gid).push(i);
      });
      groupMembers.forEach((members) => {
        for (let k = 1; k < members.length; k++) {
          edges.push({ from: members[0], to: members[k], kind: 'group' });
          union(members[0], members[k]);
        }
      });

      // 3) 同工程来源（绑定了同一个工程仓库）
      const projectMembers = new Map();
      list.forEach((skill, i) => {
        const src = sourceOf ? sourceOf(skill) : null;
        const key = src && (src.sourceKey || src.projectRoot || src.id);
        if (!key) return;
        if (!projectMembers.has(key)) projectMembers.set(key, []);
        projectMembers.get(key).push(i);
      });
      projectMembers.forEach((members) => {
        for (let k = 1; k < members.length; k++) {
          edges.push({ from: members[0], to: members[k], kind: 'project' });
        }
      });

      // 4) 命名族：design-* / database-* / demo-* 这类前缀相同的技能
      const families = new Map();
      list.forEach((skill, i) => {
        const family = skillFamilyOf(skill.name);
        if (!family) return;
        if (!families.has(family)) families.set(family, []);
        families.get(family).push(i);
      });
      families.forEach((members) => {
        if (members.length < 2) return;
        for (let k = 1; k < members.length; k++) union(members[0], members[k]);
      });

      const buckets = new Map();
      list.forEach((skill, i) => {
        const root = find(i);
        if (!buckets.has(root)) buckets.set(root, []);
        buckets.get(root).push(i);
      });

      // 5) 超大簇二次拆分。
      //    并查集会把 design-* / srs-* / database-* / api-* 通过互相引用连成一整团：
      //    29 个技能最后只剩 3 个团，单团十几颗星挤在半径 176 的圈里，标签必然糊成一片。
      //    超过 MAX_CLUSTER 的桶先按命名族拆开，仍超限再按「引用 + 同分组」的子连通分量拆。
      const MAX_CLUSTER = 6;
      const splitBucket = (members) => {
        if (members.length <= MAX_CLUSTER) return [members];
        const byFam = new Map();
        const rest = [];
        members.forEach((i) => {
          const fam = skillFamilyOf(list[i].name);
          if (!fam) { rest.push(i); return; }
          if (!byFam.has(fam)) byFam.set(fam, []);
          byFam.get(fam).push(i);
        });
        if (byFam.size > 1) {
          const parts = [...byFam.values()];
          if (rest.length) parts.push(rest);
          return parts.flatMap((part) => (part.length > MAX_CLUSTER ? splitBucket(part) : [part]));
        }
        // 只剩单一命名族（或全无族名）时，退到引用/同分组的子连通分量。
        const idx = new Map(members.map((i, k) => [i, k]));
        const local = members.map((_, k) => k);
        const findL = (k) => {
          while (local[k] !== k) { local[k] = local[local[k]]; k = local[k]; }
          return k;
        };
        const unionL = (a, b) => { const ra = findL(a); const rb = findL(b); if (ra !== rb) local[rb] = ra; };
        edges.forEach((e) => {
          if (e.kind === 'project') return;
          if (!idx.has(e.from) || !idx.has(e.to)) return;
          unionL(idx.get(e.from), idx.get(e.to));
        });
        const sub = new Map();
        members.forEach((i, k) => {
          const r = findL(k);
          if (!sub.has(r)) sub.set(r, []);
          sub.get(r).push(i);
        });
        if (sub.size <= 1) return [members];
        return [...sub.values()].flatMap((part) => (part.length > MAX_CLUSTER ? splitBucket(part) : [part]));
      };

      const parts = [];
      buckets.forEach((members) => {
        splitBucket(members).forEach((part) => parts.push(part));
      });

      const clusters = [];
      const labelSeen = new Map();
      let serial = 0;
      parts.forEach((members) => {
        serial += 1;
        const gids = members.map((i) => (groupOf ? groupOf(list[i]) : null)).filter((g) => g && g !== UNGROUPED);
        const sameGroup = gids.length === members.length && new Set(gids).size === 1 ? gids[0] : null;
        const fams = members.map((i) => skillFamilyOf(list[i].name));
        const sameFamily = fams.every(Boolean) && new Set(fams).size === 1 ? fams[0] : null;
        let label;
        if (sameGroup) label = groupName ? groupName(sameGroup) : sameGroup;
        else if (members.length === 1) label = '独立技能';
        else if (sameFamily) {
          // 同一命名族被拆成多个子簇时，名字不能重复，否则图上两个团同名分不清。
          label = `${sameFamily} 协作簇`;
        }
        else {
          // 几个命名族凑在一起的簇：拿出现最多的两个族当名字（「design + srs 协作簇」），
          // 比只给编号好认；成员都没有命名族时，退到最靠前的两个成员名。
          const famCount = new Map();
          fams.forEach((fam) => { if (fam) famCount.set(fam, (famCount.get(fam) || 0) + 1); });
          const ranked = [...famCount.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([fam]) => fam);
          const byName = members.slice().sort((a, b) => String(list[a].name).localeCompare(String(list[b].name)));
          const picks = ranked.length
            ? ranked.slice(0, 2)
            : byName.slice(0, 2).map((i) => String(list[i].name));
          label = `${picks.join(' + ')} 协作簇`;
        }
        const seen = (labelSeen.get(label) || 0) + 1;
        labelSeen.set(label, seen);
        if (seen > 1 && label !== '独立技能') label = `${label} · ${seen}`;
        clusters.push({
          id: `c${serial}`,
          label,
          members: members.slice().sort((a, b) => String(list[a].name).localeCompare(String(list[b].name))),
        });
      });
      clusters.sort((a, b) => b.members.length - a.members.length || String(a.label).localeCompare(String(b.label)));
      // 「同工程」只用来连接独立技能：大面积共享同一工程时如果互相连线，会把整张图织成一团。
      const sizeOf = new Map();
      clusters.forEach((c) => c.members.forEach((i) => sizeOf.set(i, c.members.length)));
      const keptEdges = edges.filter((e) => e.kind !== 'project' || (sizeOf.get(e.from) === 1 && sizeOf.get(e.to) === 1));
      return { nodes: list, edges: keptEdges, clusters };
    }

    function layoutConstellations(derived) {
      const W = 1000;
      // 只有一团（下钻视图）时独占整幅：两列布局会把簇心推到左半边，右边空一大片。
      const COLS = derived.clusters.length <= 1 ? 1 : 2;
      const CELL_W = W / COLS;
      const PAD_TOP = derived.clusters.length <= 1 ? 96 : 60;
      const positions = new Array(derived.nodes.length).fill(null);
      const placed = [];
      const rows = [];
      derived.clusters.forEach((cluster, ci) => {
        const col = ci % COLS;
        const row = Math.floor(ci / COLS);
        if (!rows[row]) rows[row] = { height: 0 };
        const n = cluster.members.length;
        // 单团时半径按成员数放大：宽度全给这一团，圈再大也不会压到隔壁团。
        const R = n <= 1 ? 0 : derived.clusters.length <= 1 ? Math.min(250, 96 + n * 16) : Math.min(196, 62 + n * 9);
        const cx = col * CELL_W + CELL_W / 2;
        rows[row].height = Math.max(rows[row].height, R * 2 + 118);
        placed.push({ cluster, cx, R, row, n });
      });
      let top = PAD_TOP;
      const rowTop = rows.map((r) => { const t = top; top += r.height; return t; });
      placed.forEach((p) => {
        const cy = rowTop[p.row] + rows[p.row].height / 2;
        p.cy = cy;
        p.cluster.members.forEach((nodeIdx, k) => {
          if (p.n <= 1) { positions[nodeIdx] = { x: p.cx, y: cy }; return; }
          // 人多时排两圈，外圈 62%，避免标签在圆周上挤成一排。
          const outerCount = p.n > 11 ? Math.ceil(p.n * 0.62) : p.n;
          const inOuter = k < outerCount;
          const ringN = inOuter ? outerCount : p.n - outerCount;
          const ringIdx = inOuter ? k : k - outerCount;
          const radius = inOuter ? p.R : p.R * 0.5;
          const angle = -Math.PI / 2 + (2 * Math.PI * ringIdx) / Math.max(1, ringN);
          positions[nodeIdx] = { x: p.cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) };
        });
      });
      return { W, height: top + 26, positions, placed };
    }

    function nodeToneOf(skill, status) {
      if (status && status.status === 'error') return 'err';
      if (skill.shadowed || (skill.diagnostics && skill.diagnostics.length)) return 'warn';
      if (status && ['upstream-changed', 'conflict', 'local-changed', 'missing-installed'].includes(status.status)) return 'warn';
      if (status && status.status === 'missing-upstream') return 'off';
      if (skill.policyId === 'disabled') return 'off';
      return 'ok';
    }

    /*
     * 总览：多团星云。每个簇是一团，团心铺在一个球壳上（斐波那契球均匀分布），
     * 簇内节点在团心周围小范围散开。渲染时绕 Y 轴旋转后投影，越近越大越清晰，
     * 越远越小越模糊——景深本身就是「信息层级」，不用再靠颜色区分主次。
     */
    function layoutNebula(derived) {
      const W = 1000;
      const H = 700;
      // 单成员技能不各自成团，合成一团「独立技能」，否则画面被一堆同样的标签占满。
      const grouped = [];
      const singles = [];
      derived.clusters.forEach((cluster) => {
        if (cluster.members.length === 1) singles.push(cluster.members[0]);
        else grouped.push(cluster);
      });
      const clusters = grouped.slice();
      if (singles.length) {
        clusters.push({ id: 'solo', label: '独立技能', members: singles.slice(), solo: true });
      }
      const n = Math.max(1, clusters.length);
      const golden = Math.PI * (1 + Math.sqrt(5));
      const rnd = (seed) => {
        const v = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
        return v - Math.floor(v);
      };
      // 每团的外圈半径先定下来，团心排布要靠它做避让。
      // 外圈半径要跟得上标签宽度：8 个成员的团按旧公式只有 117，
      // 一圈五个标签（每个约 100 宽）就必然压字，所以系数和上限都放宽。
      const outerOf = (m) => (m > 1 ? Math.min(n <= 4 ? 124 : 176, 46 + Math.sqrt(m) * 32) : 0);
      const outers = clusters.map((c) => outerOf(c.members.length));
      // 团心沿椭圆环均分：团与团才成三角/环形分布，不会被撑成一条竖线或金字塔。
      // 环半径不能拍一个常数——8 个团挤在 R=250 的环上，相邻团心弦长只有 ~190，
      // 而大团外圈就有 134，必然叠成一坨。所以按「相邻弦长 ≥ 两个外圈 + 缝」反推半径。
      const maxOuter = outers.reduce((a, b) => Math.max(a, b), 0);
      const chordNeed = maxOuter * 2 + 48;
      const R = n <= 1 ? 0 : Math.max(
        n <= 2 ? 176 : n <= 5 ? 262 : 250,
        chordNeed / (2 * Math.sin(Math.PI / n)),
      );
      // 椭圆压到 0.78：包围盒比例贴近 1000×700，同时纵向弦长不至于短到叠在一起。
      const squash = 0.78;
      // 最大的团先排，且落在环的右下起点上，视觉重心才稳（不会压住标题方向）。
      const order = clusters
        .map((cluster, i) => ({ cluster, i, w: cluster.members.length }))
        .sort((a, b) => b.w - a.w);
      const slotOf = new Map(order.map((item, k) => [item.i, k]));
      const centers = clusters.map((cluster, i) => {
        const k = slotOf.get(i) || 0;
        const angle = -Math.PI / 2 + 0.42 + (2 * Math.PI * k) / n;
        const rad = R * (0.9 + rnd(i * 5.1) * 0.16);
        const big = Math.min(1, cluster.members.length / 12);
        return {
          x: Math.cos(angle) * rad * (1 - big * 0.12),
          y: Math.sin(angle) * rad * squash * (1 - big * 0.12),
          z: Math.sin(angle * 1.7) * rad * 0.42,
          angle,
        };
      });
      // 圆盘避让：两团外圈相加再留 34 的缝，谁被压就往反方向退，迭代几次就散开了。
      for (let pass = 0; pass < 60; pass += 1) {
        let moved = false;
        for (let a = 0; a < n; a += 1) {
          for (let b = a + 1; b < n; b += 1) {
            const ca = centers[a]; const cb = centers[b];
            let dx = cb.x - ca.x; let dy = cb.y - ca.y;
            const need = outers[a] + outers[b] + 40;
            let dist = Math.hypot(dx, dy);
            if (dist >= need) continue;
            if (dist < 0.001) { dx = 1; dy = 0.4; dist = 1.077; }
            const push = (need - dist) / 2 + 0.6;
            const ux = dx / dist; const uy = dy / dist;
            ca.x -= ux * push; ca.y -= uy * push;
            cb.x += ux * push; cb.y += uy * push;
            moved = true;
          }
        }
        // 拉回盘内，避免越推越远跑出画布。
        // 上限要跟着团的尺寸走：外圈已经到 176 时还按 372/258 夹，
        // 就等于把刚推开的团又挤回中间，画面上就是一坨叠一坨。
        const limX = Math.max(372, (maxOuter + 40) * 1.9);
        const limY = Math.max(258, (maxOuter + 40) * 1.25);
        centers.forEach((c) => {
          if (Math.abs(c.x) > limX) { c.x = Math.sign(c.x) * limX; moved = true; }
          if (Math.abs(c.y) > limY) { c.y = Math.sign(c.y) * limY; moved = true; }
        });
        if (!moved) break;
      }
      const points = new Array(derived.nodes.length).fill(null);
      clusters.forEach((cluster, ci) => {
        const c = centers[ci];
        const m = cluster.members.length;
        // 团内分两圈：外圈放多数，内圈补位。半径按 sqrt(m) 长，人多了才外扩。
        const outer = outers[ci];
        const inner = outer * 0.52;
        const outerCount = m <= 1 ? 0 : m > 7 ? Math.ceil(m * 0.62) : m;
        cluster.members.forEach((nodeIdx, k) => {
          const onOuter = k < outerCount;
          const ringN = onOuter ? outerCount : Math.max(1, m - outerCount);
          const ringIdx = onOuter ? k : k - outerCount;
          const rad = onOuter ? outer : inner;
          const tilt = rnd(nodeIdx) * 0.9 - 0.45;
          const angle = -Math.PI / 2 + (2 * Math.PI * ringIdx) / ringN + tilt * 0.34;
          points[nodeIdx] = {
            x: c.x + rad * Math.cos(angle),
            // 纵向压到 0.74：压太扁（0.66）时上下相邻的标签会顶在一起。
            y: c.y + rad * Math.sin(angle) * 0.74,
            z: c.z + Math.sin(angle * 1.7) * rad * 0.5,
            cluster: ci,
          };
        });
      });
      // 自适应铺满：算一次包围盒，把整团缩放平移到画布安全区。
      // 只有一团时也不会缩在中间一小块，团多时也不会溢出。
      const allX = [];
      const allY = [];
      centers.forEach((c) => { allX.push(c.x); allY.push(c.y); });
      points.forEach((p) => { if (p) { allX.push(p.x); allY.push(p.y); } });
      const minX = Math.min(...allX); const maxX = Math.max(...allX);
      const minY = Math.min(...allY); const maxY = Math.max(...allY);
      // 包围盒只含圆心，但真实占位还包括节点光晕（约 15）、光纤弯曲和下方标签
      // （最长约 110 宽、13 高）。把这些按屏幕像素并进 span，归一化后才是视觉贴合，
      // 而不是圆心贴合、边缘被裁。
      const padX = 46;      // 画布自身留白
      const padTop = 34;
      const padBottom = 62;
      const glyphX = 62;    // 标签半宽 + 节点半径
      const glyphTop = 18;  // 光晕上沿
      const glyphBottom = 30; // 标签下沿
      const spanX = Math.max(1, maxX - minX) + glyphX * 2;
      const spanY = Math.max(1, maxY - minY) + glyphTop + glyphBottom;
      const fit = Math.min(
        Math.max(1, W - padX * 2) / spanX,
        Math.max(1, H - padTop - padBottom) / spanY,
      );
      // 下限压到 0.5：团多、环大时宁可整体缩一点，也不能夹在 0.7 让画面溢出画布。
      const scale = Math.max(0.5, Math.min(3.6, fit));
      const cx0 = (minX + maxX) / 2;
      // 上下留白不等（标签在节点下方），所以中心要往留白少的一侧偏。
      const cy0 = (minY + maxY) / 2 - (padBottom - padTop) / 2 / scale;
      const place = (p) => ({
        // 默认视角 rot.y≈0.6，绕 Y 轴转会把横向压到 cos(0.6)≈0.83，
        // 所以横向多给一点，转起来才不显得左右空。
        x: (p.x - cx0) * scale * 1.16,
        y: (p.y - cy0) * scale,
        z: p.z * scale,
      });
      centers.forEach((c, i) => { centers[i] = { ...c, ...place(c) }; });
      points.forEach((p, i) => { if (p) points[i] = { ...p, ...place(p) }; });
      return { W, H, centers, points, clusters, scale };
    }

    /** 3D → 屏幕。k 是透视系数：>1 在前，<1 在后。 */
    function projectPoint(p, rotY, rotX) {
      const cy = Math.cos(rotY); const sy = Math.sin(rotY);
      const x1 = p.x * cy + p.z * sy;
      const z1 = -p.x * sy + p.z * cy;
      const cx = Math.cos(rotX); const sx = Math.sin(rotX);
      const y1 = p.y * cx - z1 * sx;
      const z2 = p.y * sx + z1 * cx;
      const k = 1 - z2 / 2600;
      return {
        x: 500 + x1 * k,
        y: 348 + y1 * k,
        k,
        depth: z2,
      };
    }

    /** 让某个 3D 点转到正前方（x≈0、离观察者最近）所需的角度。 */
    function angleFacing(p) {
      return Math.atan2(-p.x, p.z) + Math.PI;
    }

    /* 总览标签的字号（SVG 单位，随 viewBox 缩放）。估宽和 CSS 里的 .skm-node-label 要一起改。 */
    const LABEL_FONT = 12.5;
    const TITLE_FONT = 12.5;
    /* 工具条在 1000×700 的画布上约占顶部 44 个单位（11px 内边距 + 按钮高度，按画布缩放折算）。 */
    const CRUMB_INSET = 44;

    /** SVG 里拿不到真实字宽：按字号估——CJK 一个字宽，其余按 0.6 个字宽。 */
    function textWidth(text, font, tracking = 0) {
      let w = 0;
      for (const ch of String(text || '')) w += font * (ch.charCodeAt(0) > 255 ? 1 : 0.6) + tracking;
      return w;
    }

    /**
     * 总览标签排位。纯函数，不碰 DOM，方便直接测「任何角度下标签都不叠」。
     *
     * 规则：
     *  - 先让近景的星占住自己的位置，标签不能压在别的星上；
     *  - 簇名先排（成员标签要绕开它）：挂在整簇最上方或最下方，都不行就左右，再不行挑压住最少的；
     *  - 成员标签按「离视角近的先挑」，每簇最多 maxPerCluster 个，8 个候选位都排不下就不画：
     *    总览宁可少一个名字，也不要两个名字叠成一团；
     *  - 悬停 / 固定的星不受预算限制，实在排不下也照画（这是用户正指着的星）。
     *
     * @param {object} p
     * @param {Array<{x:number,y:number}>} p.screen   每颗星的屏幕坐标，按节点下标取
     * @param {number[]} p.order                       绘制顺序（远 → 近）
     * @param {Array} p.clusters                       总览里的团（下钻用的簇与总览团一一对应）
     * @param {Array<{ci:number,s:{x:number,y:number}}>} p.centers  各团团心的屏幕坐标
     * @param {Map<number,number>} p.clusterOfNode    节点下标 → 团下标
     * @param {number} p.W @param {number} p.H         画布尺寸
     * @param {(i:number)=>number} p.nearOf           节点下标 → 离视角的近处程度 0–1
     * @param {(name:string)=>number} p.widthOf       成员名估宽
     * @param {(label:string)=>number} [p.titleWidthOf] 簇名估宽
     * @param {number|null} p.pinned @param {number|null} p.hover
     * @returns {{labelAt: Map<number, {x,y,anchor,box}>, titleAt: Map<number, {x,y}>}}
     */
    function placeOverviewLabels({
      screen, order, clusters, centers, clusterOfNode, W, H, nearOf, widthOf, titleWidthOf,
      pinned = null, hover = null, threshold = 0.72, maxPerCluster = 4,
      inset = null,
    }) {
      const PAD = 4;
      const LINE = 16;
      // 画布顶部盖着一行工具条（簇数、暂停、重置），标签和簇名都不要钻到它下面去。
      const top = inset && inset.top ? inset.top : 0;
      const overlaps = (a, b) => overlapArea(a, b) > 0;
      const inside = (b) => b.x0 >= PAD && b.x1 <= W - PAD && b.y0 >= PAD + top && b.y1 <= H - PAD;
      const clear = (b, taken) => inside(b) && !taken.some((o) => overlaps(b, o));
      const measure = titleWidthOf || ((text) => textWidth(text, TITLE_FONT, 0.8) * 1.08);
      const taken = [];
      const labelAt = new Map();
      const titleAt = new Map();

      // 1) 近景的星占位（远景的星又小又虚，不占）。
      order.forEach((i) => {
        const s = screen[i];
        const near = nearOf(i);
        if (!s || near < 0.3) return;
        const r = 2.6 + 4.6 * near;
        taken.push({ x0: s.x - r - 2, x1: s.x + r + 2, y0: s.y - r - 2, y1: s.y + r + 2 });
      });

      // 2) 簇名
      (centers || []).forEach(({ ci, s }) => {
        const cluster = clusters[ci];
        if (!cluster) return;
        let topY = s.y;
        let botY = s.y;
        cluster.members.forEach((idx) => {
          const p = screen[idx];
          if (!p) return;
          topY = Math.min(topY, p.y);
          botY = Math.max(botY, p.y);
        });
        const half = measure(`${cluster.label} · ${cluster.members.length}`) / 2 + 3;
        const cx = Math.max(half + 6, Math.min(W - half - 6, s.x));
        const centeredAt = (x, y) => ({ x, y, box: { x0: x - half, x1: x + half, y0: y - 13, y1: y + 5 } });
        const sideAt = (dir) => centeredAt(s.x + dir * (half + 22), s.y + 4);
        const options = [centeredAt(cx, topY - 16), centeredAt(cx, botY + 26), sideAt(-1), sideAt(1)];
        let picked = options.find((o) => clear(o.box, taken));
        if (!picked) {
          // 都被占：留在画布内的候选里，挑压住别人最少的一个；团名不能丢。
          const inCanvas = options.filter((o) => inside(o.box));
          const pool = inCanvas.length ? inCanvas : options.slice(0, 1);
          picked = pool.reduce((best, o) => (sumOverlap(o.box, taken) < sumOverlap(best.box, taken) ? o : best), pool[0]);
        }
        titleAt.set(ci, { x: picked.x, y: picked.y });
        taken.push(clampBox(picked.box, W, H, PAD));
      });

      // 3) 成员标签：悬停 / 固定优先，其余按近处程度，且每簇有预算。
      const shownPerCluster = new Map();
      order
        .filter((i) => screen[i] && (nearOf(i) > threshold || pinned === i || hover === i))
        .sort((a, b) => Number(b === pinned || b === hover) - Number(a === pinned || a === hover) || nearOf(b) - nearOf(a))
        .forEach((i) => {
          const forced = pinned === i || hover === i;
          const ci = clusterOfNode.get(i) || 0;
          if (!forced && (shownPerCluster.get(ci) || 0) >= maxPerCluster) return;
          const s = screen[i];
          const r = 2.6 + 4.6 * nearOf(i);
          const w = widthOf(i);
          const boxOf = (c) => {
            const x0 = c.anchor === 'middle' ? c.x - w / 2 : c.anchor === 'end' ? c.x - w : c.x;
            return { x0, x1: x0 + w, y0: c.y - 13, y1: c.y + 4 };
          };
          const candidates = [
            { x: s.x, y: s.y + r + LINE, anchor: 'middle' },
            { x: s.x, y: s.y - r - 9, anchor: 'middle' },
            { x: s.x + r + 9, y: s.y + 4, anchor: 'start' },
            { x: s.x - r - 9, y: s.y + 4, anchor: 'end' },
            { x: s.x, y: s.y + r + LINE + 15, anchor: 'middle' },
            { x: s.x, y: s.y - r - 9 - 15, anchor: 'middle' },
            { x: s.x + r + 9, y: s.y + r + LINE, anchor: 'start' },
            { x: s.x - r - 9, y: s.y + r + LINE, anchor: 'end' },
          ];
          let picked = null;
          for (const cand of candidates) {
            const box = boxOf(cand);
            if (clear(box, taken)) { picked = { ...cand, box }; break; }
          }
          if (!picked && !forced) return; // 排不下就不画，不叠在别人身上
          if (!picked) picked = { ...candidates[0], box: boxOf(candidates[0]) };
          taken.push(picked.box);
          labelAt.set(i, picked);
          shownPerCluster.set(ci, (shownPerCluster.get(ci) || 0) + 1);
        });
      return { labelAt, titleAt };
    }

    function overlapArea(a, b) {
      return Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0))
        * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
    }

    function sumOverlap(box, taken) {
      return taken.reduce((sum, o) => sum + overlapArea(box, o), 0);
    }

    function clampBox(b, W, H, pad) {
      return {
        x0: Math.max(pad, b.x0), x1: Math.min(W - pad, b.x1),
        y0: Math.max(pad, b.y0), y1: Math.min(H - pad, b.y1),
      };
    }

    function StarMap(props) {
      const { skills, groupOf, groupName, statusOf, sourceOf, onOpen, query } = props;
      const [hover, setHover] = useState(null);
      const [zoomId, setZoomId] = useState(null);
      // 默认视角别转太侧：rot.y 越大，横向被 cos 压得越扁，两侧就空。
      const [rot, setRot] = useState({ x: -0.14, y: 0.34 });
      const rotRef = useRef(rot);
      const spinRef = useRef({ vx: 0, vy: 0.0018 });
      const dragRef = useRef(null);
      const clickGuardRef = useRef({ moved: false, at: 0 });
      const flyRef = useRef(null);
      const locateUntilRef = useRef(0);
      const [pinned, setPinned] = useState(null);
      const [dragging, setDragging] = useState(false);
      const [spinPaused, setSpinPaused] = useState(false);
      const derived = useMemo(
        () => deriveConstellations(skills, groupOf, sourceOf, groupName),
        [skills, groupOf, sourceOf, groupName],
      );

      // 星图布局要先算：下钻要按「画出来的团」找，否则总览里合成的「独立技能」团点不进去。
      const nebula = useMemo(() => layoutNebula(derived), [derived]);

      // 下钻：只保留这个簇的成员和簇内连线
      const zoomed = useMemo(() => {
        if (!zoomId) return null;
        const cluster = nebula.clusters.find((c) => c.id === zoomId);
        if (!cluster) return null;
        const indexOf = new Map(cluster.members.map((idx, k) => [idx, k]));
        return {
          cluster,
          nodes: cluster.members.map((idx) => derived.nodes[idx]),
          edges: derived.edges
            .filter((e) => indexOf.has(e.from) && indexOf.has(e.to))
            .map((e) => ({ ...e, from: indexOf.get(e.from), to: indexOf.get(e.to) })),
        };
      }, [derived, nebula, zoomId]);

      const focusLayout = useMemo(() => {
        if (!zoomed) return null;
        return layoutConstellations({
          nodes: zoomed.nodes,
          edges: zoomed.edges,
          clusters: [{ id: 'focus', label: zoomed.cluster.label, members: zoomed.nodes.map((_, k) => k) }],
        });
      }, [zoomed]);
      const [tick, setTick] = useState(0);

      const mapRef = useRef(null);
      // 滚出视口、切到别的页签、用户点了暂停，都要真的停下：
      // 以前是每帧算完位置再 setRot，暂停了也照样跑，白烧 CPU。
      const [onscreen, setOnscreen] = useState(true);
      const [spinRev, setSpinRev] = useState(0);
      const kickSpin = () => setSpinRev((n) => n + 1);

      useEffect(() => {
        const el = mapRef.current;
        if (!el || typeof IntersectionObserver === 'undefined') return undefined;
        const io = new IntersectionObserver((entries) => {
          const entry = entries[entries.length - 1];
          if (entry) setOnscreen(entry.isIntersecting);
        }, { threshold: 0.05 });
        io.observe(el);
        return () => io.disconnect();
      }, []);

      useEffect(() => {
        const onVisible = () => kickSpin();
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
      }, []);

      // 自转 + 惯性：只在这个视图真的可见、没暂停、没在拖拽时跑。
      useEffect(() => {
        if (spinPaused || dragging || !onscreen) return undefined;
        let raf = 0;
        let stopped = false;
        let last = performance.now();
        const loop = (now) => {
          if (stopped) return;
          if (document.hidden) { stopped = true; return; }
          const dt = Math.min(48, now - last) / 16.67;
          last = now;
          const spin = spinRef.current;
          if (!dragRef.current && Date.now() > locateUntilRef.current && !flyRef.current) {
            spin.vy += (0.0018 - spin.vy) * 0.012 * dt;
            spin.vx *= Math.pow(0.985, dt);
            const next = { x: rotRef.current.x + spin.vx * dt, y: rotRef.current.y + spin.vy * dt };
            const limit = 0.72;
            next.x = Math.max(-limit, Math.min(limit, next.x));
            // 转角小到看不见就不重渲染：惯性衰减完只剩极小的位移时不再白 setState。
            if (Math.abs(next.x - rotRef.current.x) > 0.0002 || Math.abs(next.y - rotRef.current.y) > 0.0002) {
              rotRef.current = next;
              setRot(next);
            }
          }
          raf = requestAnimationFrame(loop);
        };
        raf = requestAnimationFrame(loop);
        return () => { stopped = true; cancelAnimationFrame(raf); };
      }, [spinPaused, dragging, onscreen, spinRev]);

      // 搜索定位：把命中的技能转到正前方（飞过去，不是瞬移）。
      useEffect(() => {
        const needle = String(query || '').trim().toLowerCase();
        if (!needle) { setPinned(null); return; }
        const hit = derived.nodes.findIndex((s) => String(s.name || '').toLowerCase().includes(needle));
        if (hit < 0) return;
        setPinned(hit);
        const p = nebula.points[hit];
        if (!p) return;
        const target = { x: -0.12, y: angleFacing(p) };
        flyRef.current = { from: { ...rotRef.current }, to: target, t: 0 };
        locateUntilRef.current = Date.now() + 3600;
      }, [query, derived, nebula]);

      useEffect(() => {
        if (!flyRef.current) return;
        let raf = 0;
        const step = () => {
          const fly = flyRef.current;
          if (!fly) return;
          fly.t = Math.min(1, fly.t + 0.045);
          const e = 1 - Math.pow(1 - fly.t, 3);
          const next = {
            x: fly.from.x + (fly.to.x - fly.from.x) * e,
            y: fly.from.y + (fly.to.y - fly.from.y) * e,
          };
          rotRef.current = next;
          spinRef.current = { vx: 0, vy: 0 };
          setRot(next);
          if (fly.t < 1) raf = requestAnimationFrame(step);
          else { flyRef.current = null; kickSpin(); }
        };
        raf = requestAnimationFrame(step);
        return () => cancelAnimationFrame(raf);
      }, [query, derived, nebula]);

      const activeNodes = zoomed ? zoomed.nodes : derived.nodes;
      const activeEdges = zoomed ? zoomed.edges : derived.edges;
      const positions = zoomed ? focusLayout.positions : null;
      const neighbors = useMemo(() => {
        const set = new Set();
        if (hover === null) return set;
        activeEdges.forEach((e) => {
          if (e.from === hover) set.add(e.to);
          if (e.to === hover) set.add(e.from);
        });
        return set;
      }, [activeEdges, hover]);

      const trim = (from, to, r) => {
        const dx = to.x - from.x; const dy = to.y - from.y;
        const d = Math.hypot(dx, dy) || 1;
        return { x: to.x - (dx / d) * r, y: to.y - (dy / d) * r };
      };
      const shortName = (name, max = 18) => (String(name || '').length > max ? String(name).slice(0, max - 1) + '…' : name);
      // SVG 里拿不到真实字宽，按 10.5px 等宽字体的平均字宽估一半宽度，用于把标签夹在画布内。
      const labelHalfW = (name) => (shortName(name).length * 6.4) / 2;
      const toneColor = { ok: '#3fe3ff', off: '#5d7186', warn: '#ffc14d', err: '#ff6b81' };
      const HUES = ['#ff5ea8', '#3fe3ff', '#5affc0', '#ffd166', '#a78bfa', '#ff8f5e', '#4dd8ff', '#c8ff5e'];
      const hueOf = (i) => HUES[i % HUES.length];
      const fiber = (key, a, b, color, opts) => {
        const o = opts || {};
        const dx = b.x - a.x; const dy = b.y - a.y;
        const len = Math.hypot(dx, dy) || 1;
        const bend = o.bend === undefined ? Math.min(96, len * 0.28) : o.bend;
        const ox = (-dy / len) * bend; const oy = (dx / len) * bend;
        const d = `M${a.x},${a.y} Q${(a.x + b.x) / 2 + ox},${(a.y + b.y) / 2 + oy} ${b.x},${b.y}`;
        return [
          h('path', { key: key + '-b', className: 'skm-edge-base', d, stroke: color, strokeWidth: o.w || 1.1, opacity: o.dim ? 0.05 : (o.baseOpacity || 0.2) }),
          h('path', { key: key + '-f', className: 'skm-edge-flow', d, stroke: color, strokeWidth: o.w ? o.w + 0.8 : 1.7, opacity: o.dim ? 0.06 : (o.flowOpacity || 0.85) }),
        ];
      };
      const nodeEl = (skill, pos, i, dim, hue, side) => {
        const tone = toneColor[nodeToneOf(skill, statusOf ? statusOf(skill) : null)] || toneColor.ok;
        const color = hue || tone;
        // 标签按所在方位左右摆，避免星云里一排标签互相压。
        const dir = side === undefined ? 0 : side;
        const lx = dir > 0.28 ? pos.x + 11 : dir < -0.28 ? pos.x - 11 : pos.x;
        const ly = Math.abs(dir) > 0.28 ? pos.y + 3.5 : pos.y + 21;
        const anchor = dir > 0.28 ? 'start' : dir < -0.28 ? 'end' : 'middle';
        return h('g', {
          key: 'node-' + i,
          className: 'skm-node' + (dim ? ' is-dim' : ''),
          onClick: () => onOpen(skill),
          onMouseEnter: () => setHover(i),
          onMouseLeave: () => setHover(null),
          role: 'button',
          tabIndex: 0,
          'aria-label': `查看 ${skill.name} 详情`,
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen(skill); }
          },
        },
          h('title', null, `${skill.name}\n${skill.description || ''}`),
          h('circle', { className: 'skm-node-halo skm-node-pulse', cx: pos.x, cy: pos.y, r: 15, fill: color, style: { animationDelay: `${(i % 7) * 0.42}s` } }),
          h('circle', { className: 'skm-node-ring', cx: pos.x, cy: pos.y, r: 9.5, stroke: color }),
          h('circle', { className: 'skm-node-core', cx: pos.x, cy: pos.y, r: 5.2, fill: color, stroke: 'rgba(255,255,255,.8)', strokeWidth: 0.8 }),
          h('text', { className: 'skm-node-label', x: lx, y: ly, textAnchor: anchor }, shortName(skill.name)));
      };

      const children = [];
      children.push(h('defs', { key: 'defs' },
        h('radialGradient', { id: 'skmCoreGrad', key: 'g1' },
          h('stop', { offset: '0%', stopColor: '#ffffff', stopOpacity: 0.95 }),
          h('stop', { offset: '34%', stopColor: '#8ff0ff', stopOpacity: 0.85 }),
          h('stop', { offset: '72%', stopColor: '#2b7bff', stopOpacity: 0.4 }),
          h('stop', { offset: '100%', stopColor: '#0a2a6b', stopOpacity: 0 })),
        h('radialGradient', { id: 'skmCoreAura', key: 'g2' },
          h('stop', { offset: '0%', stopColor: '#7fe3ff', stopOpacity: 0.5 }),
          h('stop', { offset: '55%', stopColor: '#2f6bff', stopOpacity: 0.16 }),
          h('stop', { offset: '100%', stopColor: '#0a1030', stopOpacity: 0 })),
        h('filter', { id: 'skmGlow', key: 'f1', x: '-90%', y: '-90%', width: '280%', height: '280%' },
          h('feGaussianBlur', { stdDeviation: 3.2, result: 'blur' }),
          h('feMerge', null, h('feMergeNode', { in: 'blur' }), h('feMergeNode', { in: 'SourceGraphic' }))),
        h('filter', { id: 'skmBlurMid', key: 'f2', x: '-60%', y: '-60%', width: '220%', height: '220%' },
          h('feGaussianBlur', { stdDeviation: 0.7 })),
        h('filter', { id: 'skmBlurFar', key: 'f3', x: '-60%', y: '-60%', width: '220%', height: '220%' },
          h('feGaussianBlur', { stdDeviation: 1.6 })),
        h('marker', { id: 'skm-arrow', key: 'm1', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' },
          h('path', { d: 'M0,0 L8,4 L0,8 z', fill: '#a78bfa' }))));

      if (zoomed) {
        // 簇内：核心居中 + 节点环绕 + 光纤引用
        const p = focusLayout.placed[0];
        const hub = p ? { x: p.cx, y: p.cy } : { x: 500, y: 320 };
        if (p && p.n > 1) {
          children.push(h('circle', { key: 'ring-a', className: 'skm-core-ring', cx: p.cx, cy: p.cy, r: p.R + 34 }));
          children.push(h('circle', { key: 'ring-b', className: 'skm-core-ring', cx: p.cx, cy: p.cy, r: p.R - 26, style: { strokeDasharray: '1 14' } }));
        }
        children.push(h('circle', { key: 'hub-aura', className: 'skm-core-aura', cx: hub.x, cy: hub.y, r: 74, fill: 'url(#skmCoreAura)' }));
        children.push(h('circle', { key: 'hub-core', cx: hub.x, cy: hub.y, r: 26, fill: 'url(#skmCoreGrad)', filter: 'url(#skmGlow)' }));
        // 标签放到核心光晕的外沿：压在光球上会被亮光吃掉笔画。
        children.push(h('text', { key: 'hub-label', className: 'skm-core-label', x: hub.x, y: hub.y + 72 }, shortName(zoomed.cluster.label)));
        children.push(h('text', { key: 'hub-sub', className: 'skm-core-sub', x: hub.x, y: hub.y + 88 }, `${zoomed.nodes.length} 个技能`));
        activeNodes.forEach((skill, i) => {
          const pos = positions[i];
          if (!pos) return;
          const color = hueOf(i);
          const dim = hover !== null && hover !== i && !neighbors.has(i);
          children.push(...fiber('spoke-' + i, hub, trim(hub, pos, 28), color, { bend: 12, baseOpacity: 0.16, flowOpacity: 0.5, dim }));
        });
        activeEdges.forEach((edge, ei) => {
          const a = positions[edge.from]; const b0 = positions[edge.to];
          if (!a || !b0) return;
          const b = trim(a, b0, 12);
          const dim = hover !== null && hover !== edge.from && hover !== edge.to;
          const color = edge.kind === 'ref' ? '#a78bfa' : edge.kind === 'group' ? '#3fe3ff' : '#5affc0';
          children.push(...fiber('edge-' + ei, a, b, color, {
            bend: edge.kind === 'ref' ? Math.min(70, Math.hypot(b.x - a.x, b.y - a.y) * 0.22) : 0,
            w: edge.kind === 'ref' ? 1.4 : 1,
            baseOpacity: edge.kind === 'ref' ? 0.34 : 0.18,
            flowOpacity: edge.kind === 'ref' ? 0.95 : 0.6,
            dim,
          }));
        });
        activeNodes.forEach((skill, i) => {
          const pos = positions[i];
          if (!pos) return;
          children.push(nodeEl(skill, pos, i, hover !== null && hover !== i && !neighbors.has(i), hueOf(i)));
        });
      } else {
        // 总览：多团星云绕 Y 轴自转，远的虚、近的实，团心是引力核
        const screen = nebula.points.map((p) => (p ? projectPoint(p, rot.y, rot.x) : null));
        const clusterOfNode = new Map();
        nebula.clusters.forEach((c, ci) => c.members.forEach((idx) => clusterOfNode.set(idx, ci)));
        const depthOf = (i) => (screen[i] ? screen[i].depth : 0);

        // 团心光晕：按深度排序，远的先画
        const centerList = nebula.centers
          .map((c, ci) => ({ ci, s: projectPoint(c, rot.y, rot.x) }))
          .sort((a, b) => b.s.depth - a.s.depth);
        centerList.forEach(({ ci, s }) => {
          const cluster = nebula.clusters[ci];
          const color = hueOf(ci);
          const near = Math.max(0.35, Math.min(1, s.k));
          const size = (26 + cluster.members.length * 3.4) * s.k;
          children.push(h('circle', {
            key: 'halo-' + ci,
            cx: s.x,
            cy: s.y,
            r: size,
            fill: color,
            opacity: 0.06 + 0.07 * near,
            filter: 'url(#skmGlow)',
          }));
          children.push(h('circle', {
            key: 'halo-ring-' + ci,
            cx: s.x,
            cy: s.y,
            r: size * 1.16,
            fill: 'none',
            stroke: color,
            strokeWidth: 0.8,
            opacity: 0.14,
            strokeDasharray: '1 10',
          }));
          // 下钻热区：整团一块可点区域，不用精确点中某颗星。
          // 半径取「成员到团心的最远屏幕距离 + 14」，但不超过到最近邻团心的一半，
          // 否则两个团挨着时热区互相覆盖，点谁都会进错团。
          let maxDist = 0;
          cluster.members.forEach((idx) => {
            const p = screen[idx];
            if (!p) return;
            maxDist = Math.max(maxDist, Math.hypot(p.x - s.x, p.y - s.y));
          });
          let minGap = Infinity;
          centerList.forEach((other) => {
            if (other.ci === ci) return;
            minGap = Math.min(minGap, Math.hypot(other.s.x - s.x, other.s.y - s.y));
          });
          const hitR = Math.max(34, Math.min(maxDist + 14, Number.isFinite(minGap) ? minGap * 0.62 : maxDist + 14));
          children.push(h('circle', {
            key: 'bubble-' + ci,
            className: 'skm-cluster-bubble',
            cx: s.x,
            cy: s.y,
            r: hitR,
            fill: 'transparent',
            stroke: 'transparent',
            role: 'button',
            tabIndex: 0,
            'aria-label': `进入 ${cluster.label} 查看内部协作`,
            onClick: () => {
              if (clickGuardRef.current.moved) return;
              setZoomId(cluster.id);
              setHover(null);
            },
            onKeyDown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                setZoomId(cluster.id);
              }
            },
          }));
        });

        // 光纤：同簇连到团心；跨簇引用连两颗星
        const fiberList = [];
        derived.nodes.forEach((skill, i) => {
          const s = screen[i];
          if (!s) return;
          const ci = clusterOfNode.get(i) || 0;
          const c = centerList.find((x) => x.ci === ci);
          if (!c) return;
          fiberList.push({
            key: 'spoke-' + i,
            a: { x: c.s.x, y: c.s.y },
            b: s,
            color: hueOf(ci),
            depth: Math.min(s.depth, c.s.depth),
            kind: 'spoke',
            k: s.k,
          });
        });
        derived.edges.forEach((edge, ei) => {
          const a = screen[edge.from]; const b = screen[edge.to];
          if (!a || !b) return;
          fiberList.push({
            key: 'edge-' + ei,
            a,
            b,
            color: edge.kind === 'ref' ? '#a78bfa' : edge.kind === 'group' ? '#3fe3ff' : '#5affc0',
            depth: Math.max(a.depth, b.depth),
            kind: edge.kind,
            k: (a.k + b.k) / 2,
          });
        });
        fiberList.sort((x, y) => y.depth - x.depth).forEach((f) => {
          const near = Math.max(0.2, Math.min(1, f.k));
          const isRef = f.kind === 'ref';
          const isEdge = f.kind !== 'spoke';
          children.push(...fiber(f.key, f.a, f.b, f.color, {
            bend: isRef ? 30 : isEdge ? 8 : 16,
            w: isRef ? 1.3 : 0.9,
            baseOpacity: (isRef ? 0.2 : 0.1) * near + 0.02,
            flowOpacity: (isRef ? 0.7 : 0.34) * near,
            dim: false,
          }));
        });

        // 星：按深度从远到近绘制，近的盖住远的
        const order = derived.nodes
          .map((_, i) => i)
          .filter((i) => screen[i])
          .sort((a, b) => depthOf(b) - depthOf(a));
        // 总览负责看「星系结构」，下钻才负责读「成员名称」。标签怎么排见 placeOverviewLabels。
        const nearOf = (i) => Math.max(0.12, Math.min(1, (screen[i].k - 0.72) / 0.56));
        const labelWidth = (name) => textWidth(shortName(name), LABEL_FONT);
        const { labelAt, titleAt: clusterTitleAt } = placeOverviewLabels({
          screen,
          order,
          clusters: nebula.clusters,
          centers: centerList.map(({ ci, s }) => ({ ci, s })),
          clusterOfNode,
          W: nebula.W,
          H: nebula.H,
          nearOf,
          widthOf: labelWidth,
          pinned,
          hover,
          inset: { top: CRUMB_INSET },
        });
        order.forEach((i) => {
          const skill = derived.nodes[i];
          const s = screen[i];
          const ci = clusterOfNode.get(i) || 0;
          const color = hueOf(ci);
          const near = Math.max(0.12, Math.min(1, (s.k - 0.72) / 0.56));
          const isPinned = pinned === i;
          const isHit = hover === i || isPinned;
          const dim = hover !== null && hover !== i && !neighbors.has(i);
          const r = (2.6 + 4.6 * near) * (isHit ? 1.45 : 1);
          const blur = near < 0.34 ? 'url(#skmBlurFar)' : near < 0.62 ? 'url(#skmBlurMid)' : null;
          children.push(h('g', {
            key: 'star-' + i,
            className: 'skm-node' + (dim ? ' is-dim' : ''),
            // 记下所属簇：既方便排查分簇结果，也让外部工具能读到星与簇的对应关系。
            'data-cluster': (nebula.clusters[ci] || {}).label || '',
            onClick: () => {
              if (clickGuardRef.current.moved) return;
              onOpen(skill);
            },
            onMouseEnter: () => setHover(i),
            onMouseLeave: () => setHover(null),
            role: 'button',
            tabIndex: 0,
            'aria-label': `查看 ${skill.name} 详情`,
            onKeyDown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen(skill); }
            },
          },
            h('title', null, `${skill.name}\n${skill.description || ''}`),
            h('circle', {
              className: 'skm-node-halo' + (isHit ? '' : ' skm-node-pulse'),
              cx: s.x, cy: s.y, r: r * 3.1, fill: color,
              opacity: near * (isHit ? 0.32 : 0.16),
              filter: 'url(#skmGlow)',
              style: { animationDelay: `${(i % 7) * 0.5}s` },
            }),
            h('circle', { cx: s.x, cy: s.y, r, fill: color, stroke: 'rgba(255,255,255,.75)', strokeWidth: near > 0.5 ? 0.7 : 0.4, opacity: 0.35 + 0.65 * near, filter: blur }),
            isHit ? h('circle', {
              className: 'skm-focus-ring',
              cx: s.x, cy: s.y, r: r + 9,
              fill: 'none', stroke: '#ffffff', strokeWidth: 1,
              strokeDasharray: '3 5', opacity: 0.85,
            }) : null,
            labelAt.has(i) ? h('text', {
              className: 'skm-node-label',
              // 位置由上面的避让算法统一算好，这里只取结果。
              x: labelAt.get(i).x,
              y: labelAt.get(i).y,
              textAnchor: labelAt.get(i).anchor,
              // 能排上位置的标签都留得住字，只按景深轻微收一点；悬停/固定的星始终全亮。
              style: { opacity: isHit ? 1 : Math.min(1, 0.62 + near * 0.38) },
            }, shortName(skill.name)) : null));
        });

        // 簇名：位置在上面和成员标签一起排过，这里只取结果。
        centerList.forEach(({ ci, s }) => {
          const cluster = nebula.clusters[ci];
          const near = Math.max(0.3, Math.min(1, s.k));
          const at = clusterTitleAt.get(ci);
          children.push(h('text', {
            key: 'cname-' + ci,
            className: 'skm-cluster-name',
            x: at ? at.x : s.x,
            y: at ? at.y : s.y - 40,
            textAnchor: 'middle',
            style: { fill: hueOf(ci), opacity: 0.42 + 0.45 * near },
            }, `${shortName(cluster.label, 28)} · ${cluster.members.length}`));
        });
      }

      return h('div', { className: 'skm-mapwrap', ref: mapRef },
        zoomed
          ? h('div', { className: 'skm-map-crumb' },
              h(Btn, { size: 'sm', variant: 'quiet', onClick: () => { setZoomId(null); setHover(null); } }, '← 全景'),
              h('span', null, `${zoomed.cluster.label} · ${zoomed.nodes.length} 个技能`))
          : h('div', { className: 'skm-map-crumb' },
               // 用实际画出来的团数：单成员簇在总览里并成「独立技能」，按 derived 数会多报。
               h('span', null, `${nebula.clusters.length} 个协作簇 · ${derived.nodes.length} 个技能`),
               h('span', { className: 'skm-map-hint' }, '拖拽旋转 · 点击簇下钻'),
               h(Btn, { size: 'sm', variant: 'quiet', onClick: () => setSpinPaused((v) => !v), 'aria-label': spinPaused ? '继续星图自转' : '暂停星图自转' }, spinPaused ? '继续' : '暂停'),
               h(Btn, { size: 'sm', variant: 'quiet', onClick: () => { const next = { x: -0.14, y: 0.34 }; rotRef.current = next; spinRef.current = { vx: 0, vy: 0.0018 }; setRot(next); }, 'aria-label': '重置星图视角' }, '重置')),
        h('svg', {
          className: 'skm-map' + (dragging ? ' is-dragging' : '') + (spinPaused || !onscreen ? ' is-paused' : ''),
          viewBox: zoomed
            ? `0 0 ${focusLayout.W} ${focusLayout.height}`
            : `0 0 ${nebula.W} ${nebula.H}`,
          role: 'img',
          'aria-label': '技能协作星图',
          onPointerDown: zoomed ? undefined : (event) => {
            if (event.button !== 0) return;
            dragRef.current = { x: event.clientX, y: event.clientY, rot: { ...rotRef.current } };
            clickGuardRef.current = { moved: false, at: Date.now() };
            setDragging(true);
            if (event.currentTarget.setPointerCapture) event.currentTarget.setPointerCapture(event.pointerId);
          },
          onPointerMove: zoomed ? undefined : (event) => {
            const drag = dragRef.current;
            if (!drag) return;
            const dx = (event.clientX - drag.x) / 260;
            const dy = (event.clientY - drag.y) / 420;
            if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) clickGuardRef.current.moved = true;
            const next = { x: Math.max(-0.72, Math.min(0.72, drag.rot.x - dy)), y: drag.rot.y + dx };
            const prev = rotRef.current;
            spinRef.current = { vx: (next.x - prev.x) * 0.5, vy: (next.y - prev.y) * 0.5 };
            rotRef.current = next;
            setRot(next);
          },
          onPointerUp: zoomed ? undefined : () => {
            dragRef.current = null;
            setDragging(false);
          },
          onPointerLeave: zoomed ? undefined : () => {
            if (!dragRef.current) return;
            dragRef.current = null;
            setDragging(false);
          },
        }, children),
        h('div', { className: 'skm-map-legend' },
          h('span', null, h('span', { className: 'skm-legend-dot', style: { background: '#3fe3ff' } }), '启用'),
          h('span', null, h('span', { className: 'skm-legend-dot', style: { background: '#5d7186' } }), '停用 / 缺失'),
          h('span', null, h('span', { className: 'skm-legend-dot', style: { background: '#ffc14d' } }), '待处理'),
          h('span', null, h('span', { className: 'skm-legend-line', style: { borderColor: '#a78bfa' } }), '互相引用'),
          h('span', null, h('span', { className: 'skm-legend-line', style: { borderColor: '#3fe3ff' } }), '同分组'),
          h('span', null, h('span', { className: 'skm-legend-line', style: { borderColor: '#5affc0' } }), '同工程'),
          h('span', { className: 'skm-map-hint' }, '光纤流向 = 依赖方向')));
    }

    function CardGrid(props) {
      const { skills, groupOf, groupName, statusOf, sourceOf, onOpen } = props;
      return h('div', { className: 'skm-cards' },
        (skills || []).filter(Boolean).map((skill) => {
          const status = statusOf ? statusOf(skill) : null;
          const gid = groupOf ? groupOf(skill) : null;
          const src = sourceOf ? sourceOf(skill) : null;
          const tone = nodeToneOf(skill, status);
          const tags = [];
          if (gid && gid !== UNGROUPED) tags.push({ text: groupName ? groupName(gid) : gid, cls: '' });
          if (src && status && SOURCE_STATUS[status.status]) tags.push({ text: SOURCE_STATUS[status.status].label, cls: SOURCE_STATUS[status.status].tone === 'ok' ? '' : 'warn' });
          if (skill.shadowed) tags.push({ text: '被遮蔽', cls: 'warn' });
          if (skill.diagnostics && skill.diagnostics.length) tags.push({ text: `${skill.diagnostics.length} 项提示`, cls: 'warn' });
          return h('article', {
            key: rowKey(skill),
            className: 'skm-card',
            onClick: () => onOpen(skill),
            role: 'button',
            tabIndex: 0,
            onKeyDown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen(skill); }
            },
          },
            h('div', { className: 'skm-card-top' },
              h('span', { className: 'skm-card-dot' + (tone === 'ok' ? '' : ' ' + tone) }),
              h('span', { className: 'skm-card-name', title: skill.name }, skill.name)),
            h('p', { className: 'skm-card-desc', title: skill.description || '' }, skill.description || '（无描述）'),
            h('div', { className: 'skm-card-foot' },
              tags.map((t, i) => h('span', { key: i, className: 'skm-card-tag' + (t.cls ? ' ' + t.cls : '') }, t.text)),
              h('span', { className: 'skm-card-tag' }, skill.policyId === 'disabled' ? '已停用' : '启用中')));
        }));
    }

    function DetailDrawer(props) {
      const { skill, onClose, statusOf, sourceOf, busy, onChangePolicy, ...rest } = props;
      const status = statusOf ? statusOf(skill) : null;
      const src = sourceOf ? sourceOf(skill) : null;
      const conf = status && SOURCE_STATUS[status.status] ? SOURCE_STATUS[status.status] : null;
      useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') onClose(); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [onClose]);
      return h('div', { className: 'skm-drawer-veil', onClick: onClose },
        h('aside', { className: 'skm-drawer', role: 'dialog', 'aria-label': `${skill.name} 详情`, onClick: (event) => event.stopPropagation() },
          h('div', { className: 'skm-drawer-head' },
            h('div', null,
              h('div', { className: 'skm-drawer-title' }, skill.name),
              h('p', { className: 'skm-drawer-desc' }, skill.description || '（无描述）')),
            h(Btn, { className: 'icon-only', onClick: onClose, 'aria-label': '关闭详情' }, h(IconClose, { size: 12 }))),
          h('div', { className: 'skm-drawer-actions' },
            h(PolicyChip, {
              value: skill.policyId,
              label: skill.name,
              disabled: busy === rowKey(skill),
              onChange: onChangePolicy,
            }),
            src ? h('span', { className: `skm-badge ${conf ? conf.tone : 'muted'}` }, conf ? conf.label : '已绑定工程') : null),
          h(RowDetail, { skill, busy, ...rest })));
    }

    function ImportDialog(props) {
      const { open, onClose, strategy, onStrategy, onPick, plan, onApply, onCancelPlan, busy, fileName } = props;
      const inputRef = useRef(null);
      const dialogRef = useRef(null);
      useEffect(() => {
        if (open && dialogRef.current) dialogRef.current.focus();
      }, [open]);
      if (!open) return null;

      const summary = plan && plan.plan && plan.plan.summary ? plan.plan.summary : {};
      const actions = (plan && plan.plan && plan.plan.actions) || [];
      const problems = (plan && plan.problems) || [];

      return h('div', {
        className: 'skm-veil',
        role: 'presentation',
        onMouseDown: (event) => { if (event.target === event.currentTarget) onClose(); },
        onKeyDown: (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
          }
        },
      },
        h('div', { className: 'skm-dialog', ref: dialogRef, tabIndex: -1, role: 'dialog', 'aria-modal': 'true', 'aria-label': '导入技能包' },
          h('div', { className: 'skm-dialog-head' },
            h('h3', null, '导入技能包'),
            h(Btn, { className: 'icon-only', onClick: onClose, 'aria-label': '关闭' }, h(IconClose, { size: 12 }))),
          h('div', { className: 'skm-dialog-body' },
            h('p', { style: { margin: '0', color: 'var(--skm-label-3)' } },
              '支持本插件导出的带清单 zip，也支持裸包（<技能名>/SKILL.md、单个 SKILL.md、平铺 <技能名>.md）。导入前会校验清单 sha256 与 frontmatter。'),
            h('div', { className: 'skm-drop' },
              h('input', {
                ref: inputRef,
                type: 'file',
                accept: '.zip',
                'aria-label': '选择技能包 zip',
                onChange: (event) => {
                  const file = event.target.files && event.target.files[0];
                  if (file) onPick(file);
                },
              }),
              h('select', {
                className: 'skm-select',
                value: strategy,
                onChange: (event) => onStrategy(event.target.value),
                'aria-label': '重名处理策略',
              },
                h('option', { value: 'keep-both' }, '重名时保留两者'),
                h('option', { value: 'overwrite' }, '重名时覆盖'),
                h('option', { value: 'skip' }, '重名时跳过'))),
            fileName ? h('p', { style: { margin: '0 0 6px', color: 'var(--skm-label-3)' } }, `已选择：${fileName}`) : null,
            plan
              ? h('div', null,
                  h('p', { style: { margin: '4px 0' } }, `目标目录：${plan.targetDir}`),
                  h('div', { className: 'skm-plan-summary' },
                    ['create', 'overwrite', 'rename', 'skip', 'invalid'].map((kind) =>
                      h('span', { key: kind, className: 'skm-badge muted' }, `${kind} ${summary[kind] ?? 0}`))),
                  problems.length
                    ? h('p', { style: { margin: '4px 0', color: 'var(--skm-warn)' } },
                        `包级提示 ${problems.length} 条：${problems.map((p) => p.message).join('；')}`)
                    : null,
                  actions.length
                    ? h('table', { className: 'skm-plan' },
                        h('thead', null, h('tr', null,
                          h('th', null, '技能'), h('th', null, '动作'), h('th', null, '目标名'), h('th', null, '提示'))),
                        h('tbody', null, actions.map((action, index) => h('tr', { key: index },
                          h('td', null, action.name),
                          h('td', null, action.kind),
                          h('td', null, action.to ?? action.name),
                          h('td', null, (action.problems || []).map((p) => p.message).join('；') || '—')))))
                    : null)
              : null),
          h('div', { className: 'skm-dialog-foot' },
            plan ? h(Btn, { onClick: onCancelPlan, disabled: !!busy }, '重新选择') : null,
            h(Btn, { onClick: onClose }, '关闭'),
            plan ? h(Btn, { variant: 'primary', disabled: !!busy, onClick: onApply }, busy === 'import-apply' ? '导入中…' : '确认导入') : null)));
    }

    /**
     * 工程来源面板：扫描工程 → 绑定 → 看差异 → 同步。
     *
     * 为什么做成一个对话框而不是详情页里的几个按钮：
     * 「工程发布了新版本」是**跨技能**的事——一次要处理的往往是"哪几个技能要跟着动"。
     * 塞进每一行详情，用户得逐个点开才知道这次要动什么。
     */
    function SourcePanel(props) {
      const {
        open, onClose, items = [], counts = null, sourceBusy = false,
        onCheck, onPlan, onUpdate, onUnbind, onBind, onFollow, onUnfollow, onInstall, onInstallAll,
        discoverLoading = false, discoverImporting = false, projectRoot = '', discoverResult = null, discoverError = null,
        discoverMode = 'auto', onDiscoverMode, onProjectRoot, onDiscover, discoverOpen = false, onToggleDiscover,
        plan = null, planBusy = false,
      } = props;
      // 行内「更多」：把低频/危险动作（跟随、解除）收起来，默认只露两个按钮
      const [menuId, setMenuId] = useState(null);
      if (!open) return null;

      const statusChip = (item) => {
        const tone = SOURCE_STATUS[item.status] || SOURCE_STATUS.error;
        return h('span', { className: `skm-badge ${tone.tone}`, title: item.hint || tone.hint }, tone.label);
      };

      const summaryChips = counts
        ? [
            ['upstreamChanged', '有更新', 'warn'],
            ['conflict', '需确认', 'warn'],
            ['localChanged', '本地改过', 'muted'],
            ['missingUpstream', '工程里没了', 'muted'],
            ['missingInstalled', '本地缺失', 'err'],
            ['linkBroken', '跟随已断开', 'warn'],
            ['error', '检查失败', 'err'],
            ['synced', '已同步', 'ok'],
          ]
            .filter(([key]) => counts[key] > 0)
            .map(([key, label, tone]) => h('span', { key, className: `skm-badge ${tone}` }, `${label} ${counts[key]}`))
        : null;

      const renderPlan = (item) => {
        const data = plan && plan.id === item.id ? plan.data : null;
        if (planBusy && plan && plan.id === item.id) {
          return h('div', { style: { marginTop: 6, color: 'var(--skm-label-3)' } }, '正在读取差异…');
        }
        if (!data) return null;
        const p = data.plan || { files: [], summary: {} };
        const shown = p.files.slice(0, 30);
        return h('div', { className: 'skm-planbox' },
          h('div', { className: 'skm-plan-summary' },
            h('span', { className: 'skm-badge ok' }, `新增 ${p.summary.added ?? 0}`),
            h('span', { className: 'skm-badge warn' }, `修改 ${p.summary.changed ?? 0}`),
            h('span', { className: 'skm-badge muted' }, `删除 ${p.summary.removed ?? 0}`),
            data.git && data.git.shortCommit
              ? h('span', { className: 'skm-badge muted' }, `工程 ${data.git.shortCommit}`)
              : null),
          p.files.length
            ? h('table', { className: 'skm-plan' },
                h('thead', null, h('tr', null, h('th', null, '文件'), h('th', null, '动作'), h('th', null, '大小'))),
                h('tbody', null, shown.map((file, index) => h('tr', { key: index },
                  h('td', { className: 'mono' }, file.path),
                  h('td', null, file.status === 'added' ? '新增' : file.status === 'removed' ? '删除（本地有、工程没有）' : '修改'),
                  h('td', null, file.bytes === undefined ? '—' : fmtBytes(file.bytes))))))
            : h('p', { style: { margin: '4px 0', color: 'var(--skm-label-3)' } }, '两侧内容没有差异。'),
          p.files.length > shown.length
            ? h('p', { style: { margin: '4px 0', color: 'var(--skm-label-3)' } }, `还有 ${p.files.length - shown.length} 个文件未列出。`)
            : null,
          h('div', { style: { display: 'flex', gap: 6, marginTop: 6 } },
            h(Btn, {
              size: 'sm',
              variant: 'primary',
              disabled: sourceBusy,
              onClick: () => onUpdate(item),
            }, '确认同步'),
            h('span', { style: { alignSelf: 'center', color: 'var(--skm-label-3)', fontSize: 11 } },
              '同步前会自动把本地现状存进版本历史，可回滚。')));
      };

      const renderBinding = (item) => {
        const upstream = item.upstream || {};
        const mode = BINDING_MODE_MAP[upstream.mode] || BINDING_MODE_MAP.sync;
        const watching = upstream.mode === 'watch';
        const menuOpen = menuId === item.id;
        return h('div', { key: item.id, style: { padding: '8px 0', borderTop: '.5px solid var(--skm-border-1)' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: 12 } }, item.name),
            statusChip(item),
            h('span', { className: 'skm-badge muted', title: mode.hint }, mode.label),
            h('span', {
              style: { flex: 1, minWidth: 140, fontFamily: 'var(--skm-mono)', fontSize: 11, color: 'var(--skm-label-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              title: `${upstream.projectRoot || ''} / ${upstream.relPath || ''}`,
            }, `${upstream.label || '工程'} · ${upstream.relPath || ''}${item.git && item.git.shortCommit ? ` @${item.git.shortCommit}` : ''}`),
            h(Btn, { size: 'sm', variant: 'outline', disabled: sourceBusy || planBusy, onClick: () => onPlan(item) }, '差异'),
            watching
              ? h(Btn, { size: 'sm', disabled: sourceBusy, onClick: () => onUnfollow(item) }, '取消跟随')
              : h(Btn, {
                  size: 'sm',
                  variant: 'primary',
                  disabled: sourceBusy || !item.canSync,
                  title: item.canSync ? '以工程侧为准覆盖本地（同步前自动备份）' : (item.hint || '当前没有可同步的更新'),
                  onClick: () => onUpdate(item),
                }, item.canSync ? '同步' : '已是最新'),
            h(Btn, {
              size: 'sm',
              variant: 'outline',
              disabled: sourceBusy,
              title: '更多操作：跟随 / 解除',
              'aria-expanded': menuOpen,
              onClick: () => setMenuId(menuOpen ? null : item.id),
            }, '⋯')),
          menuOpen
            ? h('div', { style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } },
                watching
                  ? h(Btn, { size: 'sm', variant: 'outline', disabled: sourceBusy, onClick: () => { setMenuId(null); onUnfollow(item); } }, '取消跟随')
                  : h(Btn, { size: 'sm', variant: 'outline', disabled: sourceBusy, onClick: () => { setMenuId(null); onFollow(item); } }, '实时跟随'),
                h(Btn, { size: 'sm', variant: 'outline', disabled: sourceBusy, onClick: () => { setMenuId(null); onUnbind(item); } }, '解除绑定'),
                h('span', { style: { alignSelf: 'center', fontSize: 11, color: 'var(--skm-label-3)' } },
                  '实时跟随 = 本地目录指向工程，不需要再同步；解除只删绑定记录。'))
            : null,
          item.status === 'local-changed' || item.status === 'conflict'
            ? h('p', { style: { margin: '4px 0 0', fontSize: 11, color: 'var(--skm-warn)' } },
                item.status === 'conflict'
                  ? '两边都改过：先点「差异」确认工程侧的改动是你想要的。'
                  : '本地改过，工程侧没有新内容：同步会把本地改动覆盖掉。')
            : null,
          item.status === 'link-broken'
            ? h('p', { style: { margin: '4px 0 0', fontSize: 11, color: 'var(--skm-warn)' } },
                '跟随链接失效了（工程目录改名或移动了）。可以先「取消跟随」保住副本，再重新绑定。')
            : null,
          renderPlan(item));
      };

      const renderDiscover = () => {
        const result = discoverResult;
        const installsOf = (candidate) => candidate.installs || [];
        const uninstalled = result && Array.isArray(result.skills)
          ? result.skills.filter((candidate) => installsOf(candidate).length === 0)
          : [];

        /* 候选技能一行：名字 + 版本 + 路径 + 动作 */
        const candidateRow = (candidate) => {
          const installs = installsOf(candidate);
          const actions = installs.length === 0
            ? h(Btn, {
                size: 'sm',
                variant: 'primary',
                disabled: sourceBusy || discoverImporting,
                title: '把这个技能从工程复制到用户级技能库 ~/.dsh/skills，再按上方方式绑定',
                onClick: () => onInstall(candidate, result),
              }, '拉取到 ~/.dsh/skills')
            : installs.map((install) => {
                if (install.kind === 'flat') {
                  return h('span', { key: `${install.sourceKey}::${install.kind}`, className: 'skm-badge muted', title: '工程侧是目录形态，平铺 .md 无法绑定' }, '平铺 .md 不支持绑定');
                }
                if (install.bound) {
                  return h('span', { key: `${install.sourceKey}::${install.kind}`, className: 'skm-badge ok' }, '已绑定');
                }
                const outsideRoot = install.inSkillsRoot === false;
                return h(Btn, {
                  key: `${install.sourceKey}::${install.kind}`,
                  size: 'sm',
                  variant: 'outline',
                  disabled: sourceBusy || outsideRoot,
                  title: outsideRoot
                    ? '这个技能不在用户级技能库 ~/.dsh/skills 下，先拉取过去再绑定'
                    : `${install.sourceLabel}（优先级 ${install.rank}）`,
                  onClick: () => onBind(candidate, install, result),
                }, outsideRoot ? '非用户级' : '绑定');
              });
          return h('div', { key: candidate.relPath, style: { padding: '6px 0', borderTop: '.5px solid var(--skm-border-1)' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('strong', { style: { fontSize: 12 } }, candidate.name),
              candidate.version ? h('span', { className: 'skm-badge muted' }, `v${candidate.version}`) : null,
              h('span', {
                style: { flex: 1, minWidth: 140, fontFamily: 'var(--skm-mono)', fontSize: 11, color: 'var(--skm-label-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                title: candidate.relPath,
              }, candidate.relPath),
              actions));
        };

        let results = null;
        if (result) {
          if (result.exists === false) {
            results = h('p', { style: { margin: '4px 0', color: 'var(--skm-label-3)' } }, '这个目录不存在，检查一下路径。');
          } else if (result.skills.length === 0) {
            results = h('p', { style: { margin: '4px 0', color: 'var(--skm-label-3)' } },
              '没找到技能包（含 SKILL.md 的目录）。可能还没拉取下来，或技能不在这个工程里。');
          } else {
            results = h('div', { className: 'skm-discover-list' },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h('p', { style: { margin: '4px 0', flex: 1, color: 'var(--skm-label-3)' } },
                  `发现 ${result.skills.length} 个技能包${result.git && result.git.shortCommit ? ` · ${result.git.shortCommit}` : ''}`
                  + (uninstalled.length > 0 ? `，${uninstalled.length} 个本地还没有` : '')),
                uninstalled.length > 0
                  ? h(Btn, {
                      size: 'sm',
                      variant: 'outline',
                      disabled: sourceBusy || discoverLoading || discoverImporting,
                      title: '把本地还没有的技能全部复制到 ~/.dsh/skills，并按上方方式绑定',
                      onClick: () => onInstallAll(uninstalled, result),
                    }, discoverImporting ? '拉取中…' : `全部拉取到 ~/.dsh/skills（${uninstalled.length}）`)
                  : null),
              result.skills.map(candidateRow));
          }
        }

        return h('div', { style: { marginTop: 12, borderTop: '.5px solid var(--skm-border-1)', paddingTop: 8 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h(Btn, { size: 'sm', variant: 'outline', onClick: onToggleDiscover, 'aria-expanded': Boolean(discoverOpen) },
              discoverOpen ? '收起绑定入口' : '绑定到工程…'),
            h('span', { style: { fontSize: 11, color: 'var(--skm-label-3)' } },
              '把本机技能绑定到工程里的同名副本')),
          discoverOpen
            ? h('div', null,
                h('p', { style: { margin: '6px 0', color: 'var(--skm-label-3)' } },
                  '填工程根目录（含 .git 或 package.json 的那一层），扫描出里面的技能包。拉取会把技能复制到 ~/.dsh/skills；绑定只记录关系，不动任何文件。'),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '6px 0' } },
                  h('span', { style: { fontSize: 11, color: 'var(--skm-label-3)' } }, '绑定后：'),
                  BINDING_MODES.map((option) => h('button', {
                    key: option.id,
                    type: 'button',
                    className: `skm-btn skm-btn-sm${discoverMode === option.id ? ' skm-btn-primary' : ' skm-btn-outline'}`,
                    title: option.hint,
                    'aria-pressed': discoverMode === option.id,
                    onClick: () => onDiscoverMode(option.id),
                  }, option.label)),
                  h('span', { style: { fontSize: 11, color: 'var(--skm-label-3)' } },
                    (BINDING_MODE_MAP[discoverMode] || BINDING_MODE_MAP.auto).hint)),
                h('div', { className: 'skm-drop' },
                  h('input', {
                    className: 'skm-select',
                    style: { flex: 1, minWidth: 220 },
                    placeholder: '例如 D:\\work\\emp-platform',
                    value: projectRoot,
                    spellCheck: false,
                    'aria-label': '工程根目录',
                    onChange: (event) => onProjectRoot(event.target.value),
                    onKeyDown: (event) => { if (event.key === 'Enter') onDiscover(); },
                  }),
                  h(Btn, { size: 'sm', variant: 'outline', disabled: discoverLoading, onClick: onDiscover },
                    discoverLoading ? '扫描中…' : '扫描')),
                discoverError ? h('p', { style: { color: 'var(--skm-err)', margin: '4px 0' } }, discoverError) : null,
                results)
            : null);
      };

      return h('div', {
        className: 'skm-veil',
        role: 'presentation',
        onMouseDown: (event) => { if (event.target === event.currentTarget) onClose(); },
        onKeyDown: (event) => {
          if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
        },
      },
        h('div', { className: 'skm-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': '工程来源', style: { width: 'min(680px, 100%)' } },
          h('div', { className: 'skm-dialog-head' },
            h('h3', null, '工程来源'),
            h(Btn, { className: 'icon-only', onClick: onClose, 'aria-label': '关闭' }, h(IconClose, { size: 12 }))),
          h('div', { className: 'skm-dialog-body' },
            h('p', { style: { margin: '0 0 8px', color: 'var(--skm-label-3)' } },
              '技能都在用户级技能库 ~/.dsh/skills。绑定到工程里的技能目录后，这里会告诉你工程侧有没有新内容，并支持一键同步（同步前自动备份，可回滚）。'),
            summaryChips && summaryChips.length ? h('div', { className: 'skm-plan-summary' }, summaryChips) : null,
            items.length
              ? h('div', null, items.map(renderBinding))
              : h('p', { style: { margin: '10px 0', color: 'var(--skm-label-3)' } },
                  '还没有绑定任何工程。展开下面的入口，填工程根目录后扫描即可。'),
            renderDiscover()),
          h('div', { className: 'skm-dialog-foot' },
            h(Btn, { size: 'sm', disabled: sourceBusy, onClick: onCheck }, sourceBusy ? '检查中…' : '重新检查'),
            h(Btn, { onClick: onClose }, '关闭'))));
    }

    /* ---------------- 自动捕获（0.11.0） ---------------- */

    const AUTO_ACTIONS = {
      imported: { label: '已导入', tone: 'ok' },
      failed: { label: '失败', tone: 'err' },
    };

    const AUTO_INTERVALS = [
      { id: 600000, label: '10 分钟' },
      { id: 1800000, label: '30 分钟' },
      { id: 3600000, label: '1 小时' },
    ];

    const BINDING_MODE_LABEL = { auto: '自动同步', sync: '手动同步', watch: '实时跟随' };

    /**
     * 自动捕获面板。
     *
     * 开关与间隔做成"点即生效"，没有保存按钮：这是一个后台策略，用户点的就是最终状态，
     * 多一步确认只会让人怀疑到底生效没有。危险动作（导入）仍然只由「立即扫描」显式触发一次，
     * 之后交给宿主定时器。
     */
    function AutoCapturePanel(props) {
      const { open, onClose, data = null, ready = null, busy = false, onRefresh, onToggle, onInterval, onRun } = props;
      if (!open) return null;

      const enabled = !data || data.enabled !== false;
      const pending = data && Array.isArray(data.pending) ? data.pending : [];
      const dirs = data && Array.isArray(data.dirs) ? data.dirs : [];
      const log = data && Array.isArray(data.log) ? data.log.slice(0, 10) : [];

      const chips = data
        ? h('div', { className: 'skm-plan-summary' },
            h('span', { className: `skm-badge ${enabled ? 'ok' : 'muted'}` }, enabled ? '自动捕获已开启' : '自动捕获已关闭'),
            dirs.length ? h('span', { className: 'skm-badge muted' }, `${dirs.length} 个工程目录`) : null,
            pending.length ? h('span', { className: 'skm-badge warn' }, `待导入 ${pending.length}`) : null,
            data.lastRunAt ? h('span', { className: 'skm-badge muted' }, `上次扫描 ${relTime(data.lastRunAt)}`) : null)
        : null;

      const controls = data
        ? h('div', { className: 'skm-drop', style: { flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 11, color: 'var(--skm-label-3)' } }, '状态：'),
            h('button', {
              type: 'button',
              className: `skm-btn skm-btn-sm${enabled ? ' skm-btn-primary' : ' skm-btn-outline'}`,
              'aria-pressed': enabled,
              disabled: busy,
              onClick: () => onToggle(true),
            }, '开启'),
            h('button', {
              type: 'button',
              className: `skm-btn skm-btn-sm${!enabled ? ' skm-btn-primary' : ' skm-btn-outline'}`,
              'aria-pressed': !enabled,
              disabled: busy,
              onClick: () => onToggle(false),
            }, '关闭'),
            h('span', { style: { fontSize: 11, color: 'var(--skm-label-3)', marginLeft: 8 } }, '间隔：'),
            AUTO_INTERVALS.map((option) => h('button', {
              key: option.id,
              type: 'button',
              className: `skm-btn skm-btn-sm${data.intervalMs === option.id ? ' skm-btn-primary' : ' skm-btn-outline'}`,
              disabled: busy,
              onClick: () => onInterval(option.id),
            }, option.label)),
            h(Btn, { size: 'sm', variant: 'outline', disabled: busy, onClick: onRun },
              busy ? '扫描中…' : '立即扫描'))
        : null;

      const dirTable = dirs.length
        ? h('div', { style: { overflowX: 'auto', WebkitOverflowScrolling: 'touch' } },
            h('table', { className: 'skm-plan', style: { minWidth: 420, marginBottom: 0 } },
              h('thead', null, h('tr', null,
                h('th', null, '工程'), h('th', null, '目录'), h('th', null, '绑定模式'), h('th', null, '技能数'),
              )),
              h('tbody', null,
                dirs.map((d) => h('tr', { key: d.dir },
                  h('td', null, d.label || '—'),
                  h('td', { className: 'mono' }, d.relDir),
                  h('td', { style: { whiteSpace: 'nowrap' } }, BINDING_MODE_LABEL[d.mode] || d.mode || '—'),
                  h('td', null, d.skip ? '目录不存在' : String(d.count ?? '—')),
                )),
              ),
            ),
          )
        : h('p', { style: { margin: '8px 0', color: 'var(--skm-label-3)' } },
            '还没有工程来源绑定。先到「工程来源」里扫描并绑定一次，自动捕获才有目标目录——它只认已经绑定过的工程。');

      const pendingList = pending.length
        ? h('div', null,
            h('p', { style: { margin: '10px 0 4px', fontWeight: 600 } }, '待导入'),
            pending.map((c) => h('div', { key: c.relPath, style: { display: 'flex', gap: 8, alignItems: 'center', padding: '2px 0', fontSize: 12 } },
              h('span', { className: 'mono' }, c.name),
              h('span', { className: 'skm-badge muted' }, c.relPath))))
        : null;

      const logList = log.length
        ? h('div', null,
            h('p', { style: { margin: '10px 0 4px', fontWeight: 600 } }, '最近记录'),
            log.map((entry) => {
              const meta = AUTO_ACTIONS[entry.action] || { label: entry.action, tone: 'muted' };
              return h('div', { key: `${entry.at}-${entry.name}-${entry.action}`, style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '2px 0', fontSize: 12 } },
                h('span', { className: 'mono', style: { minWidth: 96, color: 'var(--skm-label-3)' } }, fmtTime(entry.at)),
                h('span', { className: `skm-badge ${meta.tone}` }, meta.label),
                h('span', { style: { whiteSpace: 'nowrap' } }, entry.name),
                entry.message
                  ? h('span', { style: { color: 'var(--skm-err)', flexBasis: '100%', paddingLeft: 104 } }, entry.message)
                  : entry.bound ? h('span', { className: 'skm-badge ok' }, '已自动绑定') : null);
            }))
        : null;

      return h('div', {
        className: 'skm-veil',
        role: 'presentation',
        onMouseDown: (event) => { if (event.target === event.currentTarget) onClose(); },
        onKeyDown: (event) => {
          if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
        },
      },
        h('div', { className: 'skm-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': '自动捕获', style: { width: 'min(680px, 92vw)', maxWidth: '92vw' } },
          h('div', { className: 'skm-dialog-head' },
            h('h3', null, '自动捕获'),
            h(Btn, { className: 'icon-only', onClick: onClose, 'aria-label': '关闭' }, h(IconClose, { size: 12 }))),
          h('div', { className: 'skm-dialog-body' },
            ready === false
              ? h('p', { style: { color: 'var(--skm-err)' } },
                  '当前宿主里还没有自动捕获接口（需要 0.11.0 及以上的 dsh-skill-manager，重启 DSH 后生效）。')
              : h('div', null,
                  h('p', { style: { margin: '0 0 8px', color: 'var(--skm-label-3)' } },
                    '只要有过「工程来源」绑定，这些工程目录里的技能包就会被自动发现：本地还没有的，复制进 ~/.dsh/skills 并自动绑定；本地已有的、已经绑定的，跳过不重复处理。'),
                  chips,
                  controls,
                  dirTable,
                  pendingList,
                  logList)),
          h('div', { className: 'skm-dialog-foot' },
            h(Btn, { size: 'sm', disabled: busy, onClick: onRefresh }, '重新读取'),
            h(Btn, { onClick: onClose }, '关闭'))));
    }

    /* ---------------- 页面 ---------------- */

    function SkillManagerPage() {
      const [listData, setListData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState(null);
      const [notice, setNotice] = useState(null);
      const [busy, setBusy] = useState(null);
      const [query, setQuery] = useState('');
      const [filter, setFilter] = useState('all');
      const [selected, setSelected] = useState(() => new Set());
      const [expandedKey, setExpandedKey] = useState(null);
      // 0.10.1：默认卡片。星图很吃资源（常驻 rAF + 几十颗星的光晕/流光），
      // 只在用户主动点「星图」时才挂载，不挂载就不会有布局计算和动画循环。
      const [view, setView] = useState('cards');
      const [drawerKey, setDrawerKey] = useState(null);
      const [detailState, setDetailState] = useState({ data: null, loading: false, error: null });
      const [selectedRev, setSelectedRev] = useState(null);
      const [note, setNote] = useState('');
      const [tag, setTag] = useState('');
      const [cmp, setCmp] = useState(null);
      const [diff, setDiff] = useState(null);
      const [annoOpen, setAnnoOpen] = useState(false);
      const [statusMap, setStatusMap] = useState({});
      const [statusLoading, setStatusLoading] = useState(false);
      const [bannerDismissed, setBannerDismissed] = useState(false);
      const [importOpen, setImportOpen] = useState(false);
      const [importFile, setImportFile] = useState(null);
      const [importPlan, setImportPlan] = useState(null);
      const [strategy, setStrategy] = useState('keep-both');
      // 分组与排序：layout 由服务端随 list 下发，本地只保留一份副本用于乐观更新
      const [layout, setLayout] = useState({ version: 1, groups: [], assignments: {}, order: [] });
      const [organize, setOrganize] = useState(false);
      const [drag, setDrag] = useState(null);
      const [groupDrag, setGroupDrag] = useState(null);
      const [closedGroups, setClosedGroups] = useState(() => new Set());
      // 新建分组改成内联输入：Electron 的 window.prompt 常被禁用，点了没有任何反应
      const [newGroupOpen, setNewGroupOpen] = useState(false);
      const [newGroupName, setNewGroupName] = useState('');
      // 路由探测的重新触发计数（重新扫描时顺便再探一次）
      const [refreshTick, setRefreshTick] = useState(0);
      const [routeWarningDismissed, setRouteWarningDismissed] = useState(false);
      // 拖拽投放栏当前高亮的分组（拖到哪个 chip 上）
      const [dropTargetId, setDropTargetId] = useState(null);

      /* ---------------- 工程来源（0.5.0） ---------------- */
      // 绑定列表与其检查结果；sourceReady=false 表示宿主进程里还没有这批路由
      const [sourceData, setSourceData] = useState(null);
      const [sourceBusy, setSourceBusy] = useState(false);
      const [sourceReady, setSourceReady] = useState(null);
      const [sourceOpen, setSourceOpen] = useState(false);
      const [sourceBannerDismissed, setSourceBannerDismissed] = useState(false);
      const [discoverState, setDiscoverState] = useState({ open: false, loading: false, projectRoot: '', mode: 'auto', result: null, error: null, importing: false });
      // 差异预览：{ id, data }；id 用来保证"表格显示在点开的那一行下面"
      const [planState, setPlanState] = useState(null);
      const [planBusy, setPlanBusy] = useState(false);

      /* ---------------- 自动捕获（0.11.0） ---------------- */

      const [autoOpen, setAutoOpen] = useState(false);
      const [autoData, setAutoData] = useState(null);
      const [autoBusy, setAutoBusy] = useState(false);
      const [autoReady, setAutoReady] = useState(null);

      const run = useCallback(async (label, fn) => {
        setBusy(label);
        setError(null);
        try {
          return await fn();
        } catch (e) {
          setError(e && e.message ? e.message : String(e));
          return null;
        } finally {
          setBusy(null);
        }
      }, []);

      const refreshStatus = useCallback(async () => {
        setStatusLoading(true);
        try {
          const data = await api(R.status);
          const map = {};
          for (const item of data.items || []) map[`${item.sourceKey}::${item.name}`] = item;
          setStatusMap(map);
        } catch {
          setStatusMap({});
        } finally {
          setStatusLoading(false);
        }
      }, []);

      /**
       * 检查工程侧有没有新内容。
       *
       * 开销与绑定数成正比（每个绑定要算两份目录指纹），所以**没有绑定时要立刻返回**，
       * 没绑定过的用户不会为这个功能付任何代价。
       *
       * 宿主是旧进程时这些路由不存在（404）：静默把入口关掉，
       * 不要把一个"还没重启"变成页面上一条红色报错。
       */
      const refreshSources = useCallback(async () => {
        setSourceBusy(true);
        try {
          const data = await postJson(R.check, {});
          setSourceData(data);
          setSourceReady(true);
          return data;
        } catch (e) {
          if (/HTTP 40[34]/.test(String(e && e.message))) setSourceReady(false);
          return null;
        } finally {
          setSourceBusy(false);
        }
      }, []);

      const refresh = useCallback(async () => {
        const data = await run('refresh', async () => {
          const body = await api(R.list);
          setListData(body);
          // 服务端是布局的唯一真源：每次刷新都用它覆盖本地副本，
          // 避免"本地乐观更新 + 别处改动"两套状态长期分叉。
          if (body.layout) setLayout(body.layout);
          return body;
        });
        if (data) {
          refreshStatus();
          refreshSources();
        }
        setLoading(false);
        return data;
      }, [run, refreshStatus, refreshSources]);

      /**
       * 自动捕获：读摘要 / 改策略 / 立即跑一次。
       *
       * 不借用全局 busy：改的是后台策略，不该把整页的按钮都锁住。
       * 宿主还是旧进程时路由不存在（404），把入口收起来，而不是把"没重启"变成红字。
       */
      const loadAuto = useCallback(async () => {
        try {
          setAutoData(await api(R.autocapture));
          setAutoReady(true);
          return true;
        } catch (e) {
          if (/HTTP 40[34]/.test(String(e && e.message))) {
            setAutoReady(false);
            setAutoData(null);
          }
          return false;
        }
      }, []);

      const saveAuto = useCallback(async (patch) => {
        setAutoBusy(true);
        try {
          const next = await postJson(R.autocaptureSave, patch);
          setAutoData((prev) => ({ ...(prev || {}), ...next }));
          return next;
        } catch (e) {
          setNotice({ kind: 'err', text: `保存自动捕获设置失败：${e && e.message ? e.message : e}` });
          return null;
        } finally {
          setAutoBusy(false);
        }
      }, []);

      const runAuto = useCallback(async () => {
        setAutoBusy(true);
        try {
          const result = await postJson(R.autocaptureRun, { reason: 'manual' });
          const imported = (result && result.imported) || [];
          const failed = (result && result.failed) || [];
          if (imported.length) {
            setNotice({
              kind: 'ok',
              text: `自动捕获：已导入 ${imported.map((i) => i.name).join('、')}${failed.length ? `（另有 ${failed.length} 个失败）` : ''}`,
            });
          } else {
            setNotice({
              kind: failed.length ? 'err' : 'ok',
              text: failed.length ? `自动捕获：${failed.length} 个导入失败，明细在面板里` : '自动捕获：没有发现需要导入的新技能',
            });
          }
          await loadAuto();
          if (imported.length) await refresh();
          return result;
        } catch (e) {
          setNotice({ kind: 'err', text: `自动捕获失败：${e && e.message ? e.message : e}` });
          return null;
        } finally {
          setAutoBusy(false);
        }
      }, [loadAuto, refresh]);

      useEffect(() => {
        if (autoOpen) loadAuto();
      }, [autoOpen, loadAuto]);

      /** 用户点「重新扫描」：连被手动忽略的提示条一起恢复，并重探一次路由 */
      const manualRefresh = useCallback(() => {
        setBannerDismissed(false);
        setRouteWarningDismissed(false);
        setRefreshTick((n) => n + 1);
        return refresh();
      }, [refresh]);

      useEffect(() => {
        refresh();
      }, [refresh]);

      useEffect(() => {
        if (!notice) return undefined;
        const timer = setTimeout(() => setNotice(null), 6000);
        return () => clearTimeout(timer);
      }, [notice]);

      const skills = (listData && listData.skills) || [];
      const statusOf = useCallback((skill) => statusMap[rowKey(skill)] || null, [statusMap]);

      /* ---------------- 工程来源派生数据 ---------------- */
      const sourceItems = (sourceData && sourceData.items) || [];
      const sourceCounts = (sourceData && sourceData.counts) || null;
      const sourceAttention = sourceCounts ? Number(sourceCounts.attention || 0) : 0;
      // 绑定的 id 就是 `sourceKey::name`，与 rowKey 同构，因此可以直接按行取
      const sourceMap = useMemo(() => {
        const map = {};
        for (const item of sourceItems) map[item.id] = item;
        return map;
      }, [sourceItems]);
      const sourceOf = useCallback((skill) => sourceMap[rowKey(skill)] || null, [sourceMap]);

      const visible = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return skills.filter((skill) => {
          if (needle) {
            const haystack = `${skill.name} ${skill.description || ''} ${skill.sourceLabel || ''}`.toLowerCase();
            if (!haystack.includes(needle)) return false;
          }
          const status = statusMap[rowKey(skill)];
          switch (filter) {
            case 'disabled': return skill.policyId === 'disabled';
            case 'dirty': return Boolean(status && status.dirty);
            case 'missing': return skill.revisionCount === 0;
            case 'issue': return Boolean(skill.shadowed || (skill.diagnostics && skill.diagnostics.length) || (status && status.error));
            default: return true;
          }
        });
      }, [skills, query, filter, statusMap]);

      /* ---------------- 分组与排序 ---------------- */

      const allKeys = useMemo(() => skills.map(rowKey), [skills]);

      /** 未分组以外的可见技能按 layout.order 排好，供分组渲染。 */
      const orderedVisible = useMemo(
        () => sortKeysByOrder(visible.map(rowKey), layout.order).map((key) => visible.find((s) => rowKey(s) === key)),
        [visible, layout.order],
      );

      const orderedSkills = useMemo(
        () => sortKeysByOrder(allKeys, layout.order).map((key) => skills.find((s) => rowKey(s) === key)),
        [allKeys, skills, layout.order],
      );

      const groupOfKey = useCallback((key) => {
        const gid = layout.assignments && layout.assignments[key];
        if (!gid) return UNGROUPED;
        return (layout.groups || []).some((g) => g.id === gid) ? gid : UNGROUPED;
      }, [layout]);

      /**
       * 切分组视图。搜索/筛选在跑的时候不分组 —— 过滤结果落进空组会造成大段空白，
       * 这时用户真正想看的是"匹配到了什么"。
       *
       * **整理模式下仍然分组**：整理的一半工作就是"把技能拖进组"，不显示分组就没法做。
       */
      const grouped = useMemo(() => {
        const filtering = Boolean(query.trim()) || filter !== 'all';
        const hasGroups = (layout.groups || []).length > 0;
        const useGroups = !filtering && (hasGroups || organize);
        if (!useGroups) return null;
        const buckets = new Map();
        for (const group of layout.groups) buckets.set(group.id, []);
        buckets.set(UNGROUPED, []);
        for (const skill of orderedVisible) {
          if (!skill) continue;
          const gid = groupOfKey(rowKey(skill));
          if (!buckets.has(gid)) buckets.set(gid, []);
          buckets.get(gid).push(skill);
        }
        const out = layout.groups.map((group) => ({ id: group.id, name: group.name, skills: buckets.get(group.id) ?? [] }));
        const rest = buckets.get(UNGROUPED) ?? [];
        if (rest.length || organize) out.push({ id: UNGROUPED, name: '未分组', skills: rest });
        return out;
      }, [organize, query, filter, layout, orderedVisible, groupOfKey]);

      /**
       * 路由是否已经在本进程里注册。
       *
       * 宿主插件没有 HMR：升到 0.4 后如果没重启 DSH，`layout` 路由在旧进程里不存在，
       * 每次分组/排序都会失败。这里用一次探测把事实查清，再把"光秃的 HTTP 404"
       * 换成用户能照做的说明 —— 否则界面上只剩一个没法处理的报错。
       */
      const [routeReady, setRouteReady] = useState(null);
      useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const response = await fetch(R.layout, { method: 'GET', credentials: 'same-origin' });
            if (!alive) return;
            // 404 = 路由没注册（旧进程）；200 = 就绪；其它（403 等）视为就绪，
            // 让真正的错误在具体操作时暴露，而不是在这里误判成"需要重启"。
            const ready = response.status !== 404;
            setRouteReady(ready);
            if (ready) setRouteWarningDismissed(false);
          } catch {
            if (alive) setRouteReady(true);
          }
        })();
        return () => { alive = false; };
      }, [refreshTick]);

      /** 写布局：乐观更新 + 失败回滚。写盘是所有分组/排序操作的唯一出口。 */
      const saveLayout = useCallback(async (patch) => {
        const before = layout;
        setLayout((prev) => ({
          ...prev,
          ...(patch.groups !== undefined ? { groups: patch.groups } : {}),
          ...(patch.assignments !== undefined ? { assignments: patch.assignments } : {}),
          ...(patch.order !== undefined ? { order: patch.order } : {}),
        }));
        try {
          const body = await postJson(R.layout, patch);
          if (body && body.layout) setLayout(body.layout);
          setRouteReady(true);
          return body && body.layout;
        } catch (e) {
          setLayout(before);
          setError(explainLayoutError(e, patch));
          return null;
        }
      }, [layout]);

      /** 让「HTTP 404」变成一句能照做的话。 */
      const explainLayoutError = (error, patch) => {
        const message = error && error.message ? error.message : String(error);
        const action = patch && patch.order !== undefined && patch.groups === undefined && patch.assignments === undefined
          ? '调整排序'
          : '修改分组';
        if (/HTTP 404/.test(message)) {
          setRouteReady(false);
          return `无法${action}：宿主进程里还没有 /api/skill-manager.layout 路由。`
            + '这是插件刚升级、宿主仍是旧进程的典型表现——重启一次 DSH Desktop 后即可正常使用。';
        }
        return message;
      };

      const assignmentsOf = (source) => ({ ...(source.assignments || {}) });

      /** 由「分组顺序 + 组内顺序」重建一条全局 order。 */
      const rebuildOrder = (groups, assignments) => {
        const listing = [];
        const inGroup = new Set();
        for (const group of groups) {
          for (const skill of orderedSkills) {
            if (!skill) continue;
            const key = rowKey(skill);
            if (assignments[key] === group.id) {
              listing.push(key);
              inGroup.add(key);
            }
          }
        }
        for (const skill of orderedSkills) {
          if (!skill) continue;
          const key = rowKey(skill);
          if (!inGroup.has(key)) listing.push(key);
        }
        return listing;
      };

      const addGroup = (name) => saveLayout({
        groups: [...(layout.groups || []), { name }],
      });

      const renameGroup = (id, name) => saveLayout({
        groups: (layout.groups || []).map((g) => (g.id === id ? { ...g, name } : g)),
      });

      const removeGroup = (id) => {
        const assignments = { ...(layout.assignments || {}) };
        for (const [key, gid] of Object.entries(assignments)) if (gid === id) delete assignments[key];
        return saveLayout({
          groups: (layout.groups || []).filter((g) => g.id !== id),
          assignments,
        });
      };

      const moveGroup = (id, targetId, after) => {
        const ids = (layout.groups || []).map((g) => g.id);
        const nextIds = moveInList(ids, id, targetId, after);
        const byId = new Map((layout.groups || []).map((g) => [g.id, g]));
        const groups = nextIds.map((gid) => byId.get(gid)).filter(Boolean);
        // 一次性提交：组顺序 + 由新顺序重建的全局 order。
        // 分两次提交会在中间一刻留下"分组已重排、order 还是旧的"的不一致状态。
        return saveLayout({ groups, order: rebuildOrder(groups, assignmentsOf(layout)) });
      };

      /** 把技能放进分组（或移出到未分组），排在目标分组末尾。 */
      const assignToGroup = (keys, gid) => {
        const assignments = assignmentsOf(layout);
        for (const key of keys) {
          if (gid === UNGROUPED) delete assignments[key];
          else assignments[key] = gid;
        }
        const groups = layout.groups || [];
        return saveLayout({ assignments, order: rebuildOrder(groups, assignments) });
      };

      /** 分组 id → 名称（用于提示文案；找不到时给个中性说法而不是 undefined）。 */
      const groupName = (gid) => {
        if (gid === UNGROUPED) return '未分组';
        const found = (layout.groups || []).find((g) => g.id === gid);
        return found ? found.name : '未知分组';
      };

      /* ---------------- 拖拽 ---------------- */

      /**
       * 拖拽状态**同时**放在 ref 里。
       *
       * 只用 useState 会有一个真实缺陷：`dragstart` 里 setDrag 是异步的，紧接着的
       * 第一个 `dragover`/`drop` 读到的还是上一次渲染的闭包值（null），于是拖放静默失效。
       * 事件处理里一律读 ref（同步、立即生效），state 只用来驱动视觉高亮。
       */
      const dragKeyRef = useRef(null);
      const setDragBoth = (value) => {
        dragKeyRef.current = value;
        setDrag(value);
      };

      const onDragStart = (event, key) => {
        setDragBoth({ key, overKey: null, edge: 'after', overGroup: null });
        try {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', key);
        } catch {
          /* 某些浏览器/受保护模式不允许 setData，拖拽仍可工作 */
        }
      };

      const onDragOver = (event, key, groupId) => {
        const current = dragKeyRef.current;
        if (!current || !current.key) return;
        event.preventDefault();
        try {
          event.dataTransfer.dropEffect = 'move';
        } catch {
          /* 忽略 */
        }
        const edge = edgeAt(event.currentTarget, event.clientY);
        if (current.overKey !== key || current.edge !== edge || current.overGroup !== groupId) {
          const next = { ...current, overKey: key, edge: edge ?? current.edge ?? 'after', overGroup: groupId };
          // 同步写进 ref：drop 一定读到这次 dragover 判定出的边缘
          dragKeyRef.current = next;
          setDrag(next);
        }
      };

      const onDrop = async (event, targetKey, targetGroup) => {
        event.preventDefault();
        const current = dragKeyRef.current;
        setDragBoth(null);
        const source = current && current.key;
        if (!source || source === targetKey) return;

        // 投放边缘优先用 drop 事件自己的坐标（这一刻的事实），测量不可用时退回 dragover 的判定。
        const edge = edgeAt(event.currentTarget, event.clientY)
          ?? (current && current.edge)
          ?? 'after';

        const assignments = assignmentsOf(layout);
        const movingToOtherGroup = Boolean(targetGroup) && groupOfKey(source) !== targetGroup;
        if (movingToOtherGroup) {
          if (targetGroup === UNGROUPED) delete assignments[source];
          else assignments[source] = targetGroup;
        }
        // 1) 在当前 order 上把源技能移到目标位置 —— 这完全等价于用户看到的操作。
        const base = orderedSkills.filter(Boolean).map(rowKey);
        let nextOrder = moveInList(base, source, targetKey, edge === 'after');

        // 2) 只有跨组时才需要让 order 与新的分组归属对齐。
        //    重建会打散组内相对顺序，所以重建之后必须**再按屏幕上的目标位置插入一次**，
        //    否则技能会跑到该组末尾 —— 这就是"拖到上半区却排到最后"的根因。
        if (movingToOtherGroup) {
          const rebuilt = rebuildOrder(layout.groups || [], assignments);
          nextOrder = moveInList(rebuilt, source, targetKey, edge === 'after');
        }

        await saveLayout(movingToOtherGroup ? { assignments, order: nextOrder } : { order: nextOrder });
      };

      const onDragEnd = () => setDragBoth(null);

      /** 把「正在拖的技能」放进指定分组（拖到组标题上时触发） */
      const onGroupDropSkills = (gid) => {
        const current = dragKeyRef.current;
        setDragBoth(null);
        const key = current && current.key;
        if (!key) return;
        assignToGroup([key], gid);
      };

      /* 分组拖动（整理模式下调整组顺序）：同样用 ref 绕开异步 state */
      const groupDragRef = useRef(null);
      const setGroupDragBoth = (value) => {
        groupDragRef.current = value;
        setGroupDrag(value);
      };

      const onDragGroupStart = (event, id) => {
        setGroupDragBoth({ id, overId: null });
        try {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', id);
        } catch {
          /* 忽略 */
        }
      };
      const onDragGroupOver = (event, id) => {
        const current = groupDragRef.current;
        if (!current || current.id === id) return;
        event.preventDefault();
        try {
          event.dataTransfer.dropEffect = 'move';
        } catch {
          /* 忽略 */
        }
        if (current.overId !== id) setGroupDragBoth({ ...current, overId: id });
      };
      const onDropGroup = (event, id) => {
        event.preventDefault();
        const current = groupDragRef.current;
        setGroupDragBoth(null);
        const source = current && current.id;
        if (!source || source === id) return;
        moveGroup(source, id, false);
      };
      const onDragGroupEnd = () => setGroupDragBoth(null);

      /** 「加」按钮：把当前选中（或全部可见）技能放进该分组 */
      const addToGroupPrompt = (gid) => {
        const keys = selected.size ? [...selected] : visible.map(rowKey);
        if (!keys.length) {
          setError('没有可加入的技能：先勾选技能，或在整理模式里直接拖动。');
          return;
        }
        assignToGroup(keys, gid);
        setNotice({ kind: 'ok', text: `已把 ${keys.length} 个技能加入该分组` });
      };

      /** 把 order 恢复成"扫描顺序"（＝清掉自定义排序） */
      const resetOrder = () => saveLayout({ order: [] });

      const toggleGroupClosed = (id) => setClosedGroups((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });

      const currentSkill = useMemo(
        () => skills.find((skill) => rowKey(skill) === expandedKey) || null,
        [skills, expandedKey],
      );
      const drawerSkill = useMemo(
        () => skills.find((skill) => rowKey(skill) === drawerKey) || null,
        [skills, drawerKey],
      );

      const loadDetail = useCallback(async (skill, keepData) => {
        setDetailState((prev) => ({ data: keepData ? prev.data : null, loading: true, error: null }));
        try {
          const data = await api(`${R.detail}?sourceKey=${encodeURIComponent(skill.sourceKey)}&name=${encodeURIComponent(skill.name)}`);
          setDetailState({ data, loading: false, error: null });
          setSelectedRev((prev) => {
            const revisions = data.revisions || [];
            if (prev && revisions.some((rev) => rev.contentHash === prev)) return prev;
            return revisions[0] ? revisions[0].contentHash : null;
          });
        } catch (e) {
          setDetailState({ data: null, loading: false, error: e && e.message ? e.message : String(e) });
        }
      }, []);

      const openRow = (skill) => {
        const key = rowKey(skill);
        if (expandedKey === key) {
          setExpandedKey(null);
          setDetailState({ data: null, loading: false, error: null });
          setCmp(null);
          setDiff(null);
          setSelectedRev(null);
          setAnnoOpen(false);
          return;
        }
        setExpandedKey(key);
        setDetailState({ data: null, loading: true, error: null });
        setCmp(null);
        setDiff(null);
        setAnnoOpen(false);
        setNote('');
        setTag('');
        loadDetail(skill);
      };

      const closeDrawer = () => {
        setDrawerKey(null);
        setDetailState({ data: null, loading: false, error: null });
        setCmp(null);
        setDiff(null);
        setSelectedRev(null);
        setAnnoOpen(false);
      };

      const openDrawer = (skill) => {
        const key = rowKey(skill);
        if (drawerKey === key) { closeDrawer(); return; }
        setDrawerKey(key);
        setDetailState({ data: null, loading: true, error: null });
        setCmp(null);
        setDiff(null);
        setAnnoOpen(false);
        setNote('');
        setTag('');
        loadDetail(skill);
      };

      const toggle = (key) => {
        setSelected((prev) => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
      };

      const allVisibleSelected = visible.length > 0 && visible.every((skill) => selected.has(rowKey(skill)));
      const selectAll = () => {
        setSelected((prev) => {
          const next = new Set(prev);
          if (allVisibleSelected) visible.forEach((skill) => next.delete(rowKey(skill)));
          else visible.forEach((skill) => next.add(rowKey(skill)));
          return next;
        });
      };

      const changePolicy = (skill, policyId) => run(`policy:${rowKey(skill)}`, async () => {
        const result = await postJson(R.policy, {
          sourceKey: skill.sourceKey,
          name: skill.name,
          policy: policyId,
          meta: { path: skill.path, dir: skill.dir, officialRank: skill.rank },
        });
        setNotice({
          kind: 'ok',
          text: `${skill.name} → ${result.policyLabel}。策略在下一个模型步生效。`,
        });
        await refresh();
        if (rowKey(skill) === expandedKey) await loadDetail(skill, true);
      });

      const capture = () => run('capture', async () => {
        if (!currentSkill) return;
        const result = await postJson(R.capture, {
          sourceKey: currentSkill.sourceKey,
          name: currentSkill.name,
          note: note || null,
          tag: tag || null,
        });
        setNotice({ kind: 'ok', text: result.created ? '已创建新版本' : '内容与最新版本一致，未新建版本' });
        setNote('');
        setTag('');
        await loadDetail(currentSkill, true);
        await refresh();
      });

      const runBaseline = (mode) => run(`baseline:${mode}`, async () => {
        const result = await postJson(R.baseline, { mode });
        const failed = result.failed || [];
        setNotice({
          kind: failed.length ? 'err' : 'ok',
          text: mode === 'missing'
            ? `已为 ${result.created} 个技能建立基线${failed.length ? `，${failed.length} 个失败` : ''}`
            : `已捕获 ${result.created} 个技能的改动${result.unchanged ? `，${result.unchanged} 个内容未变` : ''}`,
        });
        await refresh();
      });

      const exportRows = (rows, filename) => run('export', async () => {
        if (!rows.length) return;
        await downloadZip(rows.map((skill) => ({ sourceKey: skill.sourceKey, name: skill.name })), filename);
        setNotice({ kind: 'ok', text: `已导出 ${rows.length} 个技能` });
      });

      const exportRevision = (rev) => run('export', async () => {
        if (!currentSkill) return;
        if (!rev) return exportAllForSkill();
        await downloadZip(
          [{ sourceKey: currentSkill.sourceKey, name: currentSkill.name, revisionId: rev.contentHash }],
          `${currentSkill.name}-${rev.contentHash.slice(0, 8)}.zip`,
        );
        setNotice({ kind: 'ok', text: `已导出 ${currentSkill.name} 的版本 ${rev.contentHash.slice(0, 10)}` });
      });

      const exportAllForSkill = () => run('export', async () => {
        if (!currentSkill) return;
        await downloadZip([{ sourceKey: currentSkill.sourceKey, name: currentSkill.name }], `${currentSkill.name}.zip`);
        setNotice({ kind: 'ok', text: `已导出 ${currentSkill.name}` });
      });

      const restore = (rev) => run('restore', async () => {
        if (!currentSkill) return;
        const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
          ? window.confirm(`回滚 ${currentSkill.name} 到 ${rev.contentHash.slice(0, 10)}？\n\n当前磁盘内容会先被备份为一个新版本，因此回滚本身可逆。`)
          : true;
        if (!confirmed) return;
        await postJson(R.restore, {
          sourceKey: currentSkill.sourceKey,
          name: currentSkill.name,
          revisionId: rev.contentHash,
        });
        setNotice({ kind: 'ok', text: `已回滚到 ${rev.contentHash.slice(0, 10)}（回滚前状态已备份）` });
        await loadDetail(currentSkill, true);
        await refresh();
      });

      const annotate = (rev) => run('annotate', async () => {
        if (!currentSkill) return;
        await postJson(R.annotate, {
          sourceKey: currentSkill.sourceKey,
          name: currentSkill.name,
          revisionId: rev.contentHash,
          note: note || null,
          tag: tag || null,
        });
        setNotice({ kind: 'ok', text: '备注已保存' });
        setAnnoOpen(false);
        await loadDetail(currentSkill, true);
      });

      /** 对比所选旧版本 → 最新版本（a=所选, b=最新），所以「新增」= 之后新增的文件 */
      const compare = (rev) => run('compare', async () => {
        if (!currentSkill) return;
        const latest = detailState.data && detailState.data.revisions && detailState.data.revisions[0];
        if (!latest) return;
        setDiff(null);
        const summary = await api(
          `${R.compare}?sourceKey=${encodeURIComponent(currentSkill.sourceKey)}&name=${encodeURIComponent(currentSkill.name)}&a=${rev.contentHash}&b=${latest.contentHash}`,
        );
        setCmp({ ...summary, a: rev.contentHash, b: latest.contentHash });
      });

      const openFile = (relPath) => run('diff', async () => {
        if (!currentSkill || !cmp) return;
        const body = await api(
          `${R.compare}?sourceKey=${encodeURIComponent(currentSkill.sourceKey)}&name=${encodeURIComponent(currentSkill.name)}&a=${cmp.a}&b=${cmp.b}&path=${encodeURIComponent(relPath)}`,
        );
        setDiff(body);
      });

      const pickImport = (file) => run('import-plan', async () => {
        const buffer = await file.arrayBuffer();
        setImportFile({ buffer, name: file.name });
        const response = await fetch(`${R.import}?strategy=${strategy}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/zip' },
          body: buffer,
        });
        const body = await response.json();
        if (!response.ok) throw new Error(body.message || `HTTP ${response.status}`);
        setImportPlan(body);
      });

      const applyImport = () => run('import-apply', async () => {
        if (!importFile) return;
        const response = await fetch(`${R.import}?apply=1&strategy=${strategy}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/zip' },
          body: importFile.buffer,
        });
        const body = await response.json();
        if (!response.ok) throw new Error(body.message || `HTTP ${response.status}`);
        setNotice({ kind: 'ok', text: `已导入 ${body.written.length} 个技能` });
        setImportOpen(false);
        setImportPlan(null);
        setImportFile(null);
        await refresh();
      });

      /* ---------------- 工程来源操作 ---------------- */

      /** 扫描工程根目录，找出里面的技能包（只读，不改任何东西） */
      const runDiscover = useCallback(async () => {
        const root = String(discoverState.projectRoot || '').trim();
        if (!root) {
          setDiscoverState((prev) => ({ ...prev, open: true, error: '先填工程根目录' }));
          return null;
        }
        setDiscoverState((prev) => ({ ...prev, open: true, loading: true, error: null }));
        try {
          const result = await postJson(R.discover, { projectRoot: root });
          setDiscoverState((prev) => ({ ...prev, loading: false, result }));
          return result;
        } catch (e) {
          setDiscoverState((prev) => ({ ...prev, loading: false, error: e && e.message ? e.message : String(e) }));
          return null;
        }
      }, [discoverState.projectRoot]);

      /** 绑定：只记关系，不动文件；完成后把两侧数据都刷新一遍 */
      const bindCandidate = useCallback(async (candidate, install, result) => {
        const label = String(result.projectRoot || '').split(/[\\/]/).filter(Boolean).pop() || '工程';
        const body = await run('bind', async () => postJson(R.bind, {
          sourceKey: install.sourceKey,
          name: install.name,
          projectRoot: result.projectRoot,
          relPath: candidate.relPath,
          mode: discoverState.mode || 'auto',
          label,
        }));
        if (!body) return;
        setNotice({
          kind: 'ok',
          text: body.binding && body.binding.status === 'upstream-changed'
            ? `已绑定「${install.name}」：工程侧已经比本地新${body.binding.upstream && body.binding.upstream.mode === 'auto' ? '，会自动拉平' : '，点「同步」即可更新'}。`
            : `已绑定「${install.name}」到 ${label} · ${candidate.relPath}`,
        });
        await refreshSources();
        await runDiscover();
      }, [run, refreshSources, runDiscover, discoverState.mode]);

      /**
       * 从工程直接导入：把工程里这个技能复制进本机技能库，成功后立刻绑定。
       * 为什么要一步做完——工程里的技能本来就是要跟着工程走的，导入和绑定分开
       * 只会逼用户先点导入、再回来找一遍它，多两次点击。
       */
      const installCandidate = useCallback(async (candidate, result) => {
        const body = await run('install', async () => postJson(R.install, {
          projectRoot: result.projectRoot,
          relPath: candidate.relPath,
        }));
        if (!body) return;
        const installed = body.installed || {};
        setNotice({ kind: 'ok', text: `已把「${candidate.name}」导入本机技能库（${installed.fileCount || '?'} 个文件），正在绑定…` });
        await bindCandidate({ relPath: candidate.relPath }, { sourceKey: installed.sourceKey, name: installed.name }, result);
        await refresh();
      }, [run, bindCandidate, refresh]);

      /** 批量导入本机没有的技能：逐个复制并绑定，结束时统一刷新列表 */
      const installAll = useCallback(async (candidates, result) => {
        const label = String(result.projectRoot || '').split(/[\\/]/).filter(Boolean).pop() || '工程';
        setDiscoverState((prev) => ({ ...prev, importing: true }));
        let done = 0;
        let failed = 0;
        try {
          for (const candidate of candidates) {
            const body = await run(`install:${candidate.name}`, async () => postJson(R.install, {
              projectRoot: result.projectRoot,
              relPath: candidate.relPath,
            }));
            if (!body) {
              failed += 1;
              break;
            }
            const installed = body.installed || {};
            const bound = await run(`bind:${candidate.name}`, async () => postJson(R.bind, {
              sourceKey: installed.sourceKey,
              name: installed.name,
              projectRoot: result.projectRoot,
              relPath: candidate.relPath,
              mode: discoverState.mode || 'auto',
              label,
            }));
            if (bound) done += 1;
          }
        } finally {
          setDiscoverState((prev) => ({ ...prev, importing: false }));
        }
        if (done > 0) {
          setNotice({ kind: 'ok', text: `已导入并绑定 ${done} 个技能${failed > 0 ? '（中途有一个失败，已停下）' : ''}` });
        }
        await refresh();
      }, [run, refresh, discoverState.mode]);

      /** 差异预览：再点一次同一行就收起（省一个"关闭"按钮） */
      const planSource = useCallback(async (item) => {
        if (planState && planState.id === item.id) {
          setPlanState(null);
          return;
        }
        setPlanBusy(true);
        setPlanState({ id: item.id, data: null });
        try {
          const data = await postJson(R.planUpdate, { id: item.id });
          setPlanState({ id: item.id, data });
        } catch (e) {
          setError(e && e.message ? e.message : String(e));
          setPlanState(null);
        } finally {
          setPlanBusy(false);
        }
      }, [planState]);

      const syncSource = useCallback(async (item) => {
        const body = await run('sync', async () => postJson(R.update, { id: item.id }));
        if (!body) return;
        setPlanState(null);
        setNotice({
          kind: 'ok',
          text: body.written
            ? `已把「${item.name}」同步到工程侧的最新内容；同步前的本地版本已存进版本历史，可回滚。`
            : `「${item.name}」两侧内容本来就一致，只更新了同步基线。`,
        });
        await refresh();
      }, [run, refresh]);

      const unbindSource = useCallback(async (item) => {
        const body = await run('unbind', async () => postJson(R.unbind, { id: item.id }));
        if (!body) return;
        setNotice({ kind: 'ok', text: `已解除「${item.name}」的工程绑定；本地技能和版本历史都还在。` });
        await refreshSources();
      }, [run, refreshSources]);

      /** 实时跟随：本地目录换成指向工程的链接，之后工程一改本地就是新的 */
      const followSource = useCallback(async (item) => {
        const body = await run('follow', async () => postJson(R.follow, { id: item.id }));
        if (!body) return;
        setPlanState(null);
        setNotice({
          kind: 'ok',
          text: body.binding && body.binding.link && body.binding.link.isLink
            ? `「${item.name}」现在实时跟随工程：工程改了它就知道。切换前的本地版本已存进版本历史。`
            : `「${item.name}」已切换为实时跟随。`,
        });
        await refresh();
      }, [run, refresh]);

      /** 取消跟随：把工程当前内容复制成本地副本，之后不再自动跟随 */
      const unfollowSource = useCallback(async (item) => {
        const body = await run('unfollow', async () => postJson(R.unfollow, { id: item.id }));
        if (!body) return;
        setNotice({
          kind: 'ok',
          text: `「${item.name}」已退出实时跟随，本地现在是工程当前内容的副本；之后不再自动跟随。`,
        });
        await refresh();
      }, [run, refresh]);

      const missingBaseline = skills.filter((skill) => skill.revisionCount === 0).length;
      const dirtyCount = skills.filter((skill) => {
        const status = statusOf(skill);
        return Boolean(status && status.dirty);
      }).length;
      const selectedSkills = skills.filter((skill) => selected.has(rowKey(skill)));
      const showBanner = !bannerDismissed && (missingBaseline > 0 || dirtyCount > 0);

      /**
       * 一行技能。分组视图和扁平视图共用同一份，避免两处 props 漂移 ——
       * 之前扁平/分组各写一遍时，加一个字段就得改两处，漏掉就会出现"展开详情少一半数据"。
       */
      const groupOfSkill = useCallback((skill) => groupOfKey(rowKey(skill)), [groupOfKey]);
      const groupLabel = useMemo(() => {
        const names = new Map((layout.groups || []).map((g) => [g.id, g.name]));
        return (gid) => names.get(gid) || gid;
      }, [layout.groups]);

      const renderRow = (skill, groupId) => {
        const key = rowKey(skill);
        const isOpen = expandedKey === key;
        return h(SkillRow, {
          key,
          skill,
          groupId,
          open: isOpen,
          status: statusOf(skill),
          // 工程来源：只对已绑定到工程的技能有值；未绑定是 null，界面保持原样
          source: sourceOf(skill),
          onSourcePlan: () => planSource(sourceOf(skill)),
          onSourceSync: () => syncSource(sourceOf(skill)),
          onSourceFollow: () => followSource(sourceOf(skill)),
          onSourceUnfollow: () => unfollowSource(sourceOf(skill)),
          onSourceUnbind: () => unbindSource(sourceOf(skill)),
          onSourceBind: () => setSourceOpen(true),
          busy,
          checked: selected.has(key),
          onToggle: toggle,
          onOpen: openRow,
          onChangePolicy: changePolicy,
          detailState: isOpen ? detailState : null,
          revisionsFromDetail: detailState.data && detailState.data.revisions,
          current: detailState.data && detailState.data.current,
          selectedRev: isOpen ? selectedRev : null,
          onSelectRev: (id) => { setSelectedRev(id); setCmp(null); setDiff(null); },
          onExportRev: exportRevision,
          onRestore: restore,
          onCompare: compare,
          onFile: openFile,
          diff: isOpen ? diff : null,
          cmp: isOpen ? cmp : null,
          annoOpen,
          onAnnoToggle: () => setAnnoOpen((v) => !v),
          onAnnotate: annotate,
          onCapture: capture,
          note,
          tag,
          onNote: setNote,
          onTag: setTag,
          onRefreshDetail: () => currentSkill && loadDetail(currentSkill),
          organize,
          drag,
          onDragStart,
          onDragOver,
          onDragEnd,
          onDrop,
          groups: layout.groups || [],
          groupOf: (s) => groupOfKey(rowKey(s)),
          onAssignGroup: (s, gid) => assignToGroup([rowKey(s)], gid),
        });
      };

      return h('div', { className: 'skm-root' },
        h('div', { className: 'skm-page' },
        /* 页头 */
        h('header', { className: 'skm-head' },
          h('div', null,
            h('h2', null, '技能管理'),
            h('p', { className: 'skm-meta' },
              listData
                ? `${skills.length} 个技能${dirtyCount ? ` · ${dirtyCount} 个有未捕获改动` : ''}${statusLoading ? ' · 巡检中…' : ''} · 扫描于 ${fmtTime(listData.scannedAt)}`
                : loading ? '加载中…' : '扫描失败，点右侧按钮重试')),
          h('div', { className: 'skm-head-actions' },
            // 旧宿主进程里没有这批路由（sourceReady === false）就不显示入口，
            // 而不是让用户点开一个必然 404 的面板。
            sourceReady === false
              ? null
              : h(Btn, {
                  variant: 'outline',
                  onClick: () => setSourceOpen(true),
                  disabled: !!busy,
                  title: '技能与工程目录的绑定；工程更新后在这里同步',
                }, h(IconLink, { size: 13 }), '工程来源',
                sourceAttention
                  ? h('span', { className: 'skm-badge warn', style: { marginLeft: 2 } }, sourceAttention)
                  : null),
            autoReady === false
              ? null
              : h(Btn, {
                  variant: 'outline',
                  onClick: () => setAutoOpen(true),
                  disabled: !!busy,
                  title: '有过工程来源的技能会被自动发现并导入 ~/.dsh/skills',
                }, '自动捕获',
                autoData && autoData.enabled === false
                  ? h('span', { className: 'skm-badge muted', style: { marginLeft: 2 } }, '关')
                  : null,
                autoData && Array.isArray(autoData.pending) && autoData.pending.length
                  ? h('span', { className: 'skm-badge warn', style: { marginLeft: 2 } }, autoData.pending.length)
                  : null),
            h(Btn, { variant: 'outline', onClick: () => setImportOpen(true), disabled: !!busy },
              h(IconImport, { size: 13 }), '导入'),
            h(Btn, {
              variant: 'outline',
              onClick: () => exportRows(skills, 'all-skills.zip'),
              disabled: !!busy || !skills.length,
            }, h(IconExport, { size: 13 }), '导出全部'),
            h(Btn, {
              className: 'icon-only',
              onClick: manualRefresh,
              disabled: !!busy,
              title: '重新扫描',
              'aria-label': '重新扫描技能目录',
            }, h(IconRefresh, { size: 13 })))),

        /* 工具条 */
        h('div', { className: 'skm-toolbar' },
          h('label', { className: 'skm-search' },
            h(IconSearch, { size: 13 }),
            h('input', {
              placeholder: '搜索技能名或描述',
              value: query,
              onChange: (e) => setQuery(e.target.value),
              'aria-label': '搜索技能',
            })),
          h('select', {
            className: 'skm-select',
            value: filter,
            onChange: (e) => setFilter(e.target.value),
            'aria-label': '筛选',
          }, FILTERS.map((item) => h('option', { key: item.id, value: item.id }, item.label))),
          h('div', { className: 'skm-viewswitch', role: 'group', 'aria-label': '切换视图' },
            h(Btn, {
              size: 'sm',
              variant: view === 'map' ? 'primary' : 'quiet',
              onClick: () => setView('map'),
              'aria-pressed': view === 'map',
              title: '协作星图：按分组、命名族与互相引用自动成簇',
            }, '星图'),
            h(Btn, {
              size: 'sm',
              variant: view === 'cards' ? 'primary' : 'quiet',
              onClick: () => setView('cards'),
              'aria-pressed': view === 'cards',
              title: '卡片流：逐个技能查看',
            }, '卡片')),
          h('span', { className: 'skm-spacer' }),
          h('div', { className: 'skm-selbar' },
            selected.size
              ? [
                  h('span', { key: 'n' }, `已选 ${selected.size}`),
                  h(Btn, { key: 'all', size: 'sm', onClick: selectAll }, allVisibleSelected ? '取消全选' : '全选'),
                  h(Btn, { key: 'clear', size: 'sm', onClick: () => setSelected(new Set()) }, '清除'),
                  // 批量移组：不用拖动，也不受"目标在视口外"影响。
                  // 技能很多时这条路径比拖拽可靠得多。
                  h('select', {
                    key: 'moveto',
                    className: 'skm-select skm-moveto',
                    value: '',
                    disabled: !!busy || (layout.groups || []).length === 0,
                    title: (layout.groups || []).length === 0 ? '先新建一个分组' : '把选中的技能移到分组',
                    'aria-label': '把选中的技能移到分组',
                    onChange: (e) => {
                      const gid = e.target.value;
                      e.target.value = '';
                      if (!gid) return;
                      const keys = [...selected];
                      assignToGroup(keys, gid).then((next) => {
                        if (next) {
                          setNotice({
                            kind: 'ok',
                            text: `已把 ${keys.length} 个技能移到「${gid === UNGROUPED ? '未分组' : groupName(gid)}」`,
                          });
                          setSelected(new Set());
                        }
                      });
                    },
                  },
                    h('option', { value: '' }, '移到分组…'),
                    (layout.groups || []).map((g) => h('option', { key: g.id, value: g.id }, g.name)),
                    h('option', { value: UNGROUPED }, '未分组')),
                  h(Btn, {
                    key: 'exp',
                    size: 'sm',
                    variant: 'outline',
                    onClick: () => exportRows(selectedSkills, 'selected-skills.zip'),
                    disabled: !!busy,
                  }, '导出选中'),
                ]
              : [h(Btn, { key: 'all-only', size: 'sm', onClick: selectAll, disabled: !visible.length }, '全选')],
            h(Btn, {
              size: 'sm',
              variant: organize ? 'primary' : 'outline',
              onClick: () => {
                setOrganize((v) => !v);
                setExpandedKey(null);
              },
              'aria-pressed': organize,
              title: organize ? '退出整理模式' : '进入整理模式：拖动排序、拖动分组',
            }, organize ? '完成整理' : '整理'))),

        /* 整理模式提示条 */
        organize
          ? h('div', { className: 'skm-organize' },
              h('div', { className: 'skm-organize-head' },
                h(IconGrip, { size: 12 }),
                h('span', null, '拖动技能行排序；拖到别的分组标题下即归入该组。'),
                h('span', { className: 'skm-spacer' }),
                newGroupOpen
                  ? null
                  : h(Btn, {
                    size: 'sm',
                    onClick: () => { setNewGroupName(''); setNewGroupOpen(true); },
                  }, h(IconPlus, { size: 12 }), '新建分组'),
                h(Btn, {
                  size: 'sm',
                  disabled: !(layout.order || []).length,
                  onClick: () => resetOrder().then((next) => {
                    if (next) setNotice({ kind: 'ok', text: '已恢复为扫描顺序' });
                  }),
                }, '恢复默认顺序')),
              // 内联输入，避免依赖 window.prompt（Electron 里常被禁用，点了毫无反应）
              newGroupOpen
                ? h('div', { className: 'skm-organize-new' },
                    h('input', {
                      className: 'skm-gname-input',
                      value: newGroupName,
                      autoFocus: true,
                      placeholder: '新分组名称，回车创建',
                      'aria-label': '新分组名称',
                      onChange: (e) => setNewGroupName(e.target.value),
                      onKeyDown: (e) => {
                        if (e.key === 'Enter') {
                          const cleaned = newGroupName.trim();
                          if (!cleaned) return;
                          setNewGroupOpen(false);
                          setNewGroupName('');
                          addGroup(cleaned).then((next) => {
                            if (next) setNotice({ kind: 'ok', text: `已新建分组「${cleaned}」` });
                          });
                        } else if (e.key === 'Escape') {
                          setNewGroupOpen(false);
                          setNewGroupName('');
                        }
                      },
                    }),
                    h(Btn, {
                      size: 'sm',
                      disabled: !newGroupName.trim(),
                      onClick: () => {
                        const cleaned = newGroupName.trim();
                        if (!cleaned) return;
                        setNewGroupOpen(false);
                        setNewGroupName('');
                        addGroup(cleaned).then((next) => {
                          if (next) setNotice({ kind: 'ok', text: `已新建分组「${cleaned}」` });
                        });
                      },
                    }, '创建'),
                    h(Btn, {
                      size: 'sm',
                      onClick: () => { setNewGroupOpen(false); setNewGroupName(''); },
                    }, '取消'))
                : null)
          : null,

        /*
         * 拖拽中的分组投放栏。
         *
         * 技能一多，目标分组标题往往在视口外，"边拖边滚"极难操作，而且滚动过程
         * 本身会触发 dragover 抖动。这里在所有分组都可见的位置（顶部常驻条）
         * 提供全部投放目标，把"拖到远处的组"变成"拖到眼前的一条"。
         */
        drag && drag.key && organize
          ? h('div', { className: 'skm-dropbar', role: 'region', 'aria-label': '分组投放区' },
              h('span', { className: 'skm-dropbar-label' }, `把「${skillNameFromKey(drag.key)}」放到：`),
              h('div', { className: 'skm-dropbar-chips' },
                (layout.groups || []).map((group) => h('button', {
                  key: group.id,
                  type: 'button',
                  className: `skm-dropchip${dropTargetId === group.id ? ' active' : ''}`,
                  onDragOver: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    try { event.dataTransfer.dropEffect = 'move'; } catch { /* 忽略 */ }
                    if (dropTargetId !== group.id) setDropTargetId(group.id);
                  },
                  onDragEnter: () => setDropTargetId(group.id),
                  onDragLeave: () => setDropTargetId((prev) => (prev === group.id ? null : prev)),
                  onDrop: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setDropTargetId(null);
                    onGroupDropSkills(group.id);
                  },
                }, h(IconFolder, { size: 11 }), group.name)),
                h('button', {
                  key: UNGROUPED,
                  type: 'button',
                  className: `skm-dropchip${dropTargetId === UNGROUPED ? ' active' : ''}`,
                  onDragOver: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    try { event.dataTransfer.dropEffect = 'move'; } catch { /* 忽略 */ }
                    if (dropTargetId !== UNGROUPED) setDropTargetId(UNGROUPED);
                  },
                  onDragEnter: () => setDropTargetId(UNGROUPED),
                  onDragLeave: () => setDropTargetId((prev) => (prev === UNGROUPED ? null : prev)),
                  onDrop: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setDropTargetId(null);
                    onGroupDropSkills(UNGROUPED);
                  },
                }, '未分组')),
              h(Btn, {
                size: 'sm',
                onClick: () => setDragBoth(null),
                title: '取消拖动',
              }, '取消'))
          : null,

        /* 路由未就绪：把"点了没反应"变成一句能照做的说明 */
        routeReady === false && !routeWarningDismissed
          ? h('div', { className: 'skm-alert err' },
              h('span', { className: 'skm-alert-text' },
                '分组与排序暂时不可用：宿主进程里还没有 /api/skill-manager.layout 路由。'
                + '插件刚升级、宿主仍是旧进程时会出现——重启一次 DSH Desktop 即可恢复。'),
              h(Btn, {
                className: 'icon-only',
                onClick: () => setRouteWarningDismissed(true),
                'aria-label': '关闭',
              }, h(IconClose, { size: 11 })))
          : null,

        /* 提示条 */
        error
          ? h('div', { className: 'skm-alert err' },
              h('span', { className: 'skm-alert-text' }, error),
              h(Btn, { className: 'icon-only', onClick: () => setError(null), 'aria-label': '关闭错误提示' }, h(IconClose, { size: 11 })))
          : null,
        notice
          ? h('div', { className: 'skm-alert ok' },
              h('span', { className: 'skm-alert-text' }, notice.text),
              h(Btn, { className: 'icon-only', onClick: () => setNotice(null), 'aria-label': '关闭提示' }, h(IconClose, { size: 11 })))
          : null,

        showBanner
          ? h('div', { className: 'skm-banner' },
              h(IconWarning, { size: 14 }),
              h('span', { className: 'skm-banner-text' },
                missingBaseline
                  ? h('span', null, h('strong', null, `${missingBaseline} 个技能还没有版本基线`), '，建立后任何一次改坏都能一键回滚。')
                  : null,
                missingBaseline && dirtyCount ? ' ' : null,
                dirtyCount
                  ? h('span', null, h('strong', null, `${dirtyCount} 个技能有未捕获的改动`), '，改动不会自动记录。')
                  : null),
              h(Btn, {
                variant: 'outline',
                disabled: !!busy,
                onClick: () => runBaseline(missingBaseline ? 'missing' : 'dirty'),
              }, busy && String(busy).startsWith('baseline') ? '处理中…' : (missingBaseline ? '建立基线' : '捕获改动')),
              h(Btn, { className: 'icon-only', onClick: () => setBannerDismissed(true), 'aria-label': '忽略' }, h(IconClose, { size: 11 })))
          : null,

        /* 工程侧有更新：就地提示 + 直达面板。这是这个功能存在的理由，必须显眼 */
        sourceAttention > 0 && !sourceBannerDismissed && sourceReady !== false
          ? h('div', { className: 'skm-banner' },
              h(IconLink, { size: 14 }),
              h('span', { className: 'skm-banner-text' },
                h('strong', null, `${sourceAttention} 个技能可以从工程同步新版本`),
                ' 技能复制进 ~/.dsh/skills 后不会自己跟着工程更新。'),
              h(Btn, { variant: 'outline', disabled: !!busy, onClick: () => setSourceOpen(true) }, '查看'),
              h(Btn, { className: 'icon-only', onClick: () => setSourceBannerDismissed(true), 'aria-label': '忽略' }, h(IconClose, { size: 11 })))
          : null,

        /* 列表 */
        loading
          ? h('div', { style: { marginTop: 14 } }, h(DemoSkeleton))
          : visible.length === 0
            ? h('div', { className: 'skm-empty' },
                h('p', null, skills.length === 0 ? '还没有可管理的技能。' : '没有匹配的技能。'),
                h('p', null, skills.length === 0
                  ? '技能放在 ~/.dsh/skills、profile 的 skills 目录或工作区的 .dsh/skills 下（每个技能是一个含 SKILL.md 的目录，或单个 .md）。'
                  : '换个关键词，或把筛选切回「全部」。'))
            : organize && grouped
              ? h('div', { className: 'skm-groups' },
                  grouped.map((group) => h(GroupSection, {
                    key: group.id,
                    group,
                    open: !closedGroups.has(group.id),
                    onToggleOpen: toggleGroupClosed,
                    organize,
                    drag,
                    onRename: renameGroup,
                    onRemove: removeGroup,
                    onAddHere: addToGroupPrompt,
                    onDragGroupStart,
                    onDragGroupOver,
                    onDropGroup,
                    onDragGroupEnd,
                    onGroupDropSkills,
                    dragKeyRef,
                  },
                    h('ul', { className: 'skm-list' },
                      group.skills.map((skill) => renderRow(skill, group.id))))))
              : view === 'cards'
                ? h(CardGrid, {
                    skills: orderedVisible.filter(Boolean),
                    groupOf: groupOfSkill,
                    groupName: groupLabel,
                    statusOf,
                    sourceOf,
                    onOpen: openDrawer,
                  })
                : h(StarMap, {
                    skills: orderedVisible.filter(Boolean),
                    groupOf: groupOfSkill,
                    groupName: groupLabel,
                    statusOf,
                    sourceOf,
                    onOpen: openDrawer,
                    query,
                  }),

        h(Diagnostics, { listData }),

        drawerSkill
          ? h(DetailDrawer, {
              skill: drawerSkill,
              onClose: closeDrawer,
              statusOf,
              sourceOf,
              busy,
              onChangePolicy: (next) => changePolicy(drawerSkill, next),
              detailState,
              revisionsFromDetail: detailState.data && detailState.data.revisions,
              current: detailState.data && detailState.data.current,
              selectedRev,
              onSelectRev: (id) => { setSelectedRev(id); setCmp(null); setDiff(null); },
              onExportRev: exportRevision,
              onRestore: restore,
              onCompare: compare,
              onFile: openFile,
              diff,
              cmp,
              annoOpen,
              onAnnoToggle: () => setAnnoOpen((v) => !v),
              onAnnotate: annotate,
              onCapture: capture,
              note,
              tag,
              onNote: setNote,
              onTag: setTag,
              onRefreshDetail: () => loadDetail(drawerSkill, true),
              groups: layout.groups || [],
              groupOf: (s) => groupOfKey(rowKey(s)),
              onAssignGroup: (s, gid) => assignToGroup([rowKey(s)], gid),
              source: sourceOf(drawerSkill),
              onSourcePlan: () => planSource(sourceOf(drawerSkill)),
              onSourceSync: () => syncSource(sourceOf(drawerSkill)),
              onSourceFollow: () => followSource(sourceOf(drawerSkill)),
              onSourceUnfollow: () => unfollowSource(sourceOf(drawerSkill)),
              onSourceUnbind: () => unbindSource(sourceOf(drawerSkill)),
              onSourceBind: () => setSourceOpen(true),
            })
          : null,

        h(SourcePanel, {
          open: sourceOpen,
          onClose: () => setSourceOpen(false),
          items: sourceItems,
          counts: sourceCounts,
          sourceBusy,
          onCheck: () => refreshSources(),
          onPlan: planSource,
          onUpdate: syncSource,
          onUnbind: unbindSource,
          onBind: bindCandidate,
          onFollow: followSource,
          onUnfollow: unfollowSource,
          discoverLoading: discoverState.loading,
          projectRoot: discoverState.projectRoot,
          discoverMode: discoverState.mode,
          onDiscoverMode: (mode) => setDiscoverState((prev) => ({ ...prev, mode: mode === 'sync' || mode === 'watch' ? mode : 'auto' })),
          discoverResult: discoverState.result,
          discoverError: discoverState.error,
          discoverOpen: discoverState.open,
          onToggleDiscover: () => setDiscoverState((prev) => ({ ...prev, open: !prev.open })),
          onProjectRoot: (value) => setDiscoverState((prev) => ({ ...prev, projectRoot: value })),
          onDiscover: runDiscover,
          onInstall: installCandidate,
          onInstallAll: installAll,
          discoverImporting: discoverState.importing,
          plan: planState,
          planBusy,
        }),

        h(AutoCapturePanel, {
          open: autoOpen,
          onClose: () => setAutoOpen(false),
          data: autoData,
          ready: autoReady,
          busy: autoBusy,
          onRefresh: loadAuto,
          onToggle: (enabled) => saveAuto({ enabled }),
          onInterval: (intervalMs) => saveAuto({ intervalMs }),
          onRun: runAuto,
        }),

        h(ImportDialog, {
          open: importOpen,
          onClose: () => setImportOpen(false),
          strategy,
          onStrategy: setStrategy,
          onPick: pickImport,
          plan: importPlan,
          onApply: applyImport,
          onCancelPlan: () => { setImportPlan(null); setImportFile(null); },
          busy,
          fileName: importFile && importFile.name,
        })));
    }

    /* ---------------- 装配 ---------------- */

    /*
     * 入口挂在左侧栏主导航：sidebar.panellist 一行（图标 + 名字），
     * main keyed 面板按同一 id 显示整页。和「歸藏设计」等插件的做法一致，
     * 不再占用设置页或插件管理页的页签。
     */
    const PANEL_ID = 'skill-manager';
    // 测试钩子：Node 测试用伪造的 __ModuleLoader__ 加载本文件，再从这里取纯函数。
    // 只有显式放了钩子的环境才会挂上；浏览器里不产生任何全局变量。
    if (typeof window !== 'undefined' && window.__SKM_TEST_HOOK__) {
      Object.assign(window.__SKM_TEST_HOOK__, {
        deriveConstellations, layoutNebula, projectPoint, placeOverviewLabels, skillFamilyOf, textWidth,
      });
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        const disposeStyle = installStyle();
        const disposeRow = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 7,
          label: () => '技能管理',
        }, SkillIcon));
        const disposePage = ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, SkillManagerPage));
        return () => {
          try { disposeRow(); } catch { /* 忽略 */ }
          try { disposePage(); } catch { /* 忽略 */ }
          try { disposeStyle(); } catch { /* 忽略 */ }
        };
      },
    };
  },
});
