import test from 'node:test';
import assert from 'node:assert/strict';

let definition;
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      definition = entry;
    },
  },
};

await import('./client.js');

const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity) };
  },
  useEffect() {},
  useId() { return 'test-id'; },
  useRef() { return { current: null }; },
  useState() { return [null, () => {}]; },
};

const mod = definition.factory((name) => {
  if (name === 'react') return ReactStub;
  throw new Error(`unexpected require: ${name}`);
});
const I = mod.__internals;

const MODELS = [
  { provider: 'p', model: 'm', efforts: ['low', 'high'] },
  { provider: 'p', model: 'n', efforts: [] },
];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

function harness() {
  const calls = [];
  const rpc = (method, payload, signal) => {
    const pending = deferred();
    calls.push({ method, payload, signal, ...pending });
    return pending.promise;
  };
  return { controller: I.createController(rpc), calls };
}

function task(overrides = {}) {
  return {
    id: 't1',
    title: '任务一',
    status: 'active',
    rule: null,
    last: null,
    revision: 'r1',
    supported: true,
    ...overrides,
  };
}

function list(tasks, models = MODELS, global = undefined) {
  const value = { tasks, models };
  if (global !== undefined) value.global = global;
  return { ok: true, value };
}

async function initialLoad(h, tasks, models = MODELS, global = undefined) {
  const pending = h.controller.load();
  await flush();
  const call = h.calls.at(-1);
  assert.equal(call.method, 'list');
  call.resolve(list(tasks, models, global));
  assert.equal(await pending, 'loaded');
}

test('注册约定：settings.section 与 RPC 通道参数', async () => {
  assert.equal(definition.id, 'dsh-schedule-model');
  assert.deepEqual(mod.inject, ['slots', 'connection']);

  let owner;
  let registration;
  const rpcCalls = [];
  const ctx = {
    connection: {
      rpc: {
        call: async (...args) => {
          rpcCalls.push(args);
          return { ok: true, value: { tasks: [], models: [] } };
        },
      },
    },
    slots: {
      inject(name, callback) {
        owner = name;
        return callback();
      },
      register(options, Component) {
        registration = { options, Component };
        return () => {};
      },
    },
  };

  mod.apply(ctx);
  assert.equal(owner, 'settings.section');
  assert.equal(registration.options.name, 'settings.section');
  assert.equal(registration.options.id, 'schedule-model');
  assert.equal(registration.options.order, 60);
  assert.equal(registration.options.label, '定时任务模型');
  assert.equal(typeof registration.Component, 'function');

  const props = registration.options.inject();
  assert.equal(typeof props.rpc, 'function');
  const result = await props.rpc('list', {}, undefined);
  assert.deepEqual(result, { ok: true, value: { tasks: [], models: [] } });
  assert.deepEqual(rpcCalls, [['/dsh-schedule-model', 'list', {}, undefined]]);
});

test('normalizeList 保留 supported、空 effort 与 applied/rejected 原始语义', () => {
  const data = I.normalizeList({
    tasks: [
      task({ id: 't1', supported: true }),
      task({
        id: 't2',
        supported: false,
        rule: { provider: 'p', model: 'm', effort: '' },
        last: { provider: 'p', model: 'm', effort: 'high', status: 'applied', at: '2026-12-25T09:00:00.000Z' },
      }),
      { ...task({ id: 't3' }), supported: undefined, target: { kind: 'new' } },
    ],
    models: MODELS,
  });
  assert.equal(data.tasks[0].supported, true);
  assert.equal(data.tasks[1].supported, false);
  assert.equal(data.tasks[1].rule.effort, '');
  assert.equal(data.tasks[1].last.status, 'applied');
  assert.equal(data.tasks[2].supported, true);
  assert.equal(I.formatRunStatus('applied'), '已选择');
  assert.equal(I.formatRunStatus('rejected'), '已阻止');
  assert.equal(I.formatRunStatus('something-else'), 'something-else');
});

function textOf(node) {
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.type === 'style') return '';
  return textOf(node.children);
}

function hasType(node, type) {
  if (node === null || typeof node !== 'object') return false;
  if (node.type === type) return true;
  return Array.isArray(node.children) && node.children.some(child => hasType(child, type));
}

function findAll(node, predicate, out = []) {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, predicate, out);
  }
  return out;
}

test('normalizeList 前置 global 行并与 task 同构', () => {
  const data = I.normalizeList({
    global: {
      id: '@global',
      title: '全局默认',
      supported: true,
      status: 'active',
      rule: { provider: 'p', model: 'm', effort: '' },
      revision: 'g1',
      last: null,
    },
    tasks: [
      task({ id: 't1' }),
      task({ id: '@global', title: '重复项' }),
    ],
    models: MODELS,
  });
  assert.equal(data.tasks[0].id, '@global');
  assert.equal(data.tasks[0].title, '全局默认');
  assert.equal(data.tasks[0].supported, true);
  assert.equal(data.tasks[0].status, 'active');
  assert.deepEqual(data.tasks[0].rule, { provider: 'p', model: 'm', effort: '' });
  assert.equal(data.tasks[0].last, null);
  assert.equal(data.tasks[0].revision, 'g1');
  assert.equal(data.tasks[1].id, 't1');
  assert.equal(data.tasks.length, 2);
});

