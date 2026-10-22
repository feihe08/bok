import { useEffect, useRef, useState, type FormEvent } from 'react';
import { browser } from 'wxt/browser';
import type { AutoTidyCommand, AutoTidyResponse } from '../../libs/auto-tidy/messages';
import type {
  AutoTidyPreview,
  AutoTidyRecordReference,
  AutoTidySettings as Settings,
  AutoTidySkipReason,
  AutoTidyState,
} from '../../libs/auto-tidy/model';
import {
  AUTO_TIDY_RESULT_KEY,
  AUTO_TIDY_SETTINGS_KEY,
  DEFAULT_AUTO_TIDY_SETTINGS,
} from '../../libs/auto-tidy/settings';

type NumberField = 'threshold' | 'batchSize' | 'idleMinutes';
type Draft = { enabled: boolean } & Record<NumberField, string>;

const NUMBER_FIELDS: Array<{ name: NumberField; label: string; help: string }> = [
  { name: 'threshold', label: '窗口数量阈值', help: '超过这个单位数才会自动整理。' },
  { name: 'batchSize', label: '每次最多整理', help: '单位数。符合条件的不足时，按实际数量整理。' },
  { name: 'idleMinutes', label: '最低闲置时间', help: '分钟。查看标签或修改标签组后，重新计时。' },
];
const SKIP_LABELS: Record<AutoTidySkipReason, string> = {
  active: '当前正在显示',
  pinned: '已固定',
  audible: '正在播放声音',
  loading: '正在加载或导航',
  unsupported: '含 Bok、系统或无法保存的页面',
  recent: '未达到闲置时间',
};
const RESULT_LABELS = {
  completed: '整理完成',
  partial: '部分完成',
  failed: '整理失败',
  interrupted: '整理已中断',
};

function createDraft(settings: Settings): Draft {
  return {
    enabled: settings.enabled,
    threshold: String(settings.threshold),
    batchSize: String(settings.batchSize),
    idleMinutes: String(settings.idleMinutes),
  };
}

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(timestamp);
}

function recordHref(record: AutoTidyRecordReference): string {
  const query = new URLSearchParams({ sessionId: record.sessionId });
  if (record.groupId) query.set('groupId', record.groupId);
  return `/saved.html?${query}`;
}

async function request<T>(command: AutoTidyCommand): Promise<T> {
  const response = await browser.runtime.sendMessage(command) as AutoTidyResponse<T>;
  if (!response?.ok) throw new Error(response?.error || '后台没有返回结果，请重试。');
  return response.result;
}

