/**
 * client-starmap.test.js —— 星图的纯逻辑（分簇 / 布局 / 标签排位）
 *
 * client.js 是给宿主加载的单文件浏览器脚本，没有导出。这里伪造一个最小的
 * window.__ModuleLoader__ 和 react，把它的工厂跑一遍，再从工厂里的测试钩子
 * （window.__SKM_TEST_HOOK__）取出纯函数来测。不依赖浏览器，也不渲染 DOM。
 */

import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const hook = {};
const noop = () => null;
const fakeReact = new Proxy({}, { get: () => noop });

globalThis.window = {
  __SKM_TEST_HOOK__: hook,
  __ModuleLoader__: { load: (definition) => definition.factory(() => fakeReact) },
};
await import(pathToFileURL(path.join(here, '..', 'client.js')).href);
const { deriveConstellations, layoutNebula, projectPoint, placeOverviewLabels, textWidth } = hook;

const skill = (name, extra = {}) => ({
  name,
  description: `${name} 的描述`,
  refs: [],
  ...extra,
});

/** 造一批技能：若干命名族 + 一些互相点名的。 */
function makeSkills({ families = 6, perFamily = 5, solo = 8 } = {}) {
  const out = [];
  for (let f = 0; f < families; f += 1) {
    for (let k = 0; k < perFamily; k += 1) out.push(skill(`fam${f}-tool-${k}`));
  }
  for (let k = 0; k < solo; k += 1) out.push(skill(`solo-skill-${k}`));
  return out;
}

/** 用真实的星云布局算出某一角度下的屏幕坐标。 */
function screenAt(layout, rotY, rotX = 0) {
  return layout.points.map((p) => (p ? projectPoint(p, rotY, rotX) : null));
}

const nearOfOn = (screen) => (i) => Math.max(0.12, Math.min(1, (screen[i].k - 0.72) / 0.56));

function boxesOverlap(a, b) {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
}

/** 取某一角度下的全部标签与簇名位置。 */
function labelsAt(layout, rotY, extra = {}) {
  const screen = screenAt(layout, rotY);
  const clusterOfNode = new Map();
  layout.clusters.forEach((c, ci) => c.members.forEach((idx) => clusterOfNode.set(idx, ci)));
  const order = layout.clusters.flatMap((c) => c.members).filter((i) => screen[i]);
  const placed = placeOverviewLabels({
    screen,
    order,
    clusters: layout.clusters,
    centers: layout.centers.map((c, ci) => ({ ci, s: projectPoint(c, rotY, 0) })),
    clusterOfNode,
    W: layout.W,
    H: layout.H,
    nearOf: nearOfOn(screen),
    widthOf: (i) => textWidth(layout.nodes ? layout.nodes[i].name : `skill-${i}`, 12.5),
    ...extra,
  });
  return { ...placed, screen, clusterOfNode };
}

