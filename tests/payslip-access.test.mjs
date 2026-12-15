// node --experimental-vm-modules --test tests/payslip-access.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';
import { getAccess } from '../src/lib/permissions.js';
import { buildPayslipPdf } from '../src/lib/payslip-export.js';

const ownerId = '000000000000000000000001';
const otherId = '000000000000000000000002';
const slips = [
  { _id: 'other', userId: otherId, month: '2026-11', netPay: 99999 },
  { _id: 'own', userId: ownerId, month: '2026-11', netPay: 9500 },
  { _id: 'older', userId: ownerId, month: '2025-07', netPay: 9000 },
];

async function loadRoute(file, role, overrides = {}) {
  const source = await readFile(new URL('../' + file, import.meta.url), 'utf8');
  const context = vm.createContext({ URL, console });
  const defaults = {
    '@/lib/middleware': { requireAuth: async () => ({ user: { _id: ownerId, role } }), auditLog: async () => {} },
    '@/lib/jwt': { ok: data => ({ status: 200, data }), fail: (error, status = 400) => ({ status, error }) },
    '@/lib/db': { connectDB: async () => {} },
  };
  // Mutating routes must reject team roles before using any database dependency.
  const imports = [...source.matchAll(/import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?/g)];
  const module = new vm.SourceTextModule(source, { context });
  await module.link(specifier => {
    let values = overrides[specifier] || defaults[specifier];
    if (!values) {
      const bindings = imports.filter(match => match[2] === specifier).map(match => match[1]).join(',');
      const named = bindings.match(/\{([^}]+)\}/)?.[1].split(',').map(name => name.trim()).filter(Boolean) || [];
      values = Object.fromEntries(named.map(name => [name, () => { throw new Error('Unexpected privileged dependency'); }]));
      if (!bindings.trim().startsWith('{')) values.default = {};
    }
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [name, value] of Object.entries(values)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

for (const role of ['team_admin', 'team_lead', 'admin_full', 'employee']) {
  test(`${role} can open payroll and fetch only their own payslips`, async () => {
    assert.ok(getAccess(role, 'payroll'));
    assert.ok(getAccess(role, 'payslip'));
    const route = await loadRoute('src/app/api/payroll/route.js', role, {
      '@/lib/models/Payroll': { Payroll: { find: filter => ({
        populate() { return this; },
        sort: async () => slips.filter(row => (!filter.userId || row.userId === filter.userId) && (!filter.month || row.month === filter.month)),
      }) } },
    });
    const response = await route.GET(new Request(`https://hrms.example/api/payroll?scope=my&userId=${otherId}`));
    assert.equal(response.status, 200);
    assert.deepEqual(response.data.map(row => row._id), ['own', 'older']);
    const month = await route.GET(new Request('https://hrms.example/api/payroll?scope=my&month=2026-11'));
    assert.deepEqual(month.data.map(row => row._id), ['own']);
    if (role !== 'admin_full') {
      const attemptedAll = await route.GET(new Request(`https://hrms.example/api/payroll?scope=all&userId=${otherId}`));
      assert.ok(attemptedAll.data.every(row => row.userId === ownerId));
    } else {
      const register = await route.GET(new Request('https://hrms.example/api/payroll?month=2026-11'));
      assert.equal(register.data.length, 2, 'Existing payroll administration remains available');
    }
  });
}

for (const role of ['team_admin', 'team_lead']) {
  test(`${role} cannot run, approve, finalize, or configure payroll`, async () => {
    assert.equal(getAccess(role, 'payroll'), 'self');
    for (const file of ['run', 'approve', 'rules', 'structure']) {
      const route = await loadRoute(`src/app/api/payroll/${file}/route.js`, role);
      const response = await route.POST(new Request('https://hrms.example/api/payroll/' + file, {
        method: 'POST', body: JSON.stringify({ month: '2026-11', action: 'finalize' }),
      }));
      assert.equal(response.status, 403, `${file} must remain administrator-only`);
    }
  });
}

test('payslip download generates a PDF with dynamic components, bonuses and a safe filename', async () => {
  const { doc, filename } = await buildPayslipPdf({
    _id: 'own', month: '2026-11', cycleLabel: 'Oct 26 - Nov 25, 2026', status: 'draft',
    earningsArray: [{ code: 'BASIC', label: 'Basic Pay', amount: 8000 }, { code: 'SPECIAL', label: 'Special Allowance', amount: 2000 }],
    deductionsArray: [{ code: 'PF', label: 'Provident Fund', amount: 1000 }],
    bonuses: [{ label: 'Performance Bonus', amount: 500 }], totalEarnings: 10000, totalDeductions: 1000, netPay: 9500,
  }, { name: 'Surjith Kumar S', department: 'Oracle Functional' }, { companyName: 'CHC' });
  assert.equal(filename, 'payslip_Surjith_Kumar_S_2026-11.pdf');
  const pdf = doc.output();
  assert.ok(pdf.startsWith('%PDF-'));
  for (const text of ['Surjith Kumar S', 'Oracle Functional', 'Special Allowance', 'Performance Bonus', 'INR 9,500.00']) assert.ok(pdf.includes(text), text);
});

// Execute the actual client component and settle its effects without a browser
// or live credentials. API data contains another employee first to catch an
// administrator accidentally viewing the first payroll instead of their own.
async function mountPayroll(role, search = '') {
  const require = createRequire(import.meta.url);
  const swc = require('next/dist/build/swc');
  await swc.loadBindings();
  const filename = 'src/app/(protected)/payroll/page.js';
  const source = await readFile(new URL('../' + filename, import.meta.url), 'utf8');
  const { code } = await swc.transform(source, {
    filename, jsc: { parser: { syntax: 'ecmascript', jsx: true }, transform: { react: { runtime: 'automatic' } } }, module: { type: 'commonjs' },
  });
  const user = { id: ownerId, role, name: role === 'admin_full' ? 'Own Admin' : 'Surjith Kumar S', department: 'Oracle Functional' };
  const data = slips.map(row => ({ ...row, userId: { _id: row.userId, name: row.userId === ownerId ? user.name : 'Other Employee' } }));
  const calls = [], hooks = [], effects = [];
  let cursor = 0, dirty = true, tree;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial;
      return [hooks[index], value => {
        const next = typeof value === 'function' ? value(hooks[index]) : value;
        if (!Object.is(hooks[index], next)) { hooks[index] = next; dirty = true; }
      }];
    },
    useRef(initial) { const index = cursor++; return hooks[index] ||= { current: initial }; },
    useMemo: fn => fn(),
    useEffect(fn, deps) {
      const index = cursor++, previous = hooks[index];
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
        previous?.cleanup?.();
        hooks[index] = { deps };
        effects.push(() => { hooks[index].cleanup = fn(); });
      }
    },
  };
  const dependencies = {
    react,
    'react/jsx-runtime': require('react/jsx-runtime'),
    '@/lib/auth': { useAuth: () => ({ user }) },
    '@/lib/settings': { useSettings: () => ({ settings: { payrollEndDay: 25 } }) },
    '@/lib/api': { api: { get: async url => {
      calls.push(url);
      if (url === '/api/payroll?scope=my') return data.filter(row => row.userId._id === ownerId);
      if (url.startsWith('/api/payroll?month=')) return data.filter(row => row.month === url.split('=')[1]);
      return [];
    } } },
    '@/components/AppShell': ({ children }) => children,
    '@/components/Pagination': () => null,
    '@/components/PayrollAlertModal': () => null,
  };
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : ['2026-12-15T12:00:00Z'])); } }
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports, Date: Clock, console, URLSearchParams, window: { location: { search } }, setTimeout: () => 0, clearTimeout() {},
    require: name => { assert.ok(dependencies[name], name); return dependencies[name]; },
  });
  new vm.Script(code, { filename }).runInContext(context);
  async function settle() {
    for (let i = 0; i < 12; i++) {
      if (dirty) { dirty = false; cursor = 0; tree = module.exports.default(); }
      effects.splice(0).forEach(effect => effect());
      await new Promise(setImmediate);
      if (!dirty && !effects.length) return;
    }
    throw new Error('Payroll page did not settle');
  }
  const nodes = function* (node) {
    if (Array.isArray(node)) { for (const child of node) yield* nodes(child); }
    else if (node && typeof node === 'object') { yield node; yield* nodes(node.props?.children); }
  };
  await settle();
  return { calls, settle, html: () => renderToStaticMarkup(tree),
    selectMonth: value => [...nodes(tree)].find(node => node.type === 'select').props.onChange({ target: { value } }),
    openMySlip: () => [...nodes(tree)].find(node => node.type === 'button' && node.props.children === 'My Payslip').props.onClick(),
  };
}