export default function AutoTidySettings() {
  const [state, setState] = useState<AutoTidyState | null>(null);
  const [draft, setDraft] = useState<Draft>(() => createDraft(DEFAULT_AUTO_TIDY_SETTINGS));
  const [preview, setPreview] = useState<AutoTidyPreview | null>(null);
  const [busy, setBusy] = useState<'save' | 'preview' | ''>('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [status, setStatus] = useState('');
  const [invalidFields, setInvalidFields] = useState<NumberField[]>([]);
  const [retryCount, setRetryCount] = useState(0);
  const dirtyRef = useRef(false);
  const requestIdRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      const requestId = ++requestIdRef.current;
      try {
        const result = await request<AutoTidyState>({ type: 'bok/get-auto-tidy-state' });
        if (cancelled || requestId !== requestIdRef.current) return;
        setState(result);
        if (!dirtyRef.current) setDraft(createDraft(result.settings));
        setLoadError('');
      } catch (failure) {
        if (!cancelled && requestId === requestIdRef.current) {
          setLoadError(failure instanceof Error ? failure.message : '无法读取自动整理设置，请重试。');
        }
      }
    }
    void load();
    function onStorageChanged(changes: Record<string, unknown>, areaName: string) {
      if (areaName !== 'local') return;
      if (changes[AUTO_TIDY_SETTINGS_KEY]) setPreview(null);
      if (changes[AUTO_TIDY_SETTINGS_KEY] || changes[AUTO_TIDY_RESULT_KEY]) void load();
    }
    browser.storage.onChanged.addListener(onStorageChanged);
    return () => {
      cancelled = true;
      browser.storage.onChanged.removeListener(onStorageChanged);
    };
  }, [retryCount]);

  function editDraft(next: Draft) {
    dirtyRef.current = true;
    setDraft(next);
    setInvalidFields([]);
    setStatus('');
    setError('');
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !state) return;
    const form = event.currentTarget;
    const invalid = NUMBER_FIELDS.filter(({ name }) => {
      const value = Number(draft[name]);
      return !Number.isSafeInteger(value) || value < 1 || value > 10_000;
    }).map(({ name }) => name);
    setInvalidFields(invalid);
    setError('');
    setStatus('');
    if (invalid.length) {
      requestAnimationFrame(() => {
        (form.elements.namedItem(invalid[0]) as HTMLInputElement | null)?.focus();
      });
      return;
    }
    setBusy('save');
    try {
      const result = await request<AutoTidyState>({
        type: 'bok/set-auto-tidy-settings',
        settings: {
          enabled: draft.enabled,
          threshold: Number(draft.threshold),
          batchSize: Number(draft.batchSize),
          idleMinutes: Number(draft.idleMinutes),
        },
      });
      requestIdRef.current += 1;
      dirtyRef.current = false;
      setState(result);
      setDraft(createDraft(result.settings));
      setPreview(null);
      setLoadError('');
      setStatus(result.settings.enabled ? '设置已保存，自动整理已开启。' : '设置已保存，自动整理已关闭。');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法保存设置，请重试。');
    } finally {
      setBusy('');
    }
  }

  async function previewCandidates() {
    if (busy || !state) return;
    setBusy('preview');
    setError('');
    setStatus('');
    try {
      const result = await request<AutoTidyPreview>({ type: 'bok/preview-auto-tidy' });
      setPreview(result);
      const unitCount = result.windows.reduce((total, window) => total + window.selected.length, 0);
      const tabCount = result.windows.reduce((total, window) =>
        total + window.selected.reduce((count, unit) => count + unit.tabCount, 0), 0);
      setStatus(`预览已更新：${unitCount} 个候选单位，共 ${tabCount} 个页面。`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法预览候选，请重试。');
    } finally {
      setBusy('');
    }
  }

  const lastRun = state?.lastRun;
  return (
    <section id="auto-tidy-settings" className="settings-section auto-tidy-settings" aria-labelledby="auto-tidy-heading">
      <div className="settings-section__heading">
        <h2 id="auto-tidy-heading">自动整理标签页</h2>
        <p>窗口超过数量阈值时，将闲置的标签保存到 Bok 后关闭。</p>
      </div>
      <form onSubmit={(event) => void save(event)} noValidate>
        <dl className="settings-list">
          <div className="settings-row">
            <dt>自动整理</dt>
            <dd>
              <div className="settings-select-control">
                <label className="auto-tidy-toggle">
                  <input type="checkbox" checked={draft.enabled} disabled={!state || Boolean(busy)}
                    onChange={(event) => editDraft({ ...draft, enabled: event.currentTarget.checked })}
                    aria-describedby="auto-tidy-enabled-help" />
                  启用自动整理
                </label>
                <p id="auto-tidy-enabled-help">
                  {state ? (state.settings.enabled ? '当前已开启。' : '当前已关闭。') : '正在读取设置…'}修改后需保存设置才会生效。
                </p>
              </div>
            </dd>
          </div>
          {NUMBER_FIELDS.map(({ name, label, help }) => (
            <div className="settings-row" key={name}>
              <dt><label htmlFor={`auto-tidy-${name}`}>{label}</label></dt>
              <dd>
                <div className="settings-select-control">
                  <input id={`auto-tidy-${name}`} name={name} className="settings-input auto-tidy-number"
                    type="number" min={1} max={10_000} step={1} required value={draft[name]}
                    disabled={!state || Boolean(busy)} aria-invalid={invalidFields.includes(name) || undefined}
                    aria-describedby={`auto-tidy-${name}-help${invalidFields.includes(name) ? ` auto-tidy-${name}-error` : ''}`}
                    onChange={(event) => editDraft({ ...draft, [name]: event.currentTarget.value })} />
                  <p id={`auto-tidy-${name}-help`}>{help}</p>
                  {invalidFields.includes(name) && <p id={`auto-tidy-${name}-error`} className="settings-field-error">请输入 1–10000 之间的整数。</p>}
                </div>
              </dd>
            </div>
          ))}
        </dl>
        <p className="auto-tidy-note">每个窗口分别计算；独立标签和完整标签组各算 1 个单位。标签组整体保存并关闭。</p>
        <p className="auto-tidy-note">每分钟检查一次，同一窗口整理后冷却 10 分钟。当前页、固定标签、有声音或正在加载的页面会跳过；组内任意成员受保护时，保留整个组。</p>
        <p className="auto-tidy-note">Bok 保存链接和分组，重新打开时无法恢复未提交的表单内容。</p>
        <div className="auto-tidy-actions">
          <button type="submit" className="secondary-button" disabled={!state || Boolean(busy)} aria-busy={busy === 'save'}>
            {busy === 'save' ? '保存设置中…' : '保存设置'}
          </button>
          <button type="button" className="secondary-button" disabled={!state || Boolean(busy)} aria-busy={busy === 'preview'} onClick={() => void previewCandidates()}>
            {busy === 'preview' ? '预览中…' : '预览当前候选'}
          </button>
        </div>
        <p className="auto-tidy-note">预览使用已保存设置，只展示候选，不会关闭页面；关闭自动整理时也可预览。</p>
        <p className="auto-tidy-note">首次开启或浏览器重启后，会重新观察完整的闲置时间；观察期间可能没有候选。关闭时不记录活动，仍可预览数量和跳过原因。</p>
      </form>
      <p className="auto-tidy-status" role="status">{status}</p>
      {loadError && <div className="settings-error" role="alert"><p>{loadError}</p><button type="button" className="secondary-button" onClick={() => setRetryCount((count) => count + 1)}>重新读取</button></div>}
      {error && <div className="settings-error" role="alert"><p>{error}</p></div>}
      {preview && <div className="auto-tidy-preview">
        <h3>当前候选</h3>
        <p className="auto-tidy-note">预览于 {formatTime(preview.evaluatedAt)}；标签状态变化后，请重新预览。</p>
        {preview.windows.length === 0 && <p className="auto-tidy-note">没有可检查的普通浏览器窗口。</p>}
        {preview.windows.map((window) => {
          const groupCount = window.selected.filter((unit) => unit.kind === 'group').length;
          const tabCount = window.selected.reduce((total, unit) => total + unit.tabCount, 0);
          return <div className="auto-tidy-window" key={window.windowId}>
            <h4>窗口 {window.windowId} · {window.unitCount} 个单位</h4>
            <p>{!window.thresholdExceeded ? '未超过数量阈值。' : window.cooldownUntil > preview.evaluatedAt ? `冷却中，${formatTime(window.cooldownUntil)} 后重新检查。` : '已超过数量阈值。'}</p>
            <p>{window.selected.length} 个候选单位：{window.selected.length - groupCount} 个独立标签、{groupCount} 个标签组，共 {tabCount} 个页面。</p>
            {window.selected.length > 0 && <details>
              <summary>查看候选明细</summary>
              <ul>{window.selected.map((unit) => <li key={unit.key}>
                <span>{unit.kind === 'group' ? '标签组' : '独立标签'}：{unit.title || '未命名'}</span>
                <span>{unit.tabCount} 个页面 · 最近活动 {formatTime(unit.lastActivityAt)}</span>
              </li>)}</ul>
            </details>}
            {window.skipped.length > 0 && <details>
              <summary>查看跳过原因</summary>
              <ul>{window.skipped.map((item) => <li key={item.reason}>
                <span>{SKIP_LABELS[item.reason]}</span><span>{item.unitCount} 个单位 · {item.tabCount} 个页面</span>
              </li>)}</ul>
            </details>}
          </div>;
        })}
      </div>}
      <div className="auto-tidy-result">
        <h3>最近一次整理</h3>
        {lastRun ? <>
          <p>{formatTime(lastRun.completedAt)} · {RESULT_LABELS[lastRun.status]}</p>
          <p>窗口 {lastRun.windowId} · 已整理 {lastRun.unitCount} 个单位，共 {lastRun.tabCount} 个页面。</p>
          {lastRun.error && <p className="settings-field-error">{lastRun.error}</p>}
          {lastRun.records.length > 0 && <ul>{lastRun.records.map((record) => <li key={`${record.sessionId}:${record.groupId ?? ''}`}>
            <a href={recordHref(record)}>查看保存记录：{record.title || '未命名记录'}</a>
          </li>)}</ul>}
        </> : <p className="auto-tidy-note">{state ? '尚未自动整理。开启后，符合条件的窗口会自动整理。' : '正在读取最近结果…'}</p>}
      </div>
    </section>
  );
}
