import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../ui.css', import.meta.url), 'utf8');
const section = (() => {
  const start = source.indexOf('const CODEX_WEB_SERVICE_UNIT_PATTERN');
  const end = source.indexOf("\napp.post('/api/password'", start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
})();

class CapturedResponse {
  constructor() {
    this.statusCode = 200;
    this.headers = {};
    this.body = null;
  }
  status(code) { this.statusCode = code; return this; }
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; }
  json(body) { this.body = body; return this; }
}

function harness({ cgroup = '0::/system.slice/codex-web-new.service\n', launch } = {}) {
  const auth = (_req, _res, next) => next();
  const context = vm.createContext({
    process: { env: {}, pid: 4242 },
    existsSync: () => true,
    readFileSync: () => cgroup,
    spawn: () => { throw new Error('spawn must be stubbed by this test'); },
    app: {
      post(path, middleware, handler) {
        context.registration = { path, middleware, handler };
      },
    },
    requireAuth: auth,
  });
  vm.runInContext(section, context);
  if (launch) vm.runInContext(`launchCodexWebRestart=${launch}`, context);
  return context;
}

test('restart plan detects the managed service and uses a detached delayed systemd unit', () => {
  const context = harness();
  const plan = context.codexWebRestartPlan({ CODEX_WEB_RESTART_DELAY_SECONDS: '7' });
  assert.equal(plan.serviceName, 'codex-web-new.service');
  assert.equal(plan.delayMs, 7000);
  assert.equal(plan.launcher, '/usr/bin/systemd-run');
  const leadingArgs = plan.args.slice(0, 4);
  assert.deepEqual(Array.from(leadingArgs.slice(0, 3)), [
    '--quiet',
    '--collect',
    '--on-active=7s',
  ]);
  assert.match(leadingArgs[3], /^--unit=codex-web-restart-\d+-4242$/);
  assert.deepEqual(Array.from(plan.args.slice(4)), [
    '/usr/bin/systemctl',
    'restart',
    'codex-web-new.service',
  ]);
});

test('restart plan rejects unsupported runtimes and invalid service names', () => {
  const context = harness();
  const unsupported = context.codexWebRestartPlan({}, { cgroup: '0::/user.slice/session.scope\n' });
  assert.equal(unsupported.statusCode, 503);
  assert.match(unsupported.error, /不支持自动重启/);
  const invalid = context.codexWebRestartPlan({ CODEX_WEB_SERVICE_NAME: '../../evil.service' });
  assert.equal(invalid.statusCode, 503);
});

test('restart endpoint requires authentication, returns 202 once, and blocks duplicates', async () => {
  const context = harness({ launch: 'async () => { globalThis.planCount = (globalThis.planCount || 0) + 1; }' });
  const { path, middleware, handler } = context.registration;
  assert.equal(path, '/api/restart');
  assert.equal(middleware, context.requireAuth);

  const first = new CapturedResponse();
  await handler({}, first);
  assert.equal(first.statusCode, 202);
  assert.deepEqual(JSON.parse(JSON.stringify(first.body)), { ok: true, restarting: true, restartAfterMs: 3000 });
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal(first.headers['retry-after'], '5');
  assert.equal(context.planCount, 1);

  const duplicate = new CapturedResponse();
  await handler({}, duplicate);
  assert.equal(duplicate.statusCode, 409);
  assert.equal(context.planCount, 1);
});

test('a launcher failure is reported and clears the duplicate guard', async () => {
  const context = harness({ launch: 'async () => { throw new Error("dbus unavailable") }' });
  const { handler } = context.registration;
  const failed = new CapturedResponse();
  await handler({}, failed);
  assert.equal(failed.statusCode, 503);
  assert.match(failed.body.error, /dbus unavailable/);
  assert.equal(vm.runInContext('codexWebRestartScheduled', context), false);
});

test('the sidebar restart control is inserted beside logout and polls for a new instance id', () => {
  assert.match(styles, /body \.sideExitActions\s*\{[^}]*grid-template-columns:\s*1fr 1fr/s);
  assert.match(styles, /body \.restartService:hover\s*\{/);
  assert.match(source, /restartButton\.id='restartService'/);
  assert.match(source, /setIconLabel\(document\.getElementById\('restartService'\),'rotate-cw','重启服务'\)/);
  assert.match(source, /fetch\('\/api\/restart',\{method:'POST'/);
  assert.match(source, /data\.instanceId!==previousInstance/);
  assert.match(source, /confirm\('重启 Codex Web 服务？正在运行的任务会被中断/);
});