test('TaskRow：不支持任务显示提示；有旧规则时可清除为 rule:null', () => {
  const draft = I.draftFromRule(null, MODELS);
  const unsupported = I.TaskRow({
    task: task({ supported: false }),
    draft,
    models: MODELS,
    saving: false,
    stale: false,
    conflict: false,
    onDraft() {},
    onSave() {},
    onClearRule() {},
  });
  assert.equal(hasType(unsupported, 'form'), false);
  assert.equal(hasType(unsupported, 'select'), false);
  const text = textOf(unsupported);
  assert.match(text, /需每次新建会话/);
  assert.match(text, /该任务不支持单独配置模型；如需按任务选择模型，请改为每次新建会话。/);

  let cleared = 0;
  const oldRule = { provider: 'p', model: 'm', effort: 'high' };
  const unsupportedOld = I.TaskRow({
    task: task({ supported: false, rule: oldRule }),
    draft: I.draftFromRule(oldRule, MODELS),
    models: MODELS,
    saving: false,
    stale: false,
    conflict: false,
    onDraft() {},
    onSave() {},
    onClearRule() { cleared += 1; },
  });
  const clearForm = findAll(unsupportedOld, node => node.type === 'form')[0];
  assert.ok(clearForm);
  assert.equal(hasType(unsupportedOld, 'select'), false);
  assert.match(textOf(clearForm), /清除旧规则/);
  clearForm.props.onSubmit({ preventDefault() {} });
  assert.equal(cleared, 1);
});

test('TaskRow：原生下拉含跟随全局/跟随 DSH 默认，无复选框，任务名省略号 title', () => {
  const defaultDraft = I.draftFromRule(null, MODELS);
  let changed;
  const row = I.TaskRow({
    task: task({ supported: true, rule: null, title: '一个很长很长的定时任务标题用于省略号' }),
    draft: defaultDraft,
    models: MODELS,
    saving: false,
    stale: false,
    conflict: false,
    onDraft(patch) { changed = patch; },
    onSave() {},
    onClearRule() {},
  });
  assert.equal(hasType(row, 'form'), true);
  assert.equal(findAll(row, node => node.type === 'input').length, 0);
  const name = findAll(row, node => node.props && node.props.className === 'dsh-sm-name')[0];
  assert.equal(name.props.title, '一个很长很长的定时任务标题用于省略号');

  const selects = findAll(row, node => node.type === 'select');
  const modelSelect = selects.find(node => node.props.name === 'model');
  const effortSelect = selects.find(node => node.props.name === 'effort');
  assert.equal(modelSelect.props.value, '');
  assert.equal(effortSelect.props.value, '');
  assert.equal(effortSelect.props.disabled, true);
  const options = findAll(modelSelect, node => node.type === 'option');
  assert.equal(textOf(options[0]), '跟随全局');
  assert.equal(options[0].props.value, '');
  const explicitOption = options.find(option => option.props.value !== '');
  assert.ok(explicitOption);
  assert.equal(textOf(explicitOption), 'm');

  modelSelect.props.onChange({ target: { value: explicitOption.props.value } });
  assert.deepEqual(changed, { followDefault: false, provider: 'p', model: 'm' });
  modelSelect.props.onChange({ target: { value: '' } });
  assert.deepEqual(changed, { followDefault: true, provider: '', model: '', effort: '' });

  const globalRow = I.TaskRow({
    task: task({ id: '@global', title: '全局默认', supported: true, rule: null, revision: 'g1' }),
    draft: I.draftFromRule(null, MODELS),
    models: MODELS,
    saving: false,
    stale: false,
    conflict: false,
    onDraft() {},
    onSave() {},
    onClearRule() {},
  });
  const globalSelect = findAll(globalRow, node => node.type === 'select')
    .find(node => node.props.name === 'model');
  assert.equal(textOf(findAll(globalSelect, node => node.type === 'option')[0]), '跟随 DSH 默认');
  assert.match(textOf(globalRow), /当前：跟随 DSH 默认/);

  const noModelsRow = I.TaskRow({
    task: task({ supported: true, rule: null }),
    draft: I.draftFromRule(null, []),
    models: [],
    saving: false,
    stale: false,
    conflict: false,
    onDraft() {},
    onSave() {},
    onClearRule() {},
  });
  const noModelsSelect = findAll(noModelsRow, node => node.type === 'select')
    .find(node => node.props.name === 'model');
  assert.equal(noModelsSelect.props.disabled, true);
  assert.deepEqual(findAll(noModelsSelect, node => node.type === 'option').map(textOf), ['跟随全局']);
});

test('TaskRow：记录进 details/tooltip，支持任务显示最近指定模型记录与路由状态', () => {
  const rejected = I.TaskRow({
    task: task({
      supported: true,
      last: { provider: 'p', model: 'm', effort: '', status: 'rejected', at: '2026-12-25T09:00:00.000Z' },
    }),
    draft: I.draftFromRule(null, MODELS),
    models: MODELS,
    saving: false,
    stale: false,
    conflict: false,
    error: undefined,
    notice: undefined,
    onDraft() {},
    onSave() {},
    onClearRule() {},
  });
  assert.equal(hasType(rejected, 'form'), true);
  const details = findAll(rejected, node => node.type === 'details')[0];
  assert.ok(details);
  const summary = findAll(details, node => node.type === 'summary')[0];
  assert.equal(textOf(summary), '记录');
  assert.match(summary.props.title, /最近指定模型记录/);
  assert.match(summary.props.title, /状态 已阻止/);
  const text = textOf(rejected);
  assert.match(text, /最近指定模型记录/);
  assert.match(text, /推理强度 跟随默认/);
  assert.match(text, /状态 已阻止/);
  assert.match(text, /任务状态：启用/);
});