for (const role of ['team_admin', 'team_lead', 'employee']) {
  test(`${role} lands on their latest available payslip with a PDF download`, async () => {
    const page = await mountPayroll(role);
    const html = page.html();
    assert.ok(html.includes('PAYSLIP'));
    assert.ok(html.includes('Download PDF'));
    assert.ok(html.includes('2026-11'));
    assert.ok(html.includes('2025-07'), 'Payslip history older than six months remains selectable');
    assert.ok(html.includes('₹9,500'));
    assert.ok(!html.includes('Other Employee'));
    assert.ok(!html.includes('Run Payroll'));
    assert.ok(page.calls.every(url => url === '/api/payroll?scope=my'));
  });
}

test('administrator My Payslip shows their own record instead of an empty card or another employee', async () => {
  const page = await mountPayroll('admin_full');
  page.openMySlip();
  await page.settle();
  const html = page.html();
  assert.ok(html.includes('Own Admin'));
  assert.ok(html.includes('Download PDF'));
  assert.ok(html.includes('₹9,500'));
  assert.ok(!html.includes('Other Employee'));
  assert.ok(!html.includes('₹99,999'));
});

test('dashboard link opens the administrator personal payslip tab for the linked month', async () => {
  const page = await mountPayroll('admin_full', '?view=myslip&month=2025-07');
  const html = page.html();
  assert.ok(html.includes('Download PDF'));
  assert.ok(html.includes('₹9,000'));
  assert.ok(!html.includes('Other Employee'));
});