export default function register(t) {
  t('正文里的 $引用 会把两个技能连进同一簇', () => {
    const skills = [
      skill('alpha-tool', { description: '处理甲方资料', refs: ['beta-helper'] }),
      skill('beta-helper', { description: '做自己的事' }),
      skill('gamma-solo'),
    ];
    const derived = deriveConstellations(skills, null, null, null);
    const refEdges = derived.edges.filter((e) => e.kind === 'ref');
    assert.equal(refEdges.length, 1, '只有 alpha → beta 这一条引用边');
    const clusterOf = new Map();
    derived.clusters.forEach((c, ci) => c.members.forEach((i) => clusterOf.set(i, ci)));
    assert.equal(clusterOf.get(0), clusterOf.get(1), '正文点名也算协作，应归入同一簇');
    // 短名字也能被 $ 引用（以前不到 4 个字符的名字直接被跳过）
    const short = deriveConstellations([skill('aa', { refs: ['bbbb'] }), skill('bbbb')], null, null, null);
    assert.equal(short.edges.filter((e) => e.kind === 'ref').length, 1);
  });

  t('描述里直接写到对方名字也会连线，旧清单没有 refs 字段也不报错', () => {
    const legacy = [
      { name: 'alpha-tool', description: '需要时转 beta-helper 处理' },
      { name: 'beta-helper', description: '自己的事' },
    ];
    const derived = deriveConstellations(legacy, null, null, null);
    assert.equal(derived.edges.filter((e) => e.kind === 'ref').length, 1);
  });

  t('簇名可读：混合簇用「甲 + 乙 协作簇」，不再出现只有编号的名字', () => {
    // 两个族互相点名 → 一个混合簇；再放一批同族技能，看是否按族命名
    const skills = [
      skill('design-a', { refs: ['srs-b'] }),
      skill('srs-b'),
      skill('guizang-c'),
      skill('guizang-d'),
      skill('office'),
    ];
    const derived = deriveConstellations(skills, null, null, null);
    const labels = derived.clusters.map((c) => c.label);
    assert.ok(labels.some((l) => /^(design|srs) \+ (design|srs) 协作簇$/.test(l)), labels.join(' | '));
    assert.ok(labels.includes('guizang 协作簇'), labels.join(' | '));
    assert.ok(labels.every((l) => !/^协作簇 \d+$/.test(l)), `不该再有纯编号的簇名：${labels.join(' | ')}`);
    // 任何技能清单下都不会出现纯编号簇名
    const many = deriveConstellations(makeSkills(), null, null, null);
    many.clusters.forEach((c) => assert.ok(!/^协作簇 \d+/.test(c.label), c.label));
  });

  t('总览标签：任意角度下标签互不重叠、不出画布，每簇数量不超过预算', () => {
    const skills = makeSkills({ families: 7, perFamily: 6, solo: 14 });
    const derived = deriveConstellations(skills, null, null, null);
    const layout = layoutNebula(derived);
    const labelFont = 12.5;
    for (let deg = 0; deg < 360; deg += 4) {
      const rotY = (deg * Math.PI) / 180;
      const { labelAt, titleAt, screen, clusterOfNode } = labelsAt(layout, rotY, {
        widthOf: (i) => textWidth(derived.nodes[i].name, labelFont),
      });
      const boxes = [...labelAt.values()].map((l) => l.box);
      for (let a = 0; a < boxes.length; a += 1) {
        assert.ok(boxes[a].x0 >= 4 && boxes[a].x1 <= layout.W - 4 && boxes[a].y0 >= 4 && boxes[a].y1 <= layout.H - 4,
          `${deg}°：第 ${a} 个标签出画布`);
        for (let b = a + 1; b < boxes.length; b += 1) {
          assert.equal(boxesOverlap(boxes[a], boxes[b]), false,
            `${deg}°：标签 ${a} 与 ${b} 重叠`);
        }
      }
      // 每簇的成员标签不超过预算（悬停/固定会额外强制显示，这里没有）
      const perCluster = new Map();
      labelAt.forEach((_v, i) => {
        const ci = clusterOfNode.get(i);
        perCluster.set(ci, (perCluster.get(ci) || 0) + 1);
      });
      perCluster.forEach((n) => assert.ok(n <= 4, `${deg}°：某簇标签数 ${n} 超过预算`));
      assert.ok(titleAt.size >= 1, '簇名不能一个都没有');
    }
  });

  t('顶部工具条占住的位置不放标签', () => {
    const skills = makeSkills({ families: 7, perFamily: 6, solo: 14 });
    const derived = deriveConstellations(skills, null, null, null);
    const layout = layoutNebula(derived);
    for (let deg = 0; deg < 360; deg += 10) {
      const rotY = (deg * Math.PI) / 180;
      const { labelAt } = labelsAt(layout, rotY, {
        widthOf: (i) => textWidth(derived.nodes[i].name, 12.5),
        inset: { top: 44 },
      });
      labelAt.forEach((l, i) => assert.ok(l.box.y0 >= 44, `${deg}°：技能 ${derived.nodes[i].name} 的标签钻进了工具条下面`));
    }
  });

  t('悬停的星一定有标签，悬停标签优先占位', () => {
    const skills = makeSkills({ families: 5, perFamily: 5, solo: 8 });
    const derived = deriveConstellations(skills, null, null, null);
    const layout = layoutNebula(derived);
    for (const deg of [0, 37, 140, 265]) {
      const screen = screenAt(layout, (deg * Math.PI) / 180);
      // 挑一个离视角最远的星：没有悬停时它多半排不上
      let far = 0;
      screen.forEach((s, i) => { if (s && screen[far] && s.k < screen[far].k) far = i; });
      const { labelAt } = labelsAt(layout, (deg * Math.PI) / 180, {
        widthOf: (i) => textWidth(derived.nodes[i].name, 12.5),
        hover: far,
      });
      assert.ok(labelAt.has(far), `${deg}°：悬停的星必须有标签`);
    }
  });
}