test('TaskRow：冲突时禁用保存并提示刷新', () => {
  const conflictRow = I.TaskRow({
    task: task({ supported: true, rule: null }),
    draft: { followDefault: false, provider: 'p', model: 'm', effort: 'high', dirty: true },
    models: MODELS,
    saving: false,
    stale: false,
    conflict: true,
    onDraft() {},
    onSave() {},
    onClearRule() {},
  });
  const save = findAll(conflictRow, node => node.type === 'button' && textOf(node) === '保存')[0];
  assert.equal(save.props.disabled, true);
  assert.match(textOf(conflictRow), /保存冲突：请先刷新以获取最新版本，当前草稿已保留。/);
});

test('规则校验：跟随默认、模型与推理强度', () => {
  assert.deepEqual(
    I.validateDraft({ followDefault: true, provider: 'x', model: 'y', effort: 'z' }, { rule: null }, MODELS),
    { rule: null },
  );
  assert.deepEqual(
    I.validateDraft({ followDefault: false, provider: 'p', model: 'm', effort: '' }, { rule: null }, MODELS),
    { rule: { provider: 'p', model: 'm', effort: '' } },
  );
  assert.deepEqual(
    I.validateDraft({ followDefault: false, provider: 'p', model: 'm', effort: 'high' }, { rule: null }, MODELS).rule,
    { provider: 'p', model: 'm', effort: 'high' },
  );
  assert.deepEqual(
    I.validateDraft({ followDefault: false, provider: 'p', model: 'm', effort: 'max' }, { rule: null }, MODELS).error,
    { message: '所选推理强度不可用，请重新选择。', field: 'effort' },
  );
  assert.equal(
    I.validateDraft({ followDefault: false, provider: 'p', model: 'missing', effort: '' }, { rule: null }, MODELS).error.field,
    'model',
  );
  const legacy = { rule: { provider: 'p', model: 'legacy', effort: 'high' } };
  assert.ok(I.validateDraft({ followDefault: false, provider: 'p', model: 'legacy', effort: 'high' }, legacy, MODELS).rule);
  assert.equal(
    I.validateDraft({ followDefault: false, provider: 'p', model: 'legacy', effort: 'low' }, legacy, MODELS).error.field,
    'effort',
  );
});

test('draftFromRule / draftMatchesRule / sameRule', () => {
  const following = I.draftFromRule(null, MODELS);
  assert.equal(following.followDefault, true);
  assert.equal(following.provider, '');
  assert.equal(following.model, '');
  assert.equal(following.effort, '');
  assert.equal(following.dirty, false);

  const selected = I.draftFromRule({ provider: 'p', model: 'n', effort: '' }, MODELS);
  assert.equal(selected.followDefault, false);
  assert.equal(selected.effort, '');
  assert.equal(I.draftMatchesRule(selected, { provider: 'p', model: 'n', effort: '' }), true);
  assert.equal(I.draftMatchesRule(selected, null), false);
  assert.equal(I.sameRule({ provider: 'p', model: 'n', effort: '' }, { provider: 'p', model: 'n', effort: undefined }), true);
  assert.equal(I.sameRule(null, { provider: 'p', model: 'n', effort: '' }), false);
});

test('错误信息格式化：超时、冲突与普通失败', () => {
  assert.equal(I.describeRpcError(Object.assign(new Error('x'), { name: 'TimeoutError' })), '请求超时（30 秒）');
  assert.equal(I.describeRpcError({ code: 'c', message: '版本已更新' }), '版本已更新');
  assert.equal(I.describeRpcError({ code: 'gateway/internal', message: '' }), 'gateway/internal');
  assert.equal(
    I.formatSaveError({ code: 'revision-conflict', message: '版本已更新' }),
    '保存冲突：版本已更新，请刷新后重试',
  );
  assert.equal(I.formatSaveError({ code: 'x', message: '坏了' }), '保存失败：坏了');
  assert.equal(I.isConflictError(null), false);
  assert.equal(I.isConflictError({ code: 'conflict', message: '任务已被修改' }), true);
  assert.equal(
    I.formatSaveError({ code: 'conflict', message: '任务已被修改' }),
    '保存冲突：任务已被修改，请刷新后重试',
  );
  assert.equal(
    I.formatSaveError({ code: 'failed', message: '设置已变更，请刷新后重试' }),
    '保存冲突：设置已变更，请刷新后重试',
  );
  assert.equal(I.formatDateTime('not-a-date'), 'not-a-date');
  assert.equal(I.formatDateTime(''), '时间未知');
});

