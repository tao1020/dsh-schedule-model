window.__ModuleLoader__.load({
  id: 'dsh-schedule-model',
  factory(require) {
    'use strict';

    const React = require('react');
    const h = React.createElement;
    const { useEffect, useId, useRef, useState } = React;

    const RPC_CHANNEL = '/dsh-schedule-model';
    const RFC_TIMEOUT_MS = 30000;
    const SECTION_ID = 'schedule-model';
    const SECTION_LABEL = '定时任务模型';
    const GLOBAL_ID = '@global';
    const GLOBAL_TITLE = '全局默认';
    const UNSUPPORTED_HINT = '该任务不支持单独配置模型；如需按任务选择模型，请改为每次新建会话。';
    const NO_MODELS_HINT = '未获取到可用模型。已保存的指定模型不会自动改为默认，请刷新或手动恢复默认。';

    const TASK_STATUS = { active: '启用', paused: '暂停', ended: '已结束' };
    const RUN_STATUS = { applied: '已选择', rejected: '已阻止' };

    const EMPTY_STATE = {
      loading: false,
      loaded: false,
      loadError: null,
      tasks: [],
      models: [],
      catalogFailures: 0,
      drafts: {},
      saving: {},
      stale: {},
      conflict: {},
      taskErrors: {},
      taskNotices: {},
    };

    function normalizeEffort(value) {
      return typeof value === 'string' ? value : '';
    }

    function normalizeRule(rule) {
      if (rule === null || rule === undefined) return null;
      if (typeof rule !== 'object') return null;
      if (typeof rule.provider !== 'string' || typeof rule.model !== 'string') return null;
      return { provider: rule.provider, model: rule.model, effort: normalizeEffort(rule.effort) };
    }

    function normalizeLast(last) {
      if (last === null || last === undefined) return null;
      if (typeof last !== 'object') return null;
      return {
        provider: typeof last.provider === 'string' ? last.provider : '',
        model: typeof last.model === 'string' ? last.model : '',
        effort: normalizeEffort(last.effort),
        status: typeof last.status === 'string' ? last.status : '',
        at: typeof last.at === 'string' ? last.at : '',
      };
    }

    function normalizeTask(task, fallbackTitle) {
      if (task === null || typeof task !== 'object' || typeof task.id !== 'string' || task.id === '') return null;
      const isGlobal = task.id === GLOBAL_ID;
      return {
        id: task.id,
        title: typeof task.title === 'string' && task.title !== ''
          ? task.title : (fallbackTitle || (isGlobal ? GLOBAL_TITLE : task.id)),
        status: typeof task.status === 'string' ? task.status : (isGlobal ? 'active' : ''),
        rule: normalizeRule(task.rule),
        last: normalizeLast(task.last),
        revision: typeof task.revision === 'string' ? task.revision : String(task.revision ?? ''),
        supported: isGlobal ? true : (typeof task.supported === 'boolean'
          ? task.supported
          : task.target !== null && typeof task.target === 'object' && task.target.kind === 'new'),
      };
    }

    function normalizeList(value) {
      if (value === null || typeof value !== 'object') throw new Error('返回数据格式无效');
      if (!Array.isArray(value.tasks) || !Array.isArray(value.models)) throw new Error('返回数据缺少 tasks 或 models');
      const tasks = [];
      if (value.global !== null && typeof value.global === 'object') {
        const globalRow = normalizeTask(value.global, GLOBAL_TITLE);
        if (globalRow !== null) {
          tasks.push({
            ...globalRow,
            id: GLOBAL_ID,
            title: globalRow.title === GLOBAL_ID ? GLOBAL_TITLE : globalRow.title,
          });
        }
      }
      const seen = new Set(tasks.map(task => task.id));
      for (const task of value.tasks) {
        const normalized = normalizeTask(task);
        if (normalized !== null && !seen.has(normalized.id)) {
          seen.add(normalized.id);
          tasks.push(normalized);
        }
      }
      const models = [];
      for (const model of value.models) {
        if (model === null || typeof model !== 'object'
          || typeof model.provider !== 'string' || typeof model.model !== 'string') continue;
        models.push({
          provider: model.provider,
          model: model.model,
          efforts: Array.isArray(model.efforts) ? model.efforts.filter(effort => typeof effort === 'string') : [],
        });
      }
      return { tasks, models, catalogFailures: Number.isSafeInteger(value.catalogFailures) ? value.catalogFailures : 0 };
    }

    function findModel(models, provider, model) {
      return models.find(item => item.provider === provider && item.model === model);
    }

    function draftFromRule(rule, models) {
      const normalized = normalizeRule(rule);
      if (normalized === null) {
        return {
          followDefault: true,
          provider: '',
          model: '',
          effort: '',
          dirty: false,
        };
      }
      return {
        followDefault: false,
        provider: normalized.provider,
        model: normalized.model,
        effort: normalized.effort,
        dirty: false,
      };
    }

    function draftMatchesRule(draft, rule) {
      const normalized = normalizeRule(rule);
      if (normalized === null) return draft.followDefault === true;
      if (draft.followDefault) return false;
      return draft.provider === normalized.provider
        && draft.model === normalized.model
        && normalizeEffort(draft.effort) === normalized.effort;
    }

    function sameRule(a, b) {
      const left = normalizeRule(a);
      const right = normalizeRule(b);
      if (left === null || right === null) return left === right;
      return left.provider === right.provider && left.model === right.model && left.effort === right.effort;
    }

    function validateDraft(draft, task, models) {
      if (draft.followDefault) return { rule: null };
      const provider = draft.provider;
      const model = draft.model;
      if (!provider || !model) return { error: { message: '请选择模型。', field: 'model' } };
      const entry = findModel(models, provider, model);
      const existing = normalizeRule(task.rule);
      const existingMatches = existing !== null && existing.provider === provider && existing.model === model;
      if (entry === undefined && !existingMatches) {
        return { error: { message: '所选模型不可用，请重新选择。', field: 'model' } };
      }
      const effort = normalizeEffort(draft.effort);
      if (effort !== '') {
        const allowed = entry !== undefined
          ? entry.efforts.includes(effort)
          : existingMatches && existing.effort === effort;
        if (!allowed) return { error: { message: '所选推理强度不可用，请重新选择。', field: 'effort' } };
      }
      return { rule: { provider, model, effort } };
    }

    function describeRpcError(error) {
      if (error === null || error === undefined) return '未知错误';
      if (typeof error === 'string') return error || '未知错误';
      if (error.name === 'TimeoutError') return '请求超时（30 秒）';
      if (error.name === 'AbortError') return '请求已取消';
      if (typeof error.message === 'string' && error.message.trim() !== '') return error.message.trim();
      if (typeof error.code === 'string' && error.code.trim() !== '') return error.code.trim();
      return '未知错误';
    }

    function isConflictError(error) {
      if (error === null || typeof error !== 'object') return false;
      const code = typeof error.code === 'string' ? error.code.toLowerCase() : '';
      const message = typeof error.message === 'string' ? error.message : '';
      return code.includes('conflict') || code.includes('revision') || code.includes('stale')
        || message.includes('已变更') || message.includes('冲突');
    }

    function formatSaveError(error) {
      const message = describeRpcError(error);
      if (isConflictError(error)) {
        return message.includes('刷新') ? `保存冲突：${message}` : `保存冲突：${message}，请刷新后重试`;
      }
      return `保存失败：${message}`;
    }

    function formatTaskStatus(status) {
      return TASK_STATUS[status] || status || '未知';
    }

    function formatRunStatus(status) {
      return RUN_STATUS[status] || status || '未知';
    }

    function formatEffort(effort) {
      const normalized = normalizeEffort(effort);
      return normalized === '' ? '跟随默认' : normalized;
    }

    function formatRule(rule) {
      const normalized = normalizeRule(rule);
      if (normalized === null) return '跟随默认';
      return `${normalized.provider} / ${normalized.model} · 推理强度 ${formatEffort(normalized.effort)}`;
    }

    // Always preview the persisted route. An unsaved global draft is never effective.
    function taskView(state, search, filter) {
      const global = state.tasks.find(task => task.id === GLOBAL_ID)?.rule ?? null;
      const words = search.trim().toLowerCase().split(/\s+/);
      let total = 0, inherited = 0, changed = 0, attention = 0, matched = 0;
      const rows = [];
      for (const task of state.tasks) {
        const isGlobal = task.id === GLOBAL_ID;
        const follows = !isGlobal && task.supported && !task.rule;
        const route = task.supported ? task.rule ?? global : null;
        const source = !task.supported ? '复用会话' : !route ? 'DSH 默认' : follows ? '继承全局' : isGlobal ? '全局指定' : '单独指定';
        const entry = route && findModel(state.models, route.provider, route.model);
        let warning = '';
        if (route && !entry) warning = '目录中未找到已设模型，请刷新核对';
        else if (route?.effort && !entry.efforts.includes(route.effort)) warning = '已设推理强度不在可用列表中';
        else if (!task.supported && task.rule) warning = '旧规则已停用，可清除';
        const dirty = !!state.drafts[task.id]?.dirty;
        const needsReview = warning || task.last?.status === 'rejected' || state.taskErrors[task.id] || state.conflict[task.id];
        if (!isGlobal) {
          total++;
          if (follows) inherited++;
          if (dirty) changed++;
          if (needsReview) attention++;
          if ((filter === 'override' && !(task.supported && task.rule)) || (filter === 'follow' && !follows)
            || (filter === 'attention' && !needsReview) || (filter === 'dirty' && !dirty)
            || (filter === 'unsupported' && task.supported)) continue;
          const text = [task.title, task.id, route?.model, route?.provider, route?.effort].join(' ').toLowerCase();
          if (!words.every(word => text.includes(word))) continue;
          matched++;
        }
        rows.push({ task, source, route, warning });
      }
      return { rows, total, inherited, changed, attention, matched };
    }

    function formatDateTime(value) {
      if (typeof value !== 'string' || value.trim() === '') return '时间未知';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return value;
      try {
        return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' }).format(date);
      } catch (_error) {
        return value;
      }
    }

    function callWithTimeout(rpc, method, payload, localSignal) {
      const signal = AbortSignal.any([localSignal, AbortSignal.timeout(RFC_TIMEOUT_MS)]);
      return rpc(method, payload, signal);
    }

    function createController(rpc) {
      let state = EMPTY_STATE;
      const listeners = new Set();
      const pendingReset = new Map();
      const saveTokens = new Map();
      const saveAborts = new Map();
      let disposed = false;
      let loadSeq = 0;
      let loadAbort = null;
      let saveSeq = 0;

      const emit = () => {
        for (const listener of [...listeners]) listener(state);
      };
      const setState = (updater) => {
        if (disposed) return;
        state = typeof updater === 'function' ? updater(state) : { ...state, ...updater };
        emit();
      };
      const clearTaskStatus = (s, id) => {
        const taskErrors = { ...s.taskErrors };
        const taskNotices = { ...s.taskNotices };
        delete taskErrors[id];
        delete taskNotices[id];
        return { taskErrors, taskNotices };
      };

      const failLoad = (seq, message) => {
        if (disposed || seq !== loadSeq) return;
        setState((s) => {
          const stale = { ...s.stale };
          const taskErrors = { ...s.taskErrors };
          const taskNotices = { ...s.taskNotices };
          for (const id of pendingReset.keys()) {
            if (!s.tasks.some(task => task.id === id)) continue;
            stale[id] = true;
            taskErrors[id] = { message: `已保存，但刷新失败：${message}`, field: null };
            delete taskNotices[id];
          }
          return { ...s, loading: false, loadError: message, stale, taskErrors, taskNotices };
        });
      };

      const applyLoaded = (data, automatic) => {
        const resetIds = new Set(pendingReset.keys());
        setState((s) => {
          const nextIds = new Set(data.tasks.map(task => task.id));
          const previousTasks = new Map(s.tasks.map(task => [task.id, task]));
          const drafts = {};
          const saving = { ...s.saving };
          const stale = { ...s.stale };
          const taskErrors = { ...s.taskErrors };
          const taskNotices = { ...s.taskNotices };
          const conflict = { ...s.conflict };
          for (const task of data.tasks) {
            const existing = s.drafts[task.id];
            const reset = resetIds.has(task.id);
            const superseded = reset && !sameRule(task.rule, pendingReset.get(task.id));
            if ((reset && !superseded) || existing === undefined || (!existing.dirty && !s.saving[task.id])) {
              drafts[task.id] = draftFromRule(task.rule, data.models);
            } else {
              drafts[task.id] = { ...existing, dirty: !draftMatchesRule(existing, task.rule) };
            }
            if (reset) {
              delete stale[task.id];
              delete conflict[task.id];
              delete taskErrors[task.id];
              if (superseded) {
                delete taskNotices[task.id];
                taskErrors[task.id] = { message: '保存后设置又被更改，已保留草稿。请核对当前设置后再保存。', field: null };
              } else taskNotices[task.id] = '已保存';
            }
            const previous = previousTasks.get(task.id);
            const existingError = taskErrors[task.id];
            if (!reset && previous !== undefined) {
              const changed = previous.revision !== task.revision;
              if (changed) delete taskNotices[task.id];
              // A reread after saving a different row is not approval to rebase this draft.
              if (changed && drafts[task.id].dirty && (automatic || !conflict[task.id])) {
                conflict[task.id] = true;
                taskErrors[task.id] = { message: '保存冲突：设置已在别处修改。请核对当前设置，再点刷新或撤销修改。', field: null };
              } else if (!drafts[task.id].dirty || (!automatic && conflict[task.id])) {
                delete conflict[task.id];
                if (existingError?.field === null && existingError.message.startsWith('保存冲突')) delete taskErrors[task.id];
              }
            }
          }
          for (const id of Object.keys(saving)) if (!nextIds.has(id)) delete saving[id];
          for (const id of Object.keys(stale)) if (!nextIds.has(id)) delete stale[id];
          for (const id of Object.keys(conflict)) if (!nextIds.has(id)) delete conflict[id];
          for (const id of Object.keys(taskErrors)) if (!nextIds.has(id)) delete taskErrors[id];
          for (const id of Object.keys(taskNotices)) if (!nextIds.has(id)) delete taskNotices[id];
          return {
            ...s,
            loading: false,
            loaded: true,
            loadError: null,
            tasks: data.tasks,
            models: data.models,
            catalogFailures: data.catalogFailures,
            drafts,
            saving,
            stale,
            conflict,
            taskErrors,
            taskNotices,
          };
        });
        for (const id of resetIds) pendingReset.delete(id);
      };

      async function load(automatic = false) {
        if (disposed) return 'disposed';
        if (loadAbort !== null) loadAbort.abort();
        const local = new AbortController();
        loadAbort = local;
        const seq = ++loadSeq;
        setState({ loading: true, loadError: null });
        let result;
        try {
          result = await callWithTimeout(rpc, 'list', {}, local.signal);
        } catch (error) {
          if (disposed || seq !== loadSeq) return 'superseded';
          failLoad(seq, describeRpcError(error));
          return 'failed';
        }
        if (disposed || seq !== loadSeq) return 'superseded';
        if (result === null || typeof result !== 'object' || result.ok !== true) {
          failLoad(seq, describeRpcError(result ? result.error : null));
          return 'failed';
        }
        let data;
        try {
          data = normalizeList(result.value);
        } catch (error) {
          failLoad(seq, describeRpcError(error));
          return 'failed';
        }
        applyLoaded(data, automatic);
        return 'loaded';
      }

      function updateDraft(id, patch) {
        if (disposed) return;
        setState((s) => {
          const task = s.tasks.find(item => item.id === id);
          const current = s.drafts[id];
          if (task === undefined || current === undefined || s.saving[id] || s.stale[id]) return s;
          if (current.followDefault && patch.followDefault === false && s.models.length === 0) return s;
          const next = { ...current, ...patch };
          if (next.followDefault) {
            next.provider = '';
            next.model = '';
            next.effort = '';
          }
          if ('provider' in patch || 'model' in patch) {
            const entry = findModel(s.models, next.provider, next.model);
            if (next.effort !== '' && !(entry !== undefined && entry.efforts.includes(next.effort))) next.effort = '';
          }
          next.dirty = !draftMatchesRule(next, task.rule);
          return { ...s, drafts: { ...s.drafts, [id]: next }, ...clearTaskStatus(s, id) };
        });
      }

      function discard(id) {
        const task = state.tasks.find(item => item.id === id);
        if (!task || state.saving[id] || state.stale[id]) return;
        setState(s => {
          const conflict = { ...s.conflict };
          delete conflict[id];
          return { ...s, conflict, drafts: { ...s.drafts, [id]: draftFromRule(task.rule, s.models) }, ...clearTaskStatus(s, id) };
        });
      }

      const setTaskError = (id, error) => {
        setState((s) => ({
          ...s,
          taskErrors: { ...s.taskErrors, [id]: error },
          taskNotices: { ...s.taskNotices },
        }));
      };

      const finishSave = (id, token) => {
        if (saveTokens.get(id) !== token) return;
        saveTokens.delete(id);
        saveAborts.delete(id);
        setState((s) => {
          const saving = { ...s.saving };
          delete saving[id];
          // A second save may have superseded our read. Keep the first row locked
          // until the newer response arrives; otherwise it can erase a new edit.
          const stale = pendingReset.has(id) ? { ...s.stale, [id]: true } : s.stale;
          return { ...s, saving, stale };
        });
      };

      async function submitRule(id, rule) {
        if (disposed) return;
        const snapshot = state;
        const task = snapshot.tasks.find(item => item.id === id);
        if (task === undefined || snapshot.saving[id] || snapshot.stale[id] || snapshot.conflict[id]) return;
        if (!task.supported && rule !== null) return;
        if (sameRule(rule, task.rule)) return;
        const token = ++saveSeq;
        const local = new AbortController();
        saveTokens.set(id, token);
        saveAborts.set(id, local);
        setState((s) => ({
          ...s,
          saving: { ...s.saving, [id]: true },
          ...clearTaskStatus(s, id),
        }));
        let result;
        try {
          result = await callWithTimeout(rpc, 'save', {
            id,
            rule,
            revision: task.revision,
          }, local.signal);
        } catch (error) {
          if (disposed || saveTokens.get(id) !== token) return;
          setTaskError(id, { message: `保存失败：${describeRpcError(error)}`, field: null });
          finishSave(id, token);
          return;
        }
        if (disposed || saveTokens.get(id) !== token) return;
        if (result === null || typeof result !== 'object' || result.ok !== true) {
          const error = result && result.error !== undefined ? result.error : null;
          const conflict = isConflictError(error);
          setState((s) => ({
            ...s,
            taskErrors: { ...s.taskErrors, [id]: { message: formatSaveError(error), field: null } },
            conflict: conflict ? { ...s.conflict, [id]: true } : s.conflict,
          }));
          finishSave(id, token);
          return;
        }
        // save() returns void: keep this task locked and re-read the authoritative
        // revision/rule before releasing it. Other tasks keep their own locks.
        pendingReset.set(id, rule);
        await load(true);
        finishSave(id, token);
      }

      async function saveTask(id) {
        if (disposed) return;
        const snapshot = state;
        const task = snapshot.tasks.find(item => item.id === id);
        const draft = snapshot.drafts[id];
        if (task === undefined || draft === undefined || !task.supported
          || snapshot.saving[id] || snapshot.stale[id] || snapshot.conflict[id]) return;
        const checked = validateDraft(draft, task, snapshot.models);
        if (checked.error !== undefined) {
          setTaskError(id, checked.error);
          return;
        }
        if (sameRule(checked.rule, task.rule)) {
          setState((s) => ({
            ...s,
            drafts: { ...s.drafts, [id]: { ...s.drafts[id], dirty: false } },
            ...clearTaskStatus(s, id),
          }));
          return;
        }
        await submitRule(id, checked.rule);
      }

      async function clearRule(id) {
        if (disposed) return;
        const snapshot = state;
        const task = snapshot.tasks.find(item => item.id === id);
        if (task === undefined || task.rule === null
          || snapshot.saving[id] || snapshot.stale[id] || snapshot.conflict[id]) return;
        await submitRule(id, null);
      }

      return {
        getSnapshot: () => state,
        subscribe(listener) {
          if (disposed) return () => {};
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        load,
        updateDraft,
        discard,
        saveTask,
        clearRule,
        dispose() {
          if (disposed) return;
          disposed = true;
          loadSeq += 1;
          if (loadAbort !== null) loadAbort.abort();
          for (const controller of saveAborts.values()) controller.abort();
          saveAborts.clear();
          saveTokens.clear();
          listeners.clear();
        },
      };
    }

    function pairKey(provider, model) {
      return `${provider}\u001f${model}`;
    }

    function parsePairKey(value) {
      const index = value.indexOf('\u001f');
      if (index < 0) return null;
      return { provider: value.slice(0, index), model: value.slice(index + 1) };
    }

    const STYLES = `
.dsh-sm-section { display: flex; flex-direction: column; gap: 12px; width: 100%; max-width: 640px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.5; }
.dsh-sm-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.dsh-sm-copy { min-width: 0; }
.dsh-sm-title { margin: 0; font-size: 15px; line-height: 22px; font-weight: 500; }
.dsh-sm-intro { margin: 2px 0 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: break-word; }
.dsh-sm-list { display: flex; flex-direction: column; gap: 6px; }
.dsh-sm-section { container-type: inline-size; }
.dsh-sm-tools { display: grid; grid-template-columns: minmax(0, 1fr) minmax(118px, auto) auto; gap: 6px; }
.dsh-sm-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; grid-column: 1 / -1; white-space: normal; overflow-wrap: anywhere; }
.dsh-sm-actions:not(:empty) { margin-top: 4px; }
.dsh-sm-warning { color: var(--dsw-alias-state-error-primary); font-size: 12px; }
.dsh-sm-row { position: relative; display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1.2fr) minmax(0, 0.75fr) auto auto; align-items: center; column-gap: 6px; row-gap: 0; min-height: 44px; box-sizing: border-box; padding: 5px 8px; margin: 0; border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-settings-card-fill); white-space: nowrap; min-width: 0; }
.dsh-sm-row-unsupported { grid-template-columns: minmax(0, 1fr) auto auto; }
.dsh-sm-row-unsupported.dsh-sm-row-clearable { grid-template-columns: minmax(0, 1fr) auto auto auto; }
.dsh-sm-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dsh-sm-note { min-width: 0; max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.dsh-sm-select { font: inherit; font-size: 12px; line-height: 18px; height: 32px; min-width: 0; width: 100%; box-sizing: border-box; padding: 3px 6px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.dsh-sm-select:disabled { opacity: 0.55; cursor: not-allowed; }
.dsh-sm-save, .dsh-sm-secondary { box-sizing: border-box; font: inherit; font-size: 12px; line-height: 18px; height: 32px; padding: 0 8px; border-radius: var(--dsw-radius-md); cursor: pointer; white-space: nowrap; }
.dsh-sm-save { border: none; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.dsh-sm-save:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.dsh-sm-secondary { border: 0.5px solid var(--dsw-alias-border-l3); background: transparent; color: var(--dsw-alias-label-primary); }
.dsh-sm-secondary:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-sm-save:disabled, .dsh-sm-secondary:disabled { opacity: 0.55; cursor: not-allowed; }
.dsh-sm-select:focus-visible, .dsh-sm-save:focus-visible, .dsh-sm-secondary:focus-visible, .dsh-sm-summary:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.dsh-sm-select[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }
.dsh-sm-details { position: relative; justify-self: end; }
.dsh-sm-summary { list-style: none; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; height: 32px; min-width: 34px; box-sizing: border-box; padding: 0 6px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; user-select: none; white-space: nowrap; }
.dsh-sm-summary::-webkit-details-marker { display: none; }
.dsh-sm-summary:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-sm-record { position: absolute; right: 0; top: calc(100% + 4px); z-index: 20; width: 280px; max-width: min(320px, calc(100vw - 80px)); box-sizing: border-box; padding: 8px 10px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; white-space: normal; overflow-wrap: anywhere; display: flex; flex-direction: column; gap: 4px; text-align: left; }
.dsh-sm-record-line { display: block; }
.dsh-sm-record-label { color: var(--dsw-alias-label-tertiary); }
.dsh-sm-status { grid-column: 1 / -1; margin: 0; font-size: 11px; line-height: 16px; white-space: normal; overflow-wrap: anywhere; }
.dsh-sm-status:empty { height: 0; overflow: hidden; }
.dsh-sm-status.dsh-sm-error { color: var(--dsw-alias-state-error-primary); }
.dsh-sm-status.dsh-sm-notice { color: var(--dsw-alias-state-success-primary); }
.dsh-sm-alert { margin: 0; padding: 6px 8px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dsh-sm-hint, .dsh-sm-muted { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dsh-sm-sr { position: absolute; clip-path: inset(50%); overflow: hidden; width: 1px; height: 1px; margin: -1px; padding: 0; border: 0; white-space: nowrap; }
@container (max-width: 500px) {
  .dsh-sm-list .dsh-sm-row { grid-template-columns: minmax(0, 1fr) minmax(80px, .65fr) auto auto; row-gap: 4px; }
  .dsh-sm-name { grid-column: 1 / -1; white-space: normal; overflow-wrap: anywhere; }
  .dsh-sm-list .dsh-sm-row-unsupported { grid-template-columns: minmax(0, 1fr) auto auto; }
  .dsh-sm-row .dsh-sm-record { max-width: calc(100cqi - 20px); }
}
@container (max-width: 340px) {
  .dsh-sm-list .dsh-sm-row, .dsh-sm-tools { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .dsh-sm-tools input, .dsh-sm-note { grid-column: 1 / -1; }
  .dsh-sm-details { grid-column: -2; }
}
@media (pointer: coarse) {
  .dsh-sm-select, .dsh-sm-save, .dsh-sm-secondary, .dsh-sm-summary { min-height: 44px; height: 44px; }
  .dsh-sm-save, .dsh-sm-secondary, .dsh-sm-summary { min-width: 44px; }
  .dsh-sm-row { padding-block: 4px; }
}
`;

    function TaskRow({ task, draft, models, source, route, warning, inherited, saving, stale, conflict, error, notice, onDraft, onDiscard, onSave, onClearRule }) {
      const reactId = useId();
      const fieldId = (name) => `${reactId}-${name}`;
      const headingId = fieldId('title');
      const modelId = fieldId('model');
      const effortId = fieldId('effort');
      const statusId = fieldId('status');
      const isGlobal = task.id === GLOBAL_ID;
      const followLabel = isGlobal ? '跟随 DSH 默认' : '跟随全局';
      const locked = saving || stale;
      const modelDisabled = locked || draft.followDefault;

      const modelOptions = [...models];
      const hasDraftModel = modelOptions.some(item => item.provider === draft.provider && item.model === draft.model);
      if (!hasDraftModel && (draft.provider !== '' || draft.model !== '') && !draft.followDefault) {
        modelOptions.push({ provider: draft.provider || '未知', model: draft.model || '未选择', efforts: [] });
      }
      const grouped = new Map();
      for (const item of modelOptions) {
        if (!grouped.has(item.provider)) grouped.set(item.provider, []);
        grouped.get(item.provider).push(item);
      }
      const selectedEntry = findModel(models, draft.provider, draft.model);
      const effortOptions = selectedEntry !== undefined ? [...selectedEntry.efforts] : [];
      if (draft.effort !== '' && !effortOptions.includes(draft.effort)) effortOptions.push(draft.effort);
      const modelValue = !draft.followDefault && draft.provider !== '' && draft.model !== ''
        ? pairKey(draft.provider, draft.model) : '';
      const conflictText = conflict === true ? '保存冲突：请先刷新以获取最新版本，当前草稿已保留。' : '';
      const statusText = error !== undefined && error !== null
        ? error.message : (conflictText || notice || '');
      const statusClass = error !== undefined && error !== null
        ? 'dsh-sm-status dsh-sm-error'
        : (conflict === true ? 'dsh-sm-status dsh-sm-error' : 'dsh-sm-status dsh-sm-notice');
      const modelInvalid = error !== undefined && error !== null && error.field === 'model';
      const effortInvalid = error !== undefined && error !== null && error.field === 'effort';
      const currentRuleText = task.rule === null ? followLabel : formatRule(task.rule);
      const lastText = task.last === null
        ? '暂无记录'
        : `${task.last.provider} / ${task.last.model} · 推理强度 ${formatEffort(task.last.effort)} · 状态 ${formatRunStatus(task.last.status)} · ${formatDateTime(task.last.at)}`;
      const effective = route ? `${source}：${formatRule(route)}` : source;
      const recordTitle = `当前：${currentRuleText} · ${effective || ''} · 最近指定模型记录：${lastText}`;
      const lastContent = task.last === null ? '暂无记录' : [
        `${task.last.provider} / ${task.last.model} · 推理强度 ${formatEffort(task.last.effort)} · 状态 ${formatRunStatus(task.last.status)} · `,
        h('time', { key: 'at', dateTime: task.last.at }, formatDateTime(task.last.at)),
      ];

      const changeModel = (event) => {
        const value = event.target.value;
        if (value === '') {
          onDraft({ followDefault: true, provider: '', model: '', effort: '' });
          return;
        }
        const parsed = parsePairKey(value);
        if (parsed !== null) onDraft({ followDefault: false, provider: parsed.provider, model: parsed.model });
      };

      const nameNode = h('span', {
        key: 'name',
        id: headingId,
        className: 'dsh-sm-name',
        title: task.title,
      }, task.title);
      const recordNode = h('details', { key: 'record', className: 'dsh-sm-details' }, [
        h('summary', {
          key: 'summary',
          className: 'dsh-sm-summary',
          title: recordTitle,
          'aria-label': `查看${task.title}的模型与状态记录`,
        }, '记录'),
        h('div', { key: 'body', className: 'dsh-sm-record' }, [
          h('span', { key: 'current', className: 'dsh-sm-record-line' }, `当前：${currentRuleText}`),
          !isGlobal && h('span', { key: 'id' }, `任务 ID：${task.id}`),
          effective && h('span', { key: 'effective' }, `生效设置：${effective}`),
          h('span', { key: 'task-status', className: 'dsh-sm-record-line' }, `任务状态：${formatTaskStatus(task.status)}`),
          h('span', { key: 'last', className: 'dsh-sm-record-line' }, [
            h('span', { key: 'label', className: 'dsh-sm-record-label' }, '最近指定模型记录'),
            '：',
            lastContent,
          ]),
          task.supported ? null : h('span', { key: 'unsupported', className: 'dsh-sm-record-line' }, UNSUPPORTED_HINT),
        ]),
      ]);
      const statusNode = h('p', {
        key: 'status',
        id: statusId,
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
        className: statusClass,
      }, statusText);
      const actions = h('div', { key: 'actions', className: 'dsh-sm-actions' }, [
        warning && h('span', { key: 'warning', className: 'dsh-sm-warning' }, warning),
        draft.dirty && h('span', { key: 'preview', className: 'dsh-sm-muted' },
          `草稿：${draft.followDefault ? followLabel : formatRule(draft)} · `,
          isGlobal ? `保存将影响 ${inherited} 个跟随全局的任务` : `未保存 · 当前${effective || currentRuleText}`),
        draft.dirty && h('button', { key: 'discard', type: 'button', className: 'dsh-sm-secondary',
          disabled: !!locked, onClick: onDiscard }, '撤销修改'),
      ]);

      if (!task.supported) {
        const items = [
          nameNode,
          h('span', { key: 'note', className: 'dsh-sm-note', title: UNSUPPORTED_HINT }, '需每次新建会话'),
          task.rule !== null ? h('button', {
            key: 'clear',
            type: 'submit',
            className: 'dsh-sm-secondary',
            disabled: locked || conflict === true,
          }, saving ? '清除中…' : '清除旧规则') : null,
          recordNode,
          actions,
          statusNode,
        ];
        if (task.rule !== null) {
          return h('form', {
            key: 'row',
            className: 'dsh-sm-row dsh-sm-row-unsupported dsh-sm-row-clearable',
            'aria-labelledby': headingId,
            onSubmit: (event) => { event.preventDefault(); onClearRule(); },
          }, items);
        }
        return h('div', {
          key: 'row',
          className: 'dsh-sm-row dsh-sm-row-unsupported',
          role: 'group',
          'aria-labelledby': headingId,
        }, items);
      }

      return h('form', {
        key: 'row',
        className: 'dsh-sm-row',
        'aria-labelledby': headingId,
        onSubmit: (event) => { event.preventDefault(); onSave(); },
      }, [
        nameNode,
        h('label', { key: 'model-label', className: 'dsh-sm-sr', htmlFor: modelId }, '模型'),
        h('select', {
          key: 'model',
          id: modelId,
          name: 'model',
          className: 'dsh-sm-select',
          value: modelValue,
          disabled: locked || modelOptions.length === 0,
          'aria-invalid': modelInvalid ? 'true' : undefined,
          'aria-describedby': modelInvalid ? statusId : undefined,
          onChange: changeModel,
        }, [
          h('option', { key: 'follow', value: '' }, followLabel),
          ...[...grouped.entries()].map(([provider, entries]) => h('optgroup', {
            key: provider,
            label: provider,
          }, entries.map(item => h('option', {
            key: pairKey(item.provider, item.model),
            value: pairKey(item.provider, item.model),
          }, item.model)))),
        ]),
        h('label', { key: 'effort-label', className: 'dsh-sm-sr', htmlFor: effortId }, '推理强度'),
        h('select', {
          key: 'effort',
          id: effortId,
          name: 'effort',
          className: 'dsh-sm-select',
          value: draft.followDefault ? '' : draft.effort,
          disabled: modelDisabled || !effortOptions.length,
          'aria-invalid': effortInvalid ? 'true' : undefined,
          'aria-describedby': effortInvalid ? statusId : undefined,
          onChange: (event) => { onDraft({ effort: event.target.value }); },
        }, [
          h('option', { key: 'default', value: '' }, '跟随默认'),
          ...effortOptions.map(effort => h('option', { key: effort, value: effort }, effort)),
        ]),
        h('button', {
          key: 'save',
          type: 'submit',
          className: 'dsh-sm-save',
          disabled: locked || conflict === true || !draft.dirty,
        }, saving ? '保存中…' : '保存'),
        recordNode,
        actions,
        statusNode,
      ]);
    }

    function ScheduleModelSection({ rpc }) {
      const [state, setState] = useState(EMPTY_STATE);
      const [search, setSearch] = useState('');
      const [filter, setFilter] = useState('all');
      const controllerRef = useRef(null);
      const headingId = useId();

      useEffect(() => {
        const controller = createController(rpc);
        controllerRef.current = controller;
        const unsubscribe = controller.subscribe(setState);
        setState(controller.getSnapshot());
        void controller.load();
        return () => {
          unsubscribe();
          controller.dispose();
          if (controllerRef.current === controller) controllerRef.current = null;
        };
      }, [rpc]);

      const view = taskView(state, search, filter);
      const tasks = view.rows.map(({ task, source, route, warning }) => h(TaskRow, {
        key: task.id,
        task, source, route, warning, inherited: view.inherited,
        draft: state.drafts[task.id] || draftFromRule(task.rule, state.models),
        models: state.models,
        saving: state.saving[task.id] === true,
        stale: state.stale[task.id] === true,
        conflict: state.conflict[task.id] === true,
        error: state.taskErrors[task.id],
        notice: state.taskNotices[task.id],
        onDraft: (patch) => { controllerRef.current?.updateDraft(task.id, patch); },
        onDiscard: () => controllerRef.current?.discard(task.id),
        onSave: () => { void controllerRef.current?.saveTask(task.id); },
        onClearRule: () => { void controllerRef.current?.clearRule(task.id); },
      }));

      return h('section', { className: 'dsh-sm-section', 'aria-labelledby': headingId }, [
        h('style', { key: 'styles' }, STYLES),
        h('div', { key: 'head', className: 'dsh-sm-head' }, [
          h('div', { key: 'copy' }, [
            h('h2', { key: 'title', id: headingId, className: 'dsh-sm-title' }, SECTION_LABEL),
            h('p', { key: 'intro', className: 'dsh-sm-intro' }, '为任务或全局默认选择模型与推理强度。任务内容和工具结果可能发送给所选供应商，请确认它适合处理这些数据。'),
          ]),
          h('button', {
            key: 'refresh',
            type: 'button',
            className: 'dsh-sm-secondary',
            disabled: state.loading,
            onClick: () => { void controllerRef.current?.load(); },
          }, state.loading ? '加载中…' : '刷新'),
        ]),
        state.loadError !== null
          ? h('p', { key: 'load-error', role: 'alert', className: 'dsh-sm-alert' }, `加载失败：${state.loadError}`)
          : null,
        !state.loaded && state.loadError === null
          ? h('p', { key: 'loading', role: 'status', className: 'dsh-sm-muted' }, '正在加载…')
          : null,
        state.loaded && view.total > 0 && h('div', { key: 'tools', className: 'dsh-sm-tools' }, [
          h('input', { key: 'find', type: 'search', className: 'dsh-sm-select', value: search,
            placeholder: '搜索任务、ID 或生效模型', 'aria-label': '搜索任务、ID 或生效模型', onChange: e => setSearch(e.target.value) }),
          h('select', { key: 'filter', className: 'dsh-sm-select', value: filter, 'aria-label': '按配置筛选任务', onChange: e => setFilter(e.target.value) },
            Object.entries({ all: '全部任务', follow: `跟随全局 (${view.inherited})`, override: '单独指定', attention: `待检查 (${view.attention})`, dirty: `未保存 (${view.changed})`, unsupported: '复用会话' })
              .map(([value, label]) => h('option', { key: value, value }, label))),
          h('button', { key: 'reset', className: 'dsh-sm-secondary', type: 'button', disabled: !search && filter === 'all', onClick: () => { setSearch(''); setFilter('all'); } }, '重置筛选'),
        ]),
        state.loaded && h('p', { key: 'count', role: 'status', className: 'dsh-sm-muted' }, view.total
          ? `显示 ${view.matched} / ${view.total} 个周期任务 · ${view.inherited} 个跟随全局 · ${view.changed} 个任务未保存` : '暂无启用中的周期任务。'),
        state.catalogFailures > 0 && h('p', { key: 'partial', role: 'status', className: 'dsh-sm-hint' }, `有 ${state.catalogFailures} 项供应商或模型信息未能加载。目录可能不完整，请刷新核对。`),
        state.loaded && view.total && !view.matched
          ? h('p', { key: 'empty', className: 'dsh-sm-muted' }, '没有符合条件的任务。全局默认始终显示。')
          : null,
        state.loaded && state.tasks.length > 0 && state.models.length === 0
          ? h('p', { key: 'no-models', className: 'dsh-sm-hint' }, NO_MODELS_HINT)
          : null,
        tasks.length > 0 ? h('div', { key: 'list', className: 'dsh-sm-list' }, tasks) : null,
      ]);
    }

    function apply(ctx) {
      const rpc = (method, payload, signal) => ctx.connection.rpc.call(RPC_CHANNEL, method, payload, signal);
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: SECTION_ID,
        order: 60,
        label: SECTION_LABEL,
        inject: () => ({ rpc }),
      }, ScheduleModelSection));
    }

    return {
      inject: ['slots', 'connection'],
      apply,
      __internals: {
        STYLES,
        GLOBAL_ID,
        SECTION_ID,
        RFC_TIMEOUT_MS,
        RPC_CHANNEL,
        normalizeRule,
        normalizeList,
        draftFromRule,
        draftMatchesRule,
        sameRule,
        validateDraft,
        taskView,
        describeRpcError,
        isConflictError,
        formatSaveError,
        formatDateTime,
        formatTaskStatus,
        formatRunStatus,
        formatEffort,
        formatRule,
        createController,
        callWithTimeout,
        TaskRow,
        ScheduleModelSection,
      },
    };
  },
});