for (const role of ['team_admin', 'team_lead', 'admin_full', 'employee']) {
  test(`${role} dashboard fetches the latest personal payslip, never a team or company slip`, async () => {
    let payrollQuery, payrollSort, payrollFields;
    const query = data => ({
      populate() { return this; }, select() { return this; }, sort() { return this; }, limit() { return this; },
      lean: async () => data, then: (resolve, reject) => Promise.resolve(data).then(resolve, reject),
    });
    const empty = { find: () => query([]), countDocuments: async () => 0 };
    const route = await loadRoute('src/app/api/dashboard/route.js', role, {
      '@/lib/db': { default: async () => {} },
      '@/lib/models/Attendance': { default: empty },
      '@/lib/models/Leave': { default: empty },
      '@/lib/models/User': { default: empty },
      '@/lib/models/Task': { Task: empty },
      '@/lib/models/Payroll': { Payroll: { findOne: filter => {
        payrollQuery = filter;
        return { sort(order) { payrollSort = order; return this; }, select(fields) {
          payrollFields = fields;
          return Promise.resolve({ netPay: 9500, month: '2026-11' });
        } };
      } } },
      '@/lib/models/index': { Announcement: empty, Employee: empty, Shift: empty, SelfServiceRequest: empty, AttendanceRegularization: empty },
      '@/lib/rbac': { getAccessibleDepartments: async () => null, getDepartmentUserIds: async () => [ownerId] },
      '@/lib/timezone': { getTzTime: async () => new Date() },
      '@/lib/shift-utils': { loadDayOverrides: async () => new Map() },
    });
    const result = await route.GET(new Request('https://hrms.example/api/dashboard'));
    assert.equal(result.status, 200);
    assert.equal(payrollQuery.userId, ownerId);
    assert.equal(Object.keys(payrollQuery).length, 1);
    assert.equal(payrollSort.month, -1);
    assert.equal(payrollFields, 'netPay month');
    assert.equal(result.data.lastPayslip.net, 9500);
    assert.equal(result.data.lastPayslip.month, '2026-11');
  });
}