test('样式：紧凑单行 44px、任务名省略号、记录浮层、粗指针控件 44px', () => {
  assert.match(I.STYLES, /\.dsh-sm-row \{[^}]*min-height: 44px;[^}]*white-space: nowrap;/);
  assert.match(I.STYLES, /\.dsh-sm-name \{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/);
  assert.match(I.STYLES, /\.dsh-sm-record \{[^}]*position: absolute;/);
  assert.match(I.STYLES, /@media \(pointer: coarse\) \{[\s\S]*?min-height: 44px;/);
  assert.doesNotMatch(I.STYLES, /dsh-sm-check/);
});

test('列表并发：新请求作废旧响应，旧响应不覆盖新数据', async () => {
  const h = harness();
  const p1 = h.controller.load();
  await flush();
  assert.equal(h.calls[0].method, 'list');
  assert.deepEqual(h.calls[0].payload, {});
  assert.equal(h.calls[0].signal instanceof AbortSignal, true);
  assert.equal(h.controller.getSnapshot().loading, true);

  const p2 = h.controller.load();
  await flush();
  assert.equal(h.calls[0].signal.aborted, true);
  assert.equal(h.calls.length, 2);

  h.calls[1].resolve(list([task({ revision: 'r2', title: '新标题' })]));
  assert.equal(await p2, 'loaded');
  assert.equal(h.controller.getSnapshot().tasks[0].revision, 'r2');

  h.calls[0].resolve(list([task({ revision: 'r1', title: '旧标题' })]));
  assert.equal(await p1, 'superseded');
  assert.equal(h.controller.getSnapshot().tasks[0].revision, 'r2');
  assert.equal(h.controller.getSnapshot().tasks[0].title, '新标题');
});

test('列表失败显示错误，刷新可恢复', async () => {
  const h = harness();
  const first = h.controller.load();
  await flush();
  h.calls[0].resolve({ ok: false, error: { code: 'x', message: '列表失败' } });
  assert.equal(await first, 'failed');
  let snap = h.controller.getSnapshot();
  assert.equal(snap.loading, false);
  assert.equal(snap.loaded, false);
  assert.equal(snap.loadError, '列表失败');

  const retry = h.controller.load();
  await flush();
  h.calls[1].resolve(list([task()]));
  assert.equal(await retry, 'loaded');
  snap = h.controller.getSnapshot();
  assert.equal(snap.loaded, true);
  assert.equal(snap.loadError, null);
  assert.equal(snap.tasks.length, 1);
});

test('列表超时错误可读', async () => {
  const h = harness();
  const pending = h.controller.load();
  await flush();
  h.calls[0].reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
  assert.equal(await pending, 'failed');
  assert.equal(h.controller.getSnapshot().loadError, '请求超时（30 秒）');
});

test('保存成功：先锁定、返回 void 后重读、再同步新 revision 与草稿', async () => {
  const h = harness();
  await initialLoad(h, [task()]);
  h.controller.updateDraft('t1', { followDefault: false, provider: 'p', model: 'm', effort: 'high' });
  assert.equal(h.controller.getSnapshot().drafts.t1.dirty, true);

  const saving = h.controller.saveTask('t1');
  await flush();
  const saveCall = h.calls.at(-1);
  assert.equal(saveCall.method, 'save');
  assert.deepEqual(saveCall.payload, {
    id: 't1',
    rule: { provider: 'p', model: 'm', effort: 'high' },
    revision: 'r1',
  });
  assert.equal(h.controller.getSnapshot().saving.t1, true);

  // 双击/重复提交只发出一次 save。
  await h.controller.saveTask('t1');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 1);

  saveCall.resolve({ ok: true, value: undefined });
  await flush();
  const reread = h.calls.at(-1);
  assert.equal(reread.method, 'list');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 1);
  assert.equal(h.controller.getSnapshot().saving.t1, true);
  assert.equal(h.controller.getSnapshot().drafts.t1.dirty, true);

  reread.resolve(list([task({
    rule: { provider: 'p', model: 'm', effort: 'high' },
    revision: 'r2',
  })]));
  await saving;
  const snap = h.controller.getSnapshot();
  assert.equal(snap.saving.t1, undefined);
  assert.equal(snap.tasks[0].revision, 'r2');
  assert.equal(snap.drafts.t1.dirty, false);
  assert.equal(snap.drafts.t1.followDefault, false);
  assert.equal(snap.drafts.t1.effort, 'high');
  assert.equal(snap.taskNotices.t1, '已保存');
});

test('跟随默认保存 rule:null', async () => {
  const h = harness();
  await initialLoad(h, [task({ rule: { provider: 'p', model: 'm', effort: 'high' } })]);
  assert.equal(h.controller.getSnapshot().drafts.t1.followDefault, false);
  h.controller.updateDraft('t1', { followDefault: true });
  assert.equal(h.controller.getSnapshot().drafts.t1.dirty, true);
  const saving = h.controller.saveTask('t1');
  await flush();
  const saveCall = h.calls.at(-1);
  assert.deepEqual(saveCall.payload.rule, null);
  saveCall.resolve({ ok: true });
  await flush();
  h.calls.at(-1).resolve(list([task({ rule: null, revision: 'r2' })]));
  await saving;
  assert.equal(h.controller.getSnapshot().drafts.t1.followDefault, true);
  assert.equal(h.controller.getSnapshot().tasks[0].rule, null);
});

