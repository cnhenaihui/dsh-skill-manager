// 从 harness.html 派生 harness-star.html：多技能数据，用于验证星图/卡片/抽屉视图。
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve('.design/harness');
const src = fs.readFileSync(path.join(dir, 'harness.html'), 'utf8');

const extra = [
  ['design-prototype', '设计原型：用 $design-data 与 $design-orchestrator 编排页面原型', 'enabled'],
  ['design-data', '数据建模阶段：承接 $database-design-review 的字段设计', 'enabled'],
  ['design-flow-state', '流程与状态设计，产出状态机与流转说明', 'follow'],
  ['design-generation', '一次性研发设计包生成，覆盖页面、工作流、消息、业务规则', 'enabled'],
  ['design-orchestrator', '编排 $design-prototype 与 $design-flow-state 两个阶段', 'enabled'],
  ['design-data-review', '评审 $design-data 产出的字段设计', 'disabled'],
  ['database-design-review', '数据库设计评审：核对字段、DDL、实体与查询一致性', 'enabled'],
  ['database-schema-information-coding', '按信息分类编码设计和评审物理表名与字段名', 'enabled'],
  ['database-change-plan', '数据库变更计划：依赖 $database-design-review 的结论', 'follow'],
  ['database-migration', '迁移脚本生成：配合 $database-change-plan 执行', 'enabled'],
  ['demo-permission-manifest', '注册 Demo 的角色、菜单与按钮权限', 'enabled'],
  ['demo-record-manager', 'Demo 记录管理页：列表、筛选、详情', 'enabled'],
  ['demo-menu-builder', 'Demo 菜单构建：按 $demo-permission-manifest 的权限出菜单', 'follow'],
  ['demo-form-builder', 'Demo 表单构建器', 'enabled'],
  ['demo-dashboard', 'Demo 数据看板', 'disabled'],
  ['srs-functional-tester', 'SRS 功能验收：按 $srs-writer 的条目逐条验收', 'enabled'],
  ['srs-prototype-functional-tester', '原型功能验收，联动 $design-prototype', 'enabled'],
  ['srs-writer', 'SRS 编写：参考 $baa-generator 的业务架构结论', 'enabled'],
  ['srs-reviewer', 'SRS 评审：核对 $srs-writer 的输出', 'follow'],
  ['api-contract', '接口契约：从 $design-data 推导接口字段', 'enabled'],
  ['api-mock', '接口 Mock 生成', 'enabled'],
  ['api-test', '接口自测：按 $api-contract 生成用例', 'enabled'],
  ['change-routing', '变更路由：确定 BAA、SRS 与原型的影响范围', 'enabled'],
  ['selftest-loop', '开发自测闭环：从页面路径反查接口', 'enabled'],
  ['safe-git-sync', '安全同步代码到远端', 'follow'],
];

const rows = extra.map(([name, desc, policy]) => {
  const label = policy === 'enabled' ? '启用' : policy === 'disabled' ? '停用' : '跟随文件';
  const follow = policy === 'follow';
  return `    {
      name: '${name}', dirName: '${name}', sourceKey: SOURCE_A.key, sourceLabel: SOURCE_A.label, rank: 100,
      kind: 'bundle', dir: 'C:/Users/me/.dsh/skills/${name}', path: 'C:/Users/me/.dsh/skills/${name}/SKILL.md',
      bytes: ${4000 + name.length * 317}, fileCount: ${2 + (name.length % 5)}, description: '${desc}', whenToUse: null,
      policyId: '${policy}', policyLabel: '${label}', followFile: ${follow}, filePolicyId: '${policy}', revisionCount: ${name.length % 4},
      lastRevisionAt: ${Date.now() - 3600e3 * (name.length % 40)}, lastRevisionTag: null, shadowed: false, diagnostics: [],
    },`;
}).join('\n');

const start = src.indexOf('  const skills = [');
const end = src.indexOf('  ];', start);
if (start < 0 || end < 0) throw new Error('skills array not found');
const head = src.slice(0, end);
const tail = src.slice(end);
const out = head + '\n' + rows + '\n' + tail;
fs.writeFileSync(path.join(dir, 'harness-star.html'), out);
console.log('written harness-star.html', extra.length + 4, 'skills');