test('全局默认行同样通过 save(id=@global) 保存并重读', async () => {
  const h = harness();
  const global = {
    id: '@global',
    title: '全局默认',
    supported: true,
    status: 'active',
    rule: null,
    revision: 'g1',
    last: null,
  };
  await initialLoad(h, [task()], MODELS, global);
  let snap = h.controller.getSnapshot();
  assert.equal(snap.tasks[0].id, '@global');
  assert.equal(snap.tasks[1].id, 't1');
  assert.equal(snap.drafts['@global'].followDefault, true);

  h.controller.updateDraft('@global', { followDefault: false, provider: 'p', model: 'm', effort: 'high' });
  const saving = h.controller.saveTask('@global');
  await flush();
  const saveCall = h.calls.at(-1);
  assert.equal(saveCall.method, 'save');
  assert.deepEqual(saveCall.payload, {
    id: '@global',
    rule: { provider: 'p', model: 'm', effort: 'high' },
    revision: 'g1',
  });
  saveCall.resolve({ ok: true, value: null });
  await flush();
  h.calls.at(-1).resolve(list([task()], MODELS, {
    ...global,
    rule: { provider: 'p', model: 'm', effort: 'high' },
    revision: 'g2',
  }));
  await saving;
  snap = h.controller.getSnapshot();
  assert.equal(snap.tasks[0].revision, 'g2');
  assert.equal(snap.tasks[0].rule.effort, 'high');
  assert.equal(snap.drafts['@global'].dirty, false);
  assert.equal(snap.taskNotices['@global'], '已保存');
});

test('保存冲突保留草稿并阻止旧 revision 反复提交，刷新后可重试', async () => {
  const h = harness();
  await initialLoad(h, [task()]);
  h.controller.updateDraft('t1', { followDefault: false, provider: 'p', model: 'm', effort: 'high' });
  const first = h.controller.saveTask('t1');
  await flush();
  h.calls.at(-1).resolve({ ok: false, error: { code: 'conflict', message: '版本已更新' } });
  await first;
  let snap = h.controller.getSnapshot();
  assert.equal(snap.saving.t1, undefined);
  assert.equal(snap.taskErrors.t1.message, '保存冲突：版本已更新，请刷新后重试');
  assert.equal(snap.conflict.t1, true);
  assert.equal(snap.tasks[0].revision, 'r1');
  assert.equal(snap.drafts.t1.dirty, true);
  assert.equal(snap.drafts.t1.effort, 'high');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 1);

  await h.controller.saveTask('t1');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 1);
  h.controller.updateDraft('t1', { effort: 'low' });
  snap = h.controller.getSnapshot();
  assert.equal(snap.conflict.t1, true);
  assert.equal(snap.drafts.t1.effort, 'low');
  await h.controller.saveTask('t1');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 1);

  const refresh = h.controller.load();
  await flush();
  h.calls.at(-1).resolve(list([task({ rule: null, revision: 'r2' })]));
  assert.equal(await refresh, 'loaded');
  snap = h.controller.getSnapshot();
  assert.equal(snap.conflict.t1, undefined);
  assert.equal(snap.taskErrors.t1, undefined);
  assert.equal(snap.drafts.t1.effort, 'low');
  assert.equal(snap.drafts.t1.dirty, true);

  const retry = h.controller.saveTask('t1');
  await flush();
  const retryCall = h.calls.at(-1);
  assert.equal(retryCall.method, 'save');
  assert.equal(retryCall.payload.revision, 'r2');
  assert.deepEqual(retryCall.payload.rule, { provider: 'p', model: 'm', effort: 'low' });
  retryCall.resolve({ ok: true });
  await flush();
  h.calls.at(-1).resolve(list([task({
    rule: { provider: 'p', model: 'm', effort: 'low' },
    revision: 'r3',
  })]));
  await retry;
  snap = h.controller.getSnapshot();
  assert.equal(snap.conflict.t1, undefined);
  assert.equal(snap.taskErrors.t1, undefined);
  assert.equal(snap.tasks[0].revision, 'r3');
});

test('保存超时异常保留草稿并解锁', async () => {
  const h = harness();
  await initialLoad(h, [task()]);
  h.controller.updateDraft('t1', { followDefault: false, provider: 'p', model: 'm', effort: '' });
  const saving = h.controller.saveTask('t1');
  await flush();
  h.calls.at(-1).reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
  await saving;
  const snap = h.controller.getSnapshot();
  assert.equal(snap.saving.t1, undefined);
  assert.equal(snap.taskErrors.t1.message, '保存失败：请求超时（30 秒）');
  assert.equal(snap.drafts.t1.dirty, true);
  assert.equal(snap.drafts.t1.provider, 'p');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 1);
});

test('保存冲突后刷新：保留用户草稿、更新 revision 并清除冲突提示', async () => {
  const h = harness();
  await initialLoad(h, [task()]);
  h.controller.updateDraft('t1', { followDefault: false, provider: 'p', model: 'm', effort: 'high' });
  const saving = h.controller.saveTask('t1');
  await flush();
  h.calls.at(-1).resolve({ ok: false, error: { code: 'failed', message: '设置已变更，请刷新后重试' } });
  await saving;
  assert.equal(h.controller.getSnapshot().taskErrors.t1.message, '保存冲突：设置已变更，请刷新后重试');
  assert.equal(h.controller.getSnapshot().conflict.t1, true);
  await h.controller.saveTask('t1');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 1);

  const refresh = h.controller.load();
  await flush();
  h.calls.at(-1).resolve(list([task({
    rule: { provider: 'p', model: 'n', effort: '' },
    revision: 'r2',
  })]));
  assert.equal(await refresh, 'loaded');
  let snap = h.controller.getSnapshot();
  assert.equal(snap.tasks[0].revision, 'r2');
  assert.equal(snap.conflict.t1, undefined);
  assert.equal(snap.taskErrors.t1, undefined);
  assert.equal(snap.drafts.t1.provider, 'p');
  assert.equal(snap.drafts.t1.model, 'm');
  assert.equal(snap.drafts.t1.effort, 'high');
  assert.equal(snap.drafts.t1.dirty, true);

  const retry = h.controller.saveTask('t1');
  await flush();
  const retryCall = h.calls.at(-1);
  assert.equal(retryCall.method, 'save');
  assert.equal(retryCall.payload.revision, 'r2');
  assert.deepEqual(retryCall.payload.rule, { provider: 'p', model: 'm', effort: 'high' });
  retryCall.resolve({ ok: true });
  await flush();
  h.calls.at(-1).resolve(list([task({
    rule: { provider: 'p', model: 'm', effort: 'high' },
    revision: 'r3',
  })]));
  await retry;
  snap = h.controller.getSnapshot();
  assert.equal(snap.tasks[0].revision, 'r3');
  assert.equal(snap.taskNotices.t1, '已保存');
});

test('默认未指定模型：取消跟随默认后不选第一个，必须显式选择；无模型禁止切换', async () => {
  const h = harness();
  await initialLoad(h, [task()], MODELS);
  let snap = h.controller.getSnapshot();
  assert.equal(snap.drafts.t1.followDefault, true);
  assert.equal(snap.drafts.t1.provider, '');
  assert.equal(snap.drafts.t1.model, '');
  assert.equal(snap.drafts.t1.dirty, false);

  h.controller.updateDraft('t1', { followDefault: false });
  snap = h.controller.getSnapshot();
  assert.equal(snap.drafts.t1.followDefault, false);
  assert.equal(snap.drafts.t1.provider, '');
  assert.equal(snap.drafts.t1.model, '');
  assert.equal(snap.drafts.t1.dirty, true);
  await h.controller.saveTask('t1');
  snap = h.controller.getSnapshot();
  assert.equal(snap.taskErrors.t1.field, 'model');
  assert.equal(snap.taskErrors.t1.message, '请选择模型。');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 0);
  h.controller.updateDraft('t1', { provider: 'p', model: 'm' });
  snap = h.controller.getSnapshot();
  assert.equal(snap.taskErrors.t1, undefined);
  assert.equal(snap.drafts.t1.provider, 'p');
  assert.equal(snap.drafts.t1.model, 'm');

  const none = harness();
  await initialLoad(none, [task()], []);
  none.controller.updateDraft('t1', { followDefault: false });
  snap = none.controller.getSnapshot();
  assert.equal(snap.drafts.t1.followDefault, true);
  assert.equal(snap.drafts.t1.provider, '');
  assert.equal(snap.drafts.t1.model, '');
  assert.equal(none.calls.filter(call => call.method === 'save').length, 0);
});

test('字段校验失败不发 RPC，修改草稿清除错误并修正不兼容的强度', async () => {
  const h = harness();
  await initialLoad(h, [task()]);
  await h.controller.saveTask('t1');
  assert.equal(h.calls.length, 1);
  assert.equal(h.controller.getSnapshot().drafts.t1.dirty, false);

  h.controller.updateDraft('t1', { followDefault: false, provider: 'p', model: 'm', effort: 'high' });
  h.controller.updateDraft('t1', { model: 'n' });
  let snap = h.controller.getSnapshot();
  assert.equal(snap.drafts.t1.effort, '');
  assert.equal(snap.drafts.t1.model, 'n');
  assert.equal(snap.drafts.t1.dirty, true);

  h.controller.updateDraft('t1', { provider: 'missing', model: 'x' });
  await h.controller.saveTask('t1');
  snap = h.controller.getSnapshot();
  assert.equal(snap.taskErrors.t1.field, 'model');
  assert.equal(snap.taskErrors.t1.message, '所选模型不可用，请重新选择。');
  assert.equal(h.calls.length, 1);

  h.controller.updateDraft('t1', { provider: 'p', model: 'm', effort: 'high' });
  snap = h.controller.getSnapshot();
  assert.equal(snap.taskErrors.t1, undefined);
  assert.equal(snap.drafts.t1.dirty, true);
});

test('不支持的任务（task.supported=false）不允许保存', async () => {
  const h = harness();
  await initialLoad(h, [task({ supported: false })]);
  h.controller.updateDraft('t1', { followDefault: false, provider: 'p', model: 'm', effort: 'high' });
  await h.controller.saveTask('t1');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 0);
  assert.equal(h.controller.getSnapshot().taskErrors.t1, undefined);
});

test('不支持任务的旧规则可清除为 rule:null，普通保存仍被阻止', async () => {
  const h = harness();
  const oldRule = { provider: 'p', model: 'm', effort: 'high' };
  await initialLoad(h, [task({ supported: false, rule: oldRule })], MODELS);
  h.controller.updateDraft('t1', { followDefault: true });
  await h.controller.saveTask('t1');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 0);

  const clearing = h.controller.clearRule('t1');
  await flush();
  const saveCall = h.calls.at(-1);
  assert.equal(saveCall.method, 'save');
  assert.deepEqual(saveCall.payload, { id: 't1', rule: null, revision: 'r1' });
  assert.equal(h.controller.getSnapshot().saving.t1, true);
  saveCall.resolve({ ok: true, value: null });
  await flush();
  const reread = h.calls.at(-1);
  assert.equal(reread.method, 'list');
  reread.resolve(list([task({ supported: false, rule: null, revision: 'r2' })], MODELS));
  await clearing;
  const snap = h.controller.getSnapshot();
  assert.equal(snap.tasks[0].rule, null);
  assert.equal(snap.drafts.t1.followDefault, true);
  assert.equal(snap.taskNotices.t1, '已保存');
  assert.equal(snap.saving.t1, undefined);
  await h.controller.clearRule('t1');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 1);
});

test('保存成功但重读失败：任务标记待刷新，重试成功后同步', async () => {
  const h = harness();
  await initialLoad(h, [task()]);
  h.controller.updateDraft('t1', { followDefault: false, provider: 'p', model: 'm', effort: 'high' });
  const saving = h.controller.saveTask('t1');
  await flush();
  h.calls.at(-1).resolve({ ok: true });
  await flush();
  const reread = h.calls.at(-1);
  assert.equal(reread.method, 'list');
  reread.resolve({ ok: false, error: { code: 'gateway/internal', message: '断开' } });
  await saving;
  let snap = h.controller.getSnapshot();
  assert.equal(snap.saving.t1, undefined);
  assert.equal(snap.stale.t1, true);
  assert.equal(snap.loadError, '断开');
  assert.equal(snap.taskErrors.t1.message, '已保存，但刷新失败：断开');
  assert.equal(snap.drafts.t1.dirty, true);

  await h.controller.saveTask('t1');
  assert.equal(h.calls.filter(call => call.method === 'save').length, 1);

  const retry = h.controller.load();
  await flush();
  h.calls.at(-1).resolve(list([task({
    rule: { provider: 'p', model: 'm', effort: 'high' },
    revision: 'r2',
  })]));
  assert.equal(await retry, 'loaded');
  snap = h.controller.getSnapshot();
  assert.equal(snap.stale.t1, undefined);
  assert.equal(snap.taskErrors.t1, undefined);
  assert.equal(snap.taskNotices.t1, '已保存');
  assert.equal(snap.drafts.t1.dirty, false);
  assert.equal(snap.tasks[0].revision, 'r2');
});

test('两个任务并发保存：后一次重读作废旧重读，最终两任务都同步', async () => {
  const h = harness();
  await initialLoad(h, [task({ id: 't1', title: '一' }), task({ id: 't2', title: '二' })]);
  h.controller.updateDraft('t1', { followDefault: false, provider: 'p', model: 'm', effort: 'high' });
  h.controller.updateDraft('t2', { followDefault: false, provider: 'p', model: 'n', effort: '' });

  const save1 = h.controller.saveTask('t1');
  const save2 = h.controller.saveTask('t2');
  await flush();
  const saveCalls = h.calls.filter(call => call.method === 'save');
  assert.equal(saveCalls.length, 2);
  assert.equal(saveCalls[0].payload.id, 't1');
  assert.equal(saveCalls[1].payload.id, 't2');
  assert.equal(h.controller.getSnapshot().saving.t1, true);
  assert.equal(h.controller.getSnapshot().saving.t2, true);

  saveCalls[0].resolve({ ok: true });
  await flush();
  const firstReread = h.calls.at(-1);
  assert.equal(firstReread.method, 'list');
  assert.equal(firstReread.id, undefined);

  saveCalls[1].resolve({ ok: true });
  await flush();
  const secondReread = h.calls.at(-1);
  assert.equal(secondReread.method, 'list');
  assert.notEqual(secondReread, firstReread);
  assert.equal(firstReread.signal.aborted, true);

  // 旧重读晚到：不能把 t1 的草稿/修订改回旧值。
  firstReread.resolve(list([
    task({ id: 't1', revision: 'r1' }),
    task({ id: 't2', revision: 'r1' }),
  ]));
  await save1;
  assert.equal(h.controller.getSnapshot().tasks[0].revision, 'r1');
  assert.equal(h.controller.getSnapshot().drafts.t1.dirty, true);
  assert.equal(h.controller.getSnapshot().saving.t1, undefined);
  assert.equal(h.controller.getSnapshot().saving.t2, true);
  assert.equal(h.controller.getSnapshot().stale.t1, true);
  h.controller.updateDraft('t1', { effort: 'low' });
  assert.equal(h.controller.getSnapshot().drafts.t1.effort, 'high');

  secondReread.resolve(list([
    task({ id: 't1', revision: 'r2', rule: { provider: 'p', model: 'm', effort: 'high' } }),
    task({ id: 't2', revision: 'r2', rule: { provider: 'p', model: 'n', effort: '' } }),
  ]));
  await save2;
  const snap = h.controller.getSnapshot();
  assert.equal(snap.saving.t1, undefined);
  assert.equal(snap.saving.t2, undefined);
  assert.equal(snap.tasks[0].revision, 'r2');
  assert.equal(snap.tasks[1].revision, 'r2');
  assert.equal(snap.drafts.t1.dirty, false);
  assert.equal(snap.drafts.t2.dirty, false);
  assert.equal(snap.taskNotices.t1, '已保存');
  assert.equal(snap.taskNotices.t2, '已保存');
  assert.equal(snap.taskErrors.t1, undefined);
  assert.equal(snap.taskErrors.t2, undefined);
});

test('dispose 中止在途请求并忽略晚到响应与监听通知', async () => {
  const h = harness();
  let notifications = 0;
  h.controller.subscribe(() => { notifications += 1; });
  const pending = h.controller.load();
  await flush();
  const call = h.calls.at(-1);
  const beforeDispose = notifications;
  h.controller.dispose();
  assert.equal(call.signal.aborted, true);
  call.resolve(list([task()]));
  assert.equal(await pending, 'superseded');
  assert.equal(notifications, beforeDispose);
  assert.equal(h.controller.getSnapshot().tasks.length, 0);
});

test('搜索实际生效模型，区分复用、继承、失效和待保存，不计全局行', async () => {
  const h = harness();
  const global = task({ id: '@global', rule: { provider: 'p', model: 'n', effort: '' } });
  await initialLoad(h, [task(), task({ id: 't2', supported: false }),
    task({ id: 't3', rule: { provider: 'p', model: 'm', effort: 'removed' } }),
    task({ id: 't4', rule: { provider: 'p', model: 'gone', effort: '' } }),
    task({ id: 't5', last: { status: 'rejected' } })], MODELS, global);
  h.controller.updateDraft('@global', { model: 'm' });
  h.controller.updateDraft('t1', { followDefault: false, provider: 'p', model: 'm' });
  const view = (filter, query = '') => I.taskView(h.controller.getSnapshot(), query, filter);
  assert.equal(view('all').total, 5);
  assert.equal(view('dirty').changed, 1);
  assert.equal(view('attention').matched, 3);
  assert.equal(view('unsupported').matched, 1);
  assert.equal(view('override').matched, 2);
  assert.equal(view('follow').inherited, 2);
  assert.equal(view('follow', '  T1  N ').rows[1].route.model, 'n');
  assert.equal(view('all', 'zzz').rows[0].task.id, '@global');
  h.controller.discard('t1');
  assert.equal(view('dirty').matched, 0);
  assert.equal(h.controller.getSnapshot().drafts['@global'].dirty, true);
  assert.equal(h.calls.length, 1);
});

test('重读发现保存已被他人覆盖时不显示成功，保留草稿并可撤销', async () => {
  const h = harness();
  await initialLoad(h, [task()]);
  h.controller.updateDraft('t1', { followDefault: false, provider: 'p', model: 'm' });
  const saving = h.controller.saveTask('t1');
  h.calls.at(-1).resolve({ ok: true });
  await flush();
  h.calls.at(-1).resolve(list([task({ revision: 'r3', rule: { provider: 'p', model: 'n', effort: '' } })]));
  await saving;
  const s = h.controller.getSnapshot();
  assert.equal(s.taskNotices.t1, undefined);
  assert.match(s.taskErrors.t1.message, /更改/);
  assert.equal(s.drafts.t1.model, 'm');
  h.controller.discard('t1');
  assert.equal(h.controller.getSnapshot().drafts.t1.model, 'n');
  assert.equal(I.isConflictError({ code: 'failed', message: '无法读取或保存设置，请刷新后重试' }), false);
});

test('保存另一行触发的回读不能替旧草稿确认新版本，明确刷新后才能重试', { timeout: 1500 }, async () => {
  const h = harness();
  await initialLoad(h, [task(), task({ id: 't2' })]);
  for (const id of ['t1', 't2']) h.controller.updateDraft(id, { followDefault: false, provider: 'p', model: 'm' });
  const saving = h.controller.saveTask('t2');
  h.calls.at(-1).resolve({ ok: true });
  await flush();
  const changed = [task({ revision: 'r2', rule: { provider: 'p', model: 'n' } }),
    task({ id: 't2', revision: 'r2', rule: { provider: 'p', model: 'm' } })];
  h.calls.at(-1).resolve(list(changed));
  await saving;
  assert.equal(h.controller.getSnapshot().conflict.t1, true);
  assert.equal(h.controller.getSnapshot().drafts.t1.model, 'm');
  await h.controller.saveTask('t1');
  assert.equal(h.calls.length, 3);
  await initialLoad(h, [changed[0], { ...changed[1], revision: 'r3', rule: null }]);
  assert.equal(h.controller.getSnapshot().taskNotices.t2, undefined);
  assert.equal(h.controller.getSnapshot().conflict.t1, undefined);
  assert.equal(h.controller.getSnapshot().drafts.t1.model, 'm');
});

test('同名模型的草稿明确预览供应商、推理强度和全局影响', () => {
  for (const id of ['t1', '@global']) {
    const row = I.TaskRow({ task: task({ id }), inherited: 5, models: [...MODELS, { ...MODELS[0], provider: 'other' }],
      draft: { followDefault: false, provider: 'other', model: 'm', effort: 'high', dirty: true } });
    assert.match(textOf(row), /草稿：other \/ m · 推理强度 high/);
    if (id === '@global') assert.match(textOf(row), /影响 5 个/);
  }
});
