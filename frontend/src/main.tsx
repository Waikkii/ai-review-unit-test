import React, { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import "./style.css";

type User = { id: string; username: string; role: string; active: boolean };
const roleLabel = (role: string) => role === "admin" ? "管理员" : role === "user" ? "普通用户" : "无权限用户";
type PageData<T> = { items: T[]; total: number };
type TableData<T> = PageData<T> & { options: Record<string, string[]> };
type Report = {
  id: string;
  owner_id: string;
  filename: string;
  revision: number;
  item_count: number;
  created_at: string;
};
type Run = {
  id: string;
  report_id: string;
  state: string;
  total: number;
  completed: number;
  failed: number;
  mode: string;
  model: string;
  revision: number;
  selection_mode: "full" | "missing";
  error_code: string;
  error_message: string;
  created_at: string;
};
type Item = {
  id: string;
  domain: string;
  row_number: number;
  source_group?: number;
  source_label?: string;
  current: Record<string, string>;
  version: number;
  note: string;
  note_version: number;
  pending_review: boolean;
  review_revision: number;
  reviewed_revision: number;
  review: Result | null;
};
type Result = {
  id: string;
  item_id: string;
  domain: string;
  row_number: number;
  source_group?: number;
  source_label?: string;
  fields: Record<string, string>;
  status: string;
  result_label?: string;
  explanation: string;
  evidence: string[];
  suggestion: string;
  ai_threshold: string;
  ai_value: string;
  note: string;
  note_version: number;
  pending_review?: boolean;
  review_revision?: number;
  reviewed_revision?: number;
  stale?: boolean;
};
type ReviewRow = {
  itemId: string;
  domain: string;
  sourceLabel?: string;
  fields: Record<string, string>;
  pendingReview: boolean;
  reviewRevision: number;
  reviewedRevision: number;
  note: string;
  noteVersion: number;
  item?: Item;
  result?: Result;
};
type Keyword = {
  id: string;
  domain: string;
  key: string;
  payload: Record<string, unknown>;
  version: number;
};
type Change = {
  id: string;
  domain: string;
  key: string;
  action: string;
  reason: string;
  state: string;
  payload: Record<string, unknown>;
  review_note: string;
};
type Audit = {
  id: string;
  actor_id: string;
  action: string;
  object_id: string;
  created_at: string;
  reason: string;
  before: unknown;
  after: unknown;
  actor_username: string;
  action_label: string;
  category: string;
  target_label: string;
};
const labels: Record<string, string> = {
  queued: "排队中",
  running: "审查中",
  completed: "已完成",
  partial_failed: "部分执行失败",
  passed: "通过",
  failed: "未通过",
  needs_review: "待人工确认",
  missing_keyword: "缺少关键词",
  error: "执行失败",
  pending: "待处理",
  approved: "已批准",
  rejected: "已驳回",
  create: "新增",
  update: "修改",
  delete: "删除",
  paused: "已暂停",
  pausing: "正在暂停",
  blocked: "审查已停止",
  cancelled: "已重新开始",
  aborted: "已中止",
};
let sessionActive = false;
type SessionInfo = { user: User; mode: string; idle_timeout_seconds: number };
type MfaChallenge = { mfa_required: true; mask_key?: string; mfa_key: string };
const activityKey = "review-user-activity";
const readActivity = (): { user_id: string; at: number } | null => {
  try { return JSON.parse(localStorage.getItem(activityKey) || "null"); } catch { return null; }
};
const writeActivity = (userId: string) => {
  try { localStorage.setItem(activityKey, JSON.stringify({ user_id: userId, at: Date.now() })); } catch { /* 内存计时仍有效。 */ }
};
const clearActivity = () => { try { localStorage.removeItem(activityKey); } catch { /* 存储不可用。 */ } };
async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData))
    headers.set("Content-Type", "application/json");
  const res = await fetch("/api" + path, { ...init, credentials: "same-origin", headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ detail: "请求失败" }));
    if (res.status === 401 && sessionActive) window.dispatchEvent(new Event("session-expired"));
    if (res.status === 403 && body.detail === "当前账号无权限，请联系管理员授权")
      window.dispatchEvent(new Event("permission-revoked"));
    throw new Error(
      typeof body.detail === "string"
        ? body.detail
        : JSON.stringify(body.detail),
    );
  }
  return res.json() as Promise<T>;
}
async function download(path: string, name: string) {
  const res = await fetch("/api" + path, {
    credentials: "same-origin",
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    if (res.status === 401 && sessionActive) window.dispatchEvent(new Event("session-expired"));
    if (res.status === 403 && body?.detail === "当前账号无权限，请联系管理员授权")
      window.dispatchEvent(new Event("permission-revoked"));
    throw new Error(typeof body?.detail === "string" ? body.detail
      : body?.detail ? JSON.stringify(body.detail) : `下载失败（HTTP ${res.status}），请联系管理员查看 API 日志`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const json = (value: unknown) => JSON.stringify(value);
const historyTime = (value: string) => {
  if (!value) return "时间未知";
  const date = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : value + "Z");
  return Number.isNaN(date.getTime()) ? "时间未知" : date.toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
};
const PAGE = 100;
const keywordKeyFields = { a: "测试对象", b: "用例编号", c: "用例名称", d: "测试小项", e: "指标名称" };
const keywordKeyColumns = Object.entries(keywordKeyFields);
const keywordFields = { ...keywordKeyFields, i: "关键词" };
const entryDomain = "__six_column_keywords__";
const legacyEntryDomain = "__five_column_keywords__";
const emptyEntry = () => ({ a: "", b: "", c: "", d: "", e: "", i: "" });
const keywordText = (payload: Record<string, unknown>) =>
  Object.entries(keywordFields).map(([key, label]) => `${label}：${String(payload[key] ?? "")}`).join("\n");
const reportColumns = ["测试对象", "用例编号", "用例名称", "测试小项", "指标名称", "测试条件", "判据门限", "单位", "门限", "值", "备注", "附件链接"];
const columnWeights = [4, 5, 6, 9, 7, 6, 7, 5, 3, 5, 5, 7, 4, 4, 4, 10, 6, 8, 7];
const columnWidths = columnWeights.map(weight => `${weight / columnWeights.reduce((sum, n) => sum + n, 0) * 100}%`);
const keywordIdentity = (values: unknown[]) => JSON.stringify(values);
const keywordColumns = { ...keywordFields, version: "版本", operation: "操作" };
const keywordCell = (k: Keyword, key: string): string => key === "version" ? String(k.version)
  : key === "operation" ? (k.domain === entryDomain ? "编辑" : "")
  : k.domain === entryDomain ? String(k.payload[key] ?? "")
  : key === "a" ? k.domain : key === "i" ? JSON.stringify(k.payload) : k.key;

function ColumnFilter({ label, options, value, onChange }: {
  label: string; options: string[]; value?: string[]; onChange: (values?: string[]) => void;
}) {
  const [open, setOpen] = useState(false), [search, setSearch] = useState("");
  const [draft, setDraft] = useState<string[]>([]);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  const choices = useMemo(() => Array.from(new Set([...options, ...(value ?? [])])).sort((a, b) => a.localeCompare(b, "zh-CN")), [options, value]);
  const matches = choices.filter(v => v.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  const selected = new Set(draft);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!panel.current?.contains(e.target as Node) && !trigger.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", close); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", escape); };
  }, [open]);
  return <><button ref={trigger} className={`column-filter-trigger ${value ? "active" : ""}`}
    aria-label={`${label}筛选`} aria-expanded={open} title={`${label}筛选`} onClick={() => {
      if (open) { setOpen(false); return; }
      const rect = trigger.current!.getBoundingClientRect();
      setPosition({ left: Math.max(8, Math.min(rect.left, window.innerWidth - 288)), top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 390)) });
      setSearch(""); setDraft(value ?? choices); setOpen(true);
    }}>▾{value && <span className="filter-dot" />}</button>
    {open && createPortal(<div ref={panel} className="column-filter-panel" style={position} role="dialog" aria-label={`${label}筛选选项`}>
      <b>{label}</b><input aria-label={`搜索${label}选项`} placeholder="搜索…" value={search} onChange={e => setSearch(e.target.value)} />
      <div className="column-filter-tools">
        <button onClick={() => setDraft(Array.from(new Set([...draft, ...matches])))}>全选搜索结果</button>
        <button onClick={() => setDraft(draft.filter(v => !matches.includes(v)))}>取消选择</button>
      </div>
      <div className="column-filter-options">{matches.slice(0, 100).map(v => <label key={v}>
        <input type="checkbox" checked={selected.has(v)} onChange={e => setDraft(e.target.checked ? [...draft, v] : draft.filter(x => x !== v))} />
        <span>{v || "（空白）"}</span></label>)}
        {matches.length > 100 && <p className="muted">共 {matches.length} 个选项，输入搜索以缩小范围。</p>}
        {!matches.length && <p className="muted">无匹配选项</p>}
      </div>
      <div className="column-filter-footer"><button onClick={() => { onChange(undefined); setOpen(false); }}>清除此列筛选</button>
        <button className="primary" onClick={() => {
          const applied = search ? draft.filter(v => matches.includes(v)) : draft;
          onChange(choices.every(v => applied.includes(v)) ? undefined : applied); setOpen(false);
        }}>确定</button></div>
    </div>, document.body)}</>;
}

function ReportPicker({ reports, selected, user, busy, onSelect, onDelete }: {
  reports: Report[]; selected: Report | null; user: User; busy: boolean;
  onSelect: (report: Report) => void; onDelete: (report: Report) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  return <div ref={root} className="report-picker-menu">
    <button className="report-picker-trigger" aria-label="选择报告" aria-expanded={open} disabled={busy}
      onClick={() => setOpen(!open)}>{selected?.filename || (reports.length ? "选择一份报告" : "暂无报告，请先上传")}<span>▾</span></button>
    {open && <div className="report-picker-options" role="group" aria-label="已上传报告列表">
      {reports.map(report => <div className={`report-option ${selected?.id === report.id ? "selected" : ""}`} key={report.id}>
        <button className="report-option-select" aria-label={`选择报告：${report.filename}`} disabled={busy}
          onClick={() => { onSelect(report); setOpen(false); }}><span>{report.filename}</span>
          <small>{report.item_count} 项 · {historyTime(report.created_at)}</small></button>
        {report.owner_id === user.id && <button className="delete-icon" aria-label={`删除报告：${report.filename}`}
          title="删除报告及全部审查历史" disabled={busy} onClick={() => onDelete(report)}>×</button>}
      </div>)}
      {!reports.length && <p className="muted">暂无报告</p>}
    </div>}
  </div>;
}

function AttachmentLinks({ value }: { value: string }) {
  const links = value.match(/https?:\/\/[^\s<>"，,;；]+/gi) ?? [];
  if (!links.length) return <span className="muted" title={value}>{value}</span>;
  return <div className="attachment-links">{links.map((url, index) =>
    <a key={`${index}-${url}`} href={url} target="_blank" rel="noopener noreferrer" title={url}>
      {links.length === 1 ? "附件" : `附件${index + 1}`}
    </a>)}</div>;
}

const NoteCell = React.memo(function NoteCell({ itemId, note, version, editable, onSaved }: { itemId: string; note: string; version: number; editable: boolean; onSaved: () => void }) {
  const [draft, setDraft] = useState(note);
  const [saved, setSaved] = useState(note);
  const [baseVersion, setBaseVersion] = useState(version);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const anchor = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const dirty = draft !== saved;
  useEffect(() => {
    if (!editing && !dirty && version > baseVersion) {
      setDraft(note); setSaved(note); setBaseVersion(version);
    }
  }, [note, version, dirty, baseVersion, editing]);
  useEffect(() => {
    if (editing) editor.current?.focus({ preventScroll: true });
  }, [editing]);
  useEffect(() => {
    if (!editing || saving) return;
    const close = (event: PointerEvent) => {
      if (popover.current?.contains(event.target as Node) || anchor.current?.contains(event.target as Node)) return;
      setDraft(saved); setEditing(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [editing, saving, saved]);
  const openEditor = () => {
    const rect = anchor.current?.getBoundingClientRect();
    if (!rect) return;
    setPosition({ left: Math.max(8, Math.min(rect.right - 260, window.innerWidth - 268)),
      top: rect.bottom + 150 < window.innerHeight ? rect.bottom + 4 : Math.max(8, rect.top - 145) });
    setDraft(saved); setError(""); setEditing(true);
  };
  if (!editable) return <span className="note-text">{note}</span>;
  const save = async (value: string) => {
      setSaving(true); setError("");
      try {
        const updated = await api<{ note: string; version: number }>(`/items/${itemId}/note`, {
          method: "PATCH", body: json({ note: value, version: baseVersion }),
        });
        setSaved(updated.note); setDraft(updated.note); setBaseVersion(updated.version); setEditing(false);
        onSaved();
      } catch (e) { setError((e as Error).message); }
      finally { setSaving(false); }
  };
  return <>
    <button ref={anchor} className="note-display" title={saved || "点击编辑备注"} onClick={openEditor}>
      {saved || <span className="muted">点击添加</span>}
    </button>
    {editing && createPortal(<div ref={popover} className="note-editor note-popover" role="dialog" aria-label="编辑备注"
      style={position}>
    <textarea ref={editor} aria-label="用户备注" rows={3} maxLength={16000} value={draft}
      disabled={saving} onChange={e => setDraft(e.target.value)} onKeyDown={e => {
        if (e.key === "Escape" && !saving) { setDraft(saved); setEditing(false); }
      }} />
    <div className="note-actions">
      <button className="primary" disabled={saving} title="保存备注" onClick={() => void save(draft)}>确认</button>
      <button disabled={saving} title="清空并保存备注" onClick={() => void save("")}>清除</button>
    </div>
    {error && <span role="alert" className="note-error">{error}</span>}
  </div>, document.body)}
  </>;
});
function App() {
  const [user, setUser] = useState<User | null>(null),
    [mode, setMode] = useState("");
  const [restoring, setRestoring] = useState(true);
  const [restoreError, setRestoreError] = useState("");
  const [restoreVersion, setRestoreVersion] = useState(0);
  const [idleTimeoutSeconds, setIdleTimeoutSeconds] = useState(3600);
  const authorized = user?.role === "user" || user?.role === "admin";
  const [name, setName] = useState(""),
    [password, setPassword] = useState("");
  const [challenge, setChallenge] = useState<(MfaChallenge & { needsRefresh: boolean }) | null>(null);
  const [verifyCode, setVerifyCode] = useState("");
  const [verifyType, setVerifyType] = useState<"sms" | "email">("sms");
  const clearVerification = useCallback(() => {
    setChallenge(null);
    setVerifyCode("");
    setVerifyType("sms");
  }, []);
  const [resendAt, setResendAt] = useState(0);
  const [resendSeconds, setResendSeconds] = useState(0);
  useEffect(() => {
    if (!resendAt) return;
    const update = () => {
      const remaining = Math.max(0, Math.ceil((resendAt - Date.now()) / 1000));
      setResendSeconds(remaining);
      if (!remaining) setResendAt(0);
    };
    update();
    const timer = window.setInterval(update, 250);
    return () => window.clearInterval(timer);
  }, [resendAt]);
  const [tab, setTab] = useState("reports"),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadLabel, setUploadLabel] = useState("正在上传并解析 Excel");
  const [reports, setReports] = useState<Report[]>([]),
    [selected, setSelected] = useState<Report | null>(null);
  const [items, setItems] = useState<Item[]>([]),
    [runs, setRuns] = useState<Run[]>([]),
    [run, setRun] = useState<Run | null>(null),
    [results, setResults] = useState<Result[]>([]);
  const [itemPage, setItemPage] = useState(0),
    [resultPage, setResultPage] = useState(0);
  const [pageSize, setPageSize] = useState(100);
  const [itemTotal, setItemTotal] = useState(0), [resultTotal, setResultTotal] = useState(0);
  const [tableFilters, setTableFilters] = useState<Record<string, string[] | undefined>>({});
  const [tableOptions, setTableOptions] = useState<Record<string, string[]>>({});
  const [reportPage, setReportPage] = useState(0),
    [changePage, setChangePage] = useState(0),
    [auditPage, setAuditPage] = useState(0);
  const [keywords, setKeywords] = useState<Keyword[]>([]),
    [changes, setChanges] = useState<Change[]>([]),
    [users, setUsers] = useState<User[]>([]),
    [audit, setAudit] = useState<Audit[]>([]);
  const [reviewMode, setReviewMode] = useState<"full" | "missing">("full"),
    [authAlert, setAuthAlert] = useState("");
  const [verdictDetail, setVerdictDetail] = useState<Result | null>(null);
  const [keywordDialog, setKeywordDialog] = useState(false);
  const [reviewRefresh, setReviewRefresh] = useState(0);
  const refreshNotes = React.useCallback(() => setReviewRefresh(value => value + 1), []);
  const runViewVersion = useRef(0);
  const itemsQuery = useRef("");
  const keywordIndex = useMemo(() => new Map(keywords.filter(k => k.domain === entryDomain).map(k =>
    [keywordIdentity(keywordKeyColumns.map(([key]) => k.payload[key])), k])), [keywords]);
  const [keywordFilters, setKeywordFilters] = useState<Record<string, string[] | undefined>>({});
  const keywordView = useMemo(() => {
    const keys = Object.keys(keywordColumns);
    const rows = keywords.map(k => ({ keyword: k, values: Object.fromEntries(keys.map(key => [key, keywordCell(k, key)])) }));
    const matches = (values: Record<string, string>, except?: string) => keys.every(key =>
      key === except || keywordFilters[key] === undefined || keywordFilters[key]!.includes(values[key]));
    return {
      rows: rows.filter(r => matches(r.values)),
      options: Object.fromEntries(keys.map(key => [key, Array.from(new Set(rows.filter(r => matches(r.values, key)).map(r => r.values[key])))])),
    };
  }, [keywords, keywordFilters]);
  useEffect(() => {
    if (!uploading) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, [uploading]);
  const [action, setAction] = useState("create"),
    [entry, setEntry] = useState<Record<string, string>>(emptyEntry),
    [kwReason, setKwReason] = useState(""),
    [linkResult, setLinkResult] = useState<string | null>(null);
  const [decision, setDecision] = useState<{
      id: string;
      approve: boolean;
    } | null>(null),
    [decisionNote, setDecisionNote] = useState("");
  const [permission, setPermission] = useState<User | null>(null),
    [permissionReason, setPermissionReason] = useState("");
  const exportDisabled = busy || !run || ["queued", "running", "pausing", "paused"].includes(run.state);
  const act = async (fn: () => Promise<void>, quiet = false) => {
    setBusy(true);
    setError("");
    if (!quiet) setNotice("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    const expire = (event: Event) => {
      runViewVersion.current += 1;
      sessionActive = false;
      clearActivity();
      setUser(null);
      setPassword("");
      clearVerification();
      setSelected(null);
      setRun(null);
      setReports([]);
      setAuthAlert("");
      setError((event as CustomEvent<string>).detail || "登录已失效，请重新登录");
    };
    window.addEventListener("session-expired", expire);
    return () => window.removeEventListener("session-expired", expire);
  }, [clearVerification]);
  useEffect(() => {
    let cancelled = false;
    setRestoring(true);
    setRestoreError("");
    void (async () => {
      try {
        const response = await fetch("/api/auth/session", { credentials: "same-origin" });
        if (cancelled) return;
        if (response.status === 401) {
          sessionActive = false;
          clearActivity();
          setUser(null);
          return;
        }
        if (!response.ok) throw new Error("暂时无法恢复登录状态，请重试");
        const restored: SessionInfo = await response.json();
        if (cancelled) return;
        sessionActive = true;
        writeActivity(restored.user.id);
        setIdleTimeoutSeconds(restored.idle_timeout_seconds ?? 3600);
        setMode(restored.mode);
        setUser(restored.user);
      } catch {
        if (!cancelled) setRestoreError("暂时无法恢复登录状态，请检查连接后重试");
      } finally {
        if (!cancelled) setRestoring(false);
      }
    })();
    return () => { cancelled = true; };
  }, [restoreVersion]);
  useEffect(() => {
    if (!user) return;
    const userId = user.id;
    let lastActivity = Date.now();
    let lastPublished = 0;
    let lastSent = 0;
    let pending: number | undefined;
    let expired = false;
    const latestActivity = () => {
      const shared = readActivity();
      return Math.max(lastActivity, shared?.user_id === userId ? shared.at : 0);
    };
    const expireIdle = () => {
      if (expired) return;
      expired = true;
      void fetch("/api/auth/session/end", { method: "POST", credentials: "same-origin" }).catch(() => {});
      window.dispatchEvent(new CustomEvent("session-expired", { detail: "长时间无操作，已退出登录，请重新登录" }));
    };
    const check = () => {
      if (Date.now() - latestActivity() >= idleTimeoutSeconds * 1000) expireIdle();
    };
    const pulse = () => {
      pending = undefined;
      if (expired) return;
      lastSent = Date.now();
      void api("/auth/activity", { method: "POST" }).catch(() => {});
    };
    const touch = () => {
      check();
      if (expired) return;
      lastActivity = Date.now();
      if (lastActivity - lastPublished > 1000) { writeActivity(userId); lastPublished = lastActivity; }
      if (lastActivity - lastSent >= 30000) pulse();
      else if (pending === undefined) pending = window.setTimeout(pulse, 30000 - (lastActivity - lastSent));
    };
    const sharedActivity = (event: StorageEvent) => {
      if (event.key !== activityKey) return;
      const shared = readActivity();
      if (!shared) window.dispatchEvent(new Event("session-expired"));
      else if (shared.user_id !== userId) window.location.reload();
    };
    const events = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "focus"];
    events.forEach(name => window.addEventListener(name, touch, { passive: true }));
    window.addEventListener("storage", sharedActivity);
    pulse(); // 登录或用户刷新页面是一次实际操作。
    const timer = window.setInterval(check, 1000);
    return () => {
      events.forEach(name => window.removeEventListener(name, touch));
      window.removeEventListener("storage", sharedActivity);
      window.clearInterval(timer);
      if (pending !== undefined) window.clearTimeout(pending);
    };
  }, [user?.id, idleTimeoutSeconds]);
  useEffect(() => {
    const revoke = () => {
      runViewVersion.current += 1;
      setUser(previous => previous && previous.role !== "none" ? { ...previous, role: "none" } : previous);
      setSelected(null);
      setRun(null);
      setReports([]);
      setItems([]);
      setResults([]);
      setKeywords([]);
      setPermission(null);
      setDecision(null);
      setAuthAlert("");
    };
    window.addEventListener("permission-revoked", revoke);
    return () => window.removeEventListener("permission-revoked", revoke);
  }, []);
  const loadReports = useCallback(async () => {
    setReports(
      await api<Report[]>(
        "/reports?limit=" + PAGE + "&offset=" + reportPage * PAGE,
      ),
    );
  }, [reportPage]);
  useEffect(() => {
    if (authorized && tab === "reports")
      loadReports().catch((e) => setError(e.message));
  }, [user, tab, loadReports]);
  useEffect(() => {
    if (!user || !authorized) return;
    const load = async () => {
      if (tab === "reports") setKeywords(await api<Keyword[]>("/keywords"));
      if (tab === "keywords") {
        const [k, c] = await Promise.all([
          api<Keyword[]>("/keywords"),
          api<Change[]>(
            "/keyword-requests?limit=" + PAGE + "&offset=" + changePage * PAGE,
          ),
        ]);
        setKeywords(k);
        setChanges(c);
      }
      if (tab === "users" && user.role === "admin")
        setUsers(await api<User[]>("/users"));
      if (tab === "audit")
        setAudit(
          await api<Audit[]>(
            "/audit?limit=" + PAGE + "&offset=" + auditPage * PAGE,
          ),
        );
    };
    load().catch((e) => setError(e.message));
  }, [user, tab, changePage, auditPage]);
  useEffect(() => {
    if (!authorized || !selected || tab !== "reports" || run) return;
    let cancelled = false;
    // Background refreshes must keep the existing rows mounted and preserve scroll.
    const query = json([selected.id, itemPage, pageSize, tableFilters]);
    if (itemsQuery.current !== query) setItems([]);
    itemsQuery.current = query;
    api<TableData<Item>>(
      "/reports/" +
        selected.id +
        "/table-view?filters=" + encodeURIComponent(json(tableFilters)) + "&limit=" +
        pageSize +
        "&offset=" +
        itemPage * pageSize,
    )
      .then((v) => {
        if (!cancelled) {
          const lastPage = Math.max(0, Math.ceil(v.total / pageSize) - 1);
          setItemTotal(v.total);
          setTableOptions(v.options);
          if (itemPage > lastPage) setItemPage(lastPage);
          else setItems(v.items);
        }
      })
      .catch((e) => setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [selected, itemPage, pageSize, tableFilters, tab, run?.id, reviewRefresh, authorized]);
  useEffect(() => {
    if (run?.state === "blocked" && run.error_code === "auth_session_failed") setAuthAlert(run.error_message);
  }, [run?.id, run?.state, run?.error_code, run?.error_message]);
  useEffect(() => {
    if (!authorized || !selected) return;
    let cancelled = false;
    const loadRuns = async () => {
      const all: Run[] = [];
      let batch: Run[];
      do {
        batch = await api<Run[]>(`/reports/${selected.id}/runs?limit=200&offset=${all.length}`);
        if (cancelled) return [];
        all.push(...batch);
      } while (batch.length === 200);
      return all;
    };
    loadRuns()
      .then((v) => {
        if (!cancelled) setRuns(v);
      })
      .catch((e) => setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [selected, run?.id, run?.state, authorized]);
  useEffect(() => {
    if (!authorized || !run || tab !== "reports") return;
    const viewVersion = runViewVersion.current;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        // 先读状态：若批次已结束，后续结果查询必须发生在该次提交之后。
        const r = await api<Run>("/runs/" + run.id);
        if (cancelled || viewVersion !== runViewVersion.current) return;
        const rows = await api<TableData<Result>>(
            "/reports/" + run.report_id +
              "/table-view?run_id=" + run.id + "&filters=" + encodeURIComponent(json(tableFilters)) + "&limit=" +
              pageSize +
              "&offset=" +
              resultPage * pageSize,
          );
        if (!cancelled && viewVersion === runViewVersion.current) {
          setRun(r);
          const lastPage = Math.max(0, Math.ceil(rows.total / pageSize) - 1);
          setResultTotal(rows.total);
          if (resultPage > lastPage) setResultPage(lastPage);
          else setResults(rows.items);
          setTableOptions(rows.options);
        }
      } catch (e) {
        if (!cancelled && viewVersion === runViewVersion.current) setError((e as Error).message);
      }
      if (!cancelled && viewVersion === runViewVersion.current && ["queued", "running", "pausing"].includes(run.state)) {
        timer = window.setTimeout(poll, 1000);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [run?.id, run?.state, resultPage, pageSize, tableFilters, tab, reviewRefresh, authorized]);
  const pager = (page: number, setPage: (n: number) => void, count: number) => (
    <div className="pager">
      <button disabled={page === 0} onClick={() => setPage(page - 1)}>
        上一页
      </button>
      <span>第 {page + 1} 页</span>
      <button disabled={count < PAGE} onClick={() => setPage(page + 1)}>
        下一页
      </button>
    </div>
  );
  const chooseReport = (r: Report) => {
    runViewVersion.current += 1;
    setRuns([]);
    setSelected(r);
    setRun(null);
    setResults([]);
    setTableFilters({}); setTableOptions({}); setAuthAlert("");
    setItemPage(0);
    setResultPage(0);
  };
  const deleteReport = (report: Report) => {
    if (!window.confirm(`删除“${report.filename}”？将永久删除原始 Excel、全部审查批次、结果和备注。此操作无法撤销。`)) return;
    void act(async () => {
      const response = await api<{ warning: string }>(`/reports/${report.id}`, { method: "DELETE" });
      if (selected?.id === report.id) {
        runViewVersion.current += 1;
        setSelected(null); setRun(null); setRuns([]); setItems([]); setResults([]);
      }
      const remaining = await api<Report[]>(`/reports?limit=${PAGE}&offset=${reportPage * PAGE}`);
      setReports(remaining);
      if (!remaining.length && reportPage > 0) setReportPage(reportPage - 1);
      setNotice(response.warning || "已删除报告及全部审查历史");
    });
  };
  const deleteRun = (history: Run) => {
    if (!window.confirm(`删除 ${historyTime(history.created_at)} 的审查批次？将永久删除该批次的结果，保留原始报告、用户备注和其他批次；当前引用此批次结果的测试项会恢复待审查。此操作无法撤销。`)) return;
    void act(async () => {
      await api(`/runs/${history.id}`, { method: "DELETE" });
      setRuns(previous => previous.filter(r => r.id !== history.id));
      if (run?.id === history.id) { runViewVersion.current += 1; setRun(null); setResults([]); setTableFilters({}); setTableOptions({}); setItemPage(0); }
      setReviewRefresh(value => value + 1);
      setNotice("已删除该审查批次及其结果");
    });
  };
  const chooseRun = (r: Run) => {
    runViewVersion.current += 1;
    setResults([]);
    setRun(r);
    setReviewMode(r.selection_mode ?? "full");
    setResultPage(0);
    setTableFilters({}); setTableOptions({});
  };
  const toggleHistory = (history: Run) => {
    if (run?.id !== history.id) { chooseRun(history); return; }
    runViewVersion.current += 1;
    setRun(null);
    setResults([]);
    setTableFilters({}); setTableOptions({});
    setItemPage(0); setResultPage(0);
  };
  const hasActiveHistory = runs.some(history => ["queued", "running", "pausing", "paused"].includes(history.state));
  const controlRun = (operation: "pause" | "resume" | "abort") => act(async () => {
    if (!run) return;
    const updated = await api<Run>(`/runs/${run.id}/${operation}`, { method: "POST" });
    runViewVersion.current += 1;
    setRun(updated);
    setRuns(previous => previous.map(history => history.id === updated.id ? updated : history));
    setNotice(operation === "abort" ? "审查已中止，可删除该批次历史。" : operation === "pause" ? "已请求暂停，将在当前项结束后生效。" : "已继续审查。");
  });
  const importResults = (file: File) => {
    if (!selected || !window.confirm(`向“${selected.filename}”导入审查结果？将新建独立历史，并用文件中的用户备注更新当前报告备注；其他历史的 AI 结果不变。`)) return;
    void act(async () => {
      setUploadLabel("正在导入审查结果");
      setUploading(true);
      try {
        const form = new FormData();
        form.append("file", file);
        const imported = await api<Run & { pending_item_count: number }>(`/reports/${selected.id}/import-results`, {
          method: "POST", body: form,
        });
        setRuns(previous => [imported, ...previous]);
        chooseRun(imported);
        setReviewMode("missing");
        setNotice(`已导入 ${imported.total} 个测试项，${imported.pending_item_count} 项待审查，可继续查漏补缺`);
      } finally { setUploading(false); }
    });
  };
  const kwFrom = (k: Keyword) => {
    setEntry(Object.fromEntries(Object.keys(keywordFields).map(key => [key, String(k.payload[key] ?? "")])));
    setAction("update");
    setLinkResult(null);
    document.querySelector(".keyword-change-form")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const linkedKeyword = keywords.find(
    (k) => k.domain === entryDomain && keywordKeyColumns.every(([key]) => k.payload[key] === entry[key]),
  );
  const submitKeyword = () =>
    act(async () => {
      await api("/keyword-entry-requests", {
        method: "POST",
        body: json({
          action,
          entry,
          base_version: action === "create" ? 0 : (linkedKeyword?.version ?? 0),
          reason: kwReason,
          result_id: linkResult,
        }),
      });
      setChanges(
        await api<Change[]>(
          "/keyword-requests?limit=" + PAGE + "&offset=" + changePage * PAGE,
        ),
      );
      setKeywords(await api<Keyword[]>("/keywords"));
      setKwReason("");
      setLinkResult(null);
      setKeywordDialog(false);
      setReviewRefresh(value => value + 1);
      setNotice(user?.role === "admin" ? "关键词已生效，相关项已恢复待审查" : "关键词变更已提交审批");
    });

  const adjustKeyword = (row: ReviewRow) => act(async () => {
    const entries = await api<Keyword[]>("/keywords");
    setKeywords(entries);
    const next = { ...emptyEntry(), ...Object.fromEntries(keywordKeyColumns.map(([key, label]) => [key, row.fields[label] ?? ""])) };
    const existing = entries.find(k => k.domain === entryDomain &&
      keywordKeyColumns.every(([key, label]) => k.payload[key] === row.fields[label]));
    if (existing) kwFrom(existing);
    else { setEntry(next); setAction("create"); }
    setLinkResult(row.result?.id || null);
    setKwReason("审查页面调整关键词");
    setKeywordDialog(true);
  });
  const rowKeyword = (row: ReviewRow) => keywordIndex.get(keywordIdentity(
    keywordKeyColumns.map(([, label]) => row.fields[label])));
  const changeReviewState = (row: ReviewRow, state: string) => act(async () => {
    await api(`/items/${row.itemId}/review-state`, { method: "PATCH",
      body: json({ state, revision: row.reviewRevision, reviewed_revision: row.reviewedRevision, run_id: run?.id ?? null }) });
    runViewVersion.current += 1;
    setReviewRefresh(value => value + 1);
  }, true);
  const tableRows: ReviewRow[] = run
    ? results.map(r => ({ itemId: r.item_id, domain: r.domain, sourceLabel: r.source_label, fields: r.fields, note: r.note,
        pendingReview: r.pending_review ?? true, reviewRevision: r.review_revision ?? 1, reviewedRevision: r.reviewed_revision ?? 0,
        noteVersion: r.note_version, result: r }))
    : items.map(i => ({ itemId: i.id, domain: i.domain, sourceLabel: i.source_label, fields: i.current, note: i.note,
        pendingReview: i.pending_review, reviewRevision: i.review_revision, reviewedRevision: i.reviewed_revision,
        noteVersion: i.note_version, item: i, result: i.review ? { ...i.review, pending_review: i.pending_review } : undefined }));

  const columnHeading = (key: string, label: string, filterLabel = label) => <div className="review-column-heading"><span>{label}</span>
    <ColumnFilter label={filterLabel} options={tableOptions[key] ?? []} value={tableFilters[key]}
      onChange={value => { setTableFilters(previous => ({ ...previous, [key]: value })); setItemPage(0); setResultPage(0); }} />
  </div>;
  const reviewTable = () => <div className="review-scroll" aria-label="测试详情表格">
    <table className="review-table">
      <colgroup>
        {columnWidths.map((width, index) => <col key={index} style={{ width }} />)}
      </colgroup>
      <thead>
        <tr className="review-groups">
          <th rowSpan={2} className="domain-cell">{columnHeading("domain", "领域")}</th>
          <th colSpan={reportColumns.length}>原始测试详情</th>
          <th colSpan={4} className="ai-group">AI 审查</th>
          <th rowSpan={2}>{columnHeading("state", "当前状态")}</th><th rowSpan={2} className="row-actions">{columnHeading("keyword", "关键词")}</th>
        </tr>
        <tr>{reportColumns.map(c => <th key={c}>{columnHeading("field:" + c, c, "原始" + c)}</th>)}
          <th className="ai-cell">{columnHeading("ai_threshold", "门限", "AI门限")}</th><th className="ai-cell">{columnHeading("ai_value", "值", "AI值")}</th>
          <th className="ai-cell">{columnHeading("result", "结果", "审查结果")}</th><th className="ai-cell">{columnHeading("note", "备注", "用户备注")}</th>
        </tr>
      </thead>
      <tbody>{tableRows.map(row => {
        const r = row.result;
        const pending = !!r?.pending_review && (!["error", "missing_keyword"].includes(r.status) || !!r.stale);
        const status = pending ? "pending" : r?.status ?? "pending";
        const canEdit = selected?.owner_id === user?.id;
        return <tr key={row.itemId} className={`review-row review-${status}`}>
          <td className="domain-cell">{row.domain}{row.sourceLabel && <span className="source-group-label" title={`数据分组：${row.sourceLabel}`}>{row.sourceLabel}</span>}</td>
          {reportColumns.map(c => <td key={c}>{c === "附件链接"
            ? <AttachmentLinks value={row.fields[c] ?? ""} /> : row.fields[c] ?? ""}</td>)}
          <td className="ai-cell">{pending ? "" : r?.ai_threshold ?? ""}</td>
          <td className="ai-cell">{pending ? "" : r?.ai_value ?? ""}</td>
          <td className="ai-cell">{r && status !== "pending" && <button
            className={`verdict-button verdict-${status}`} onClick={() => setVerdictDetail(r)}
            title="查看审查依据和建议">{r.result_label || (status === "needs_review" ? "待确认" : labels[status])}</button>}</td>
          <td className="ai-cell"><NoteCell itemId={row.itemId} note={row.note ?? ""}
            version={row.noteVersion ?? 0} editable={canEdit && !uploading} onSaved={refreshNotes} /></td>
          <td>{canEdit ? <select className={`review-state-select ${row.pendingReview ? "review-pending" : "review-done"}`} aria-label="修改审查状态"
            value={row.pendingReview ? "pending" : "reviewed"}
            disabled={busy || hasActiveHistory || !!run && ["queued", "running", "pausing", "paused"].includes(run.state)}
            onChange={event => void changeReviewState(row, event.target.value)}>
            <option value="pending">待审查</option><option value="reviewed">已审查</option>
          </select> : <span className={`review-state ${row.pendingReview ? "review-pending" : "review-done"}`}>{row.pendingReview ? "待审查" : "已审查"}</span>}</td>
          <td className="row-actions keyword-cell"><div className="keyword-inline"><span>{String(rowKeyword(row)?.payload.i ?? "未配置")}</span>
            {canEdit && <button disabled={busy} aria-label="编辑当前项关键词" title="编辑关键词"
              onClick={() => void adjustKeyword(row)}>✎</button>}</div></td>
        </tr>;
      })}</tbody>
    </table>
    {!tableRows.length && <p className="empty">{run ? "当前筛选暂无结果。" : "暂无测试项。"}</p>}
  </div>;
  const logout = async () => {
    await api("/auth/logout", { method: "POST" });
    sessionActive = false;
    clearActivity();
    runViewVersion.current += 1;
    setUser(null);
    setSelected(null);
    setRun(null);
    setReports([]);
    setItems([]);
    setResults([]);
    setKeywords([]);
    setChanges([]);
    setUsers([]);
    setAudit([]);
    setAuthAlert("");
    setPermission(null);
    setDecision(null);
  };
  const requestLogin = (verification?: { code: string; mask_key?: string; mfa_key?: string }) =>
    api<MfaChallenge | SessionInfo>("/auth/login", {
      method: "POST",
      body: json({ username: name, password, verification_type: verifyType, ...verification }),
    });
  const acceptLoginResponse = (response: MfaChallenge | SessionInfo) => {
    if ("mfa_required" in response) {
      const next = { ...response, needsRefresh: false };
      setChallenge(next);
      setVerifyCode("");
      return next;
    }
    sessionActive = true;
    writeActivity(response.user.id);
    setIdleTimeoutSeconds(response.idle_timeout_seconds ?? 3600);
    setUser(response.user);
    setMode(response.mode);
    setPassword("");
    clearVerification();
    setResendAt(0);
    setResendSeconds(0);
    setTab("reports");
    return null;
  };
  if (restoring) return <main className="login"><p role="status">正在恢复登录状态…</p></main>;
  if (restoreError) return <main className="login"><p role="alert">{restoreError}</p>
    <button onClick={() => setRestoreVersion(value => value + 1)}>重试</button></main>;
  if (!user)
    return (
      <main className="login">
        <div className="mark">审</div>
        <p className="eyebrow">TEST REPORT REVIEW</p>
        <h1>单元测试报告 AI 审查</h1>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (busy || challenge?.needsRefresh) return;
            void act(async () => {
              const verification = challenge ? {
                code: verifyCode.trim(),
                ...(challenge.mask_key ? { mask_key: challenge.mask_key, mfa_key: challenge.mfa_key } : {}),
              } : undefined;
              acceptLoginResponse(await requestLogin(verification));
            });
          }}
        >
          <label>
            内网账号
            <input
              required
              autoComplete="username"
              disabled={busy}
              value={name}
              onChange={(e) => { setName(e.target.value); clearVerification(); }}
            />
          </label>
          <label>
            密码
            <input
              required
              type="password"
              autoComplete="current-password"
              disabled={busy}
              value={password}
              onChange={(e) => { setPassword(e.target.value); clearVerification(); }}
            />
          </label>
          {challenge && <div className="login-verification">
            <p className="muted">{challenge.needsRefresh ? "接收方式已切换，请发送新验证码。" : "本次登录需要验证，请获取并输入验证码。"}</p>
            <div className="verification-row">
              <input aria-label="验证码" placeholder="验证码" autoComplete="one-time-code"
                required maxLength={128} value={verifyCode} disabled={busy || challenge.needsRefresh}
                onChange={e => setVerifyCode(e.target.value)} />
              <button type="button" disabled={busy || resendSeconds > 0} onClick={() => {
                if (busy || Date.now() < resendAt) return;
                void act(async () => {
                  const keys = challenge.needsRefresh ? acceptLoginResponse(await requestLogin()) : challenge;
                  if (!keys) return;
                  await api("/auth/send-verify-code", { method: "POST", body: json({
                    type: verifyType, maskkey: keys.mask_key ?? "", mfakey: keys.mfa_key,
                  }) });
                  setResendAt(Date.now() + 60000);
                  setResendSeconds(60);
                  setNotice("发送成功，请查收" + (verifyType === "sms" ? "手机短信" : "邮箱"));
                });
              }}>{resendSeconds > 0 ? `${resendSeconds}s 后重发` : "发送验证码"}</button>
              <div className="verification-type" role="group" aria-label="验证码接收方式">
                {([['sms', '手机'], ['email', '邮箱']] as const).map(([value, label]) =>
                  <button key={value} type="button" aria-pressed={verifyType === value}
                    disabled={busy}
                    onClick={() => {
                      if (verifyType === value) return;
                      setVerifyType(value);
                      setChallenge({ ...challenge, needsRefresh: true });
                      setVerifyCode("");
                      setNotice("");
                    }}>{label}</button>)}
              </div>
            </div>
          </div>}
          <button className="primary" disabled={busy || challenge?.needsRefresh}>
            登录系统
          </button>
        </form>
        {notice && <p role="status" className="muted">{notice}</p>}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </main>
    );
  if (!authorized) return <main className="login">
    <div className="mark">审</div>
    <h1>无权限用户</h1>
    <p>当前账号：{user.username}</p>
    <p>当前账号尚未获得系统使用权限，请联系管理员授权。</p>
    <div className="actions">
      <button className="primary" disabled={busy} onClick={() => void act(async () => {
        const refreshed = await api<User>("/auth/me");
        setUser(refreshed);
        setTab("reports");
        if (refreshed.role === "none") setNotice("当前仍无使用权限，请联系管理员授权");
      })}>刷新权限</button>
      <button disabled={busy} onClick={() => void act(logout)}>退出登录</button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </main>;
  return (
    <div className="layout" inert={uploading} aria-busy={uploading}>
      <aside>
        <div className="brand">
          <span className="mark">审</span>
          <b>审查工作台</b>
        </div>
        <p className="eyebrow">WORKSPACE</p>
        <nav>
          {[
            ["reports", "报告与审查"],
            ["keywords", "领域关键词"],
            ["audit", "操作记录"],
            ...(user.role === "admin" ? [["users", "用户权限"]] : []),
          ].map(([id, title]) => (
            <button
              key={id}
              className={tab === id ? "active" : ""}
              onClick={() => {
                setTab(id);
                setError("");
                setNotice("");
              }}
            >
              {title}
            </button>
          ))}
        </nav>
        <div className="account">
          <b>{user.username}</b>
          <p>{roleLabel(user.role)}</p>
          <button
            onClick={() => void act(logout)}
          >
            退出登录
          </button>
        </div>
      </aside>
      <main>
        <header>
          <div>
            <p className="eyebrow">QUALITY / REVIEW</p>
            <h1>
              {
                {
                  reports: "报告与审查",
                  keywords: "领域关键词",
                  audit: "操作记录",
                  users: "用户权限",
                }[tab]
              }
            </h1>
          </div>
          <span className="pill">
            {mode === "demo" ? "演示环境" : mode === "local" ? "本地接入" : "正式环境"}
          </span>
        </header>
        {error && (
          <div role="alert" className="error">
            {error}
            <button onClick={() => setError("")}>关闭</button>
          </div>
        )}
        {notice && (
          <div role="status" className="success">
            {notice}
          </div>
        )}
        {tab === "reports" && (
          <>
            <section className="card upload">
              <div>
                <h2>上传单元测试报告</h2>
              </div>
              <label className="button primary">
                {busy ? "正在处理…" : "选择 Excel 上传"}
                <input
                  className="file-input"
                  aria-label="上传 Excel"
                  type="file"
                  accept=".xlsx"
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file)
                      void act(async () => {
                        setUploadLabel("正在上传并解析 Excel");
                        setUploading(true);
                        try {
                        const form = new FormData();
                        form.append("file", file);
                        const report = await api<Report>("/reports", {
                          method: "POST",
                          body: form,
                        });
                        setReportPage(0);
                        await loadReports();
                        chooseReport(report);
                        setNotice(
                          "解析完成，已筛选 " + report.item_count + " 个测试项",
                        );
                        } finally {
                          setUploading(false);
                        }
                      });
                  }}
                />
              </label>
            </section>
            <div className="workspace">
              <section className="card report-list">
                <div className="report-picker">
                  <span>{user.role === "admin" ? "全部报告" : "我的报告"}</span>
                  <ReportPicker reports={reports} selected={selected} user={user} busy={busy} onSelect={chooseReport} onDelete={deleteReport} />
                </div>
                <span className="report-picker-meta">{selected ? `${selected.item_count} 个测试项 · 版本 ${selected.revision}` : ""}</span>
                {pager(reportPage, setReportPage, reports.length)}
              </section>
              <section className="card detail">
                {!selected ? (
                  <div className="empty">
                    <h2>选择一份报告</h2>
                  </div>
                ) : (
                  <>
                    <div className="section-head">
                      <div>
                        <h2>{selected.filename}</h2>
                        <p>{selected.item_count} 个测试项</p>
                      </div>
                      <div className="actions">
                        <button
                          disabled={busy}
                          onClick={() =>
                            void act(async () => {
                              await download(
                                "/reports/" + selected.id + "/original",
                                selected.filename,
                              );
                            })
                          }
                        >
                          原始文件
                        </button>
                        {selected.owner_id === user.id && (
                          <>
                          <label className="button" aria-disabled={busy || hasActiveHistory} title="仅可导入同一份原始 Excel 对应的审查结果 JSON">
                            导入审查结果
                            <input className="file-input" aria-label="导入审查结果" type="file" accept=".json,application/json"
                              disabled={busy || hasActiveHistory} onChange={event => {
                                const file = event.target.files?.[0]; event.target.value = "";
                                if (file) importResults(file);
                              }} />
                          </label>
                          <select className="review-mode" aria-label="审查模式" value={reviewMode}
                            onChange={e => setReviewMode(e.target.value as "full" | "missing")}>
                            <option value="full">全量审查</option><option value="missing">查漏补缺</option>
                          </select>
                          <button
                            className="primary"
                            disabled={busy || hasActiveHistory || !!run && ["queued", "running", "pausing", "paused"].includes(run.state)}
                            onClick={() =>
                              void act(async () => {
                                const r = await api<Run>(
                                  "/reports/" + selected.id + "/runs",
                                  { method: "POST", body: json({ selection_mode: reviewMode, base_run_id: run?.id ?? null }) },
                                );
                                chooseRun(r);
                                setNotice("审查已提交，等待后台进程执行");
                              })
                            }
                          >
                            AI 审查
                          </button>
                          </>
                        )}
                      </div>
                    </div>
                    <details className="history-panel">
                    <summary>审查历史 <span>{runs.length} 个批次</span></summary>
                    <div className="run-list">
                      {runs.map((r) => <div key={r.id} className={`run-chip ${run?.id === r.id ? "selected" : ""}`}>
                        <button
                          disabled={busy}
                          aria-pressed={run?.id === r.id}
                          title={run?.id === r.id ? "再次点击取消选择，查看全部测试项" : "查看本次审查历史"}
                          onClick={() => toggleHistory(r)}
                        >
                          {historyTime(r.created_at)} · {r.id.slice(0, 8)} · {r.mode === "imported" ? "已导入" : labels[r.state]} · {r.completed}
                          /{r.total}
                        </button>
                        {selected.owner_id === user.id && <button className="delete-icon" aria-label={`删除审查批次：${r.id.slice(0, 8)}`}
                          title="删除该审查批次" disabled={busy || runs.some(history => ["queued", "running", "pausing", "paused"].includes(history.state))}
                          onClick={() => deleteRun(r)}>×</button>}
                      </div>)}
                    </div>
                    </details>
                    {run && <>
                      <div className="progress-head">
                        <b>{run.mode === "imported" ? "已导入" : labels[run.state]} · {run.completed}/{run.total}</b>
                        <span>{run.failed} 项执行失败</span>
                      </div>
                      <progress max={run.total || 1} value={run.completed} />
                      <div className="section-head">
                        <div className="actions">
                          {selected.owner_id === user.id && <>
                            {["queued", "running", "pausing"].includes(run.state) && <button disabled={busy || run.state === "pausing"}
                              onClick={() => void controlRun("pause")}>{run.state === "pausing" ? "正在暂停…" : "暂停"}</button>}
                            {["paused", "blocked"].includes(run.state) && <button disabled={busy} onClick={() => void controlRun("resume")}>继续</button>}
                            {["queued", "running", "pausing", "paused", "blocked"].includes(run.state) && <button disabled={busy}
                              aria-label="中止审查" onClick={() => void controlRun("abort")}>中止</button>}
                          </>}
                          <button disabled={exportDisabled}
                            onClick={() => void act(async () => {
                              await download(`/runs/${run.id}/archive`, `审查结果-${run.id.slice(0, 8)}.review.json`);
                            })}>导出审查结果</button>
                          <button disabled={exportDisabled}
                            onClick={() => void act(async () => {
                              await download("/runs/" + run.id + "/export?include_reviewed=true", "审查结果-" + run.id.slice(0, 8) + ".xlsx");
                            })}>导出 Excel</button>
                          <button disabled={exportDisabled}
                            onClick={() => void act(async () => {
                              const name = selected.filename.replace(/\.xlsx$/i, "");
                              await download("/runs/" + run.id + "/export-report", name + "-审查报告-" + run.id.slice(0, 8) + ".html");
                            })}>生成报告</button>
                        </div>
                      </div>
                    </>}
                    <div className="section-head"><h3>{run ? "审查结果" : "测试项"}</h3>
                      {Object.values(tableFilters).some(value => value !== undefined) && <button onClick={() => {
                        setTableFilters({}); setItemPage(0); setResultPage(0);
                      }}>清除全部筛选</button>}
                    </div>
                    {reviewTable()}
                    <div className="pager item-pager">
                      <label>每页 <select aria-label="每页测试项数" value={pageSize} onChange={e => {
                        setPageSize(Number(e.target.value)); setItemPage(0); setResultPage(0);
                      }}>{[10, 20, 50, 100].map(size => <option key={size} value={size}>{size}</option>)}</select> 项</label>
                      <span>共 {run ? resultTotal : itemTotal} 项</span>
                      <button disabled={(run ? resultPage : itemPage) === 0} onClick={() =>
                        run ? setResultPage(resultPage - 1) : setItemPage(itemPage - 1)}>上一页</button>
                      <span>第 {(run ? resultPage : itemPage) + 1} / {Math.max(1, Math.ceil((run ? resultTotal : itemTotal) / pageSize))} 页</span>
                      <button disabled={(run ? resultPage : itemPage) + 1 >= Math.max(1, Math.ceil((run ? resultTotal : itemTotal) / pageSize))}
                        onClick={() => run ? setResultPage(resultPage + 1) : setItemPage(itemPage + 1)}>下一页</button>
                    </div>
                  </>
                )}
              </section>
            </div>
          </>
        )}
        {tab === "keywords" && (
          <div className="columns keyword-workspace">
            <section className="card">
              <h2>
                {user.role === "admin"
                  ? "关键词变更（直接生效）"
                  : "提交关键词变更申请"}
              </h2>
              {linkResult && (
                <p className="banner">
                  已关联审查项 {linkResult.slice(0, 8)}
                  <button onClick={() => setLinkResult(null)}>取消关联</button>
                </p>
              )}
              <form className="keyword-change-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitKeyword();
                }}
              >
                <label>
                  操作
                  <select
                    value={action}
                    onChange={(e) => setAction(e.target.value)}
                  >
                    {["create", "update", "delete"].map((a) => (
                      <option key={a} value={a}>
                        {labels[a]}
                      </option>
                    ))}
                  </select>
                </label>
                {Object.entries(keywordFields).map(([key, label]) => (
                  <label key={key}>
                    {label}
                    <input
                      required={key === "e"}
                      value={entry[key]}
                      disabled={key === "i" ? action === "delete" : action !== "create"}
                      onChange={(e) => setEntry({ ...entry, [key]: e.target.value })}
                    />
                  </label>
                ))}
                <label>
                  申请原因
                  <textarea
                    required
                    value={kwReason}
                    onChange={(e) => setKwReason(e.target.value)}
                  />
                </label>
                <button className="primary" disabled={busy}>
                  提交变更
                </button>
              </form>
            </section>
            <section className="card">
              <div className="section-head"><h2>当前关键词</h2><div className="actions">
                <span className="muted">{keywordView.rows.length} / {keywords.length} 条</span>
                {Object.values(keywordFilters).some(v => v !== undefined) && <button onClick={() => setKeywordFilters({})}>清除全部筛选</button>}
              </div></div>
              {keywords.length === 0 && (
                <p className="empty">尚未配置关键词。</p>
              )}
              {keywords.length > 0 && <div className="keyword-table-scroll"><table className="keyword-table">
                <thead><tr>{Object.entries(keywordColumns).map(([key, label]) => <th key={key}><div className="keyword-column-heading"><span>{label}</span>
                  <ColumnFilter label={label} options={keywordView.options[key]} value={keywordFilters[key]}
                    onChange={value => setKeywordFilters(previous => ({ ...previous, [key]: value }))} />
                </div></th>)}</tr></thead>
                <tbody>{keywordView.rows.map(({keyword: k, values}) => <tr key={k.id}>
                  {Object.keys(keywordFields).map(key => <td key={key}>{values[key]}</td>)}
                  <td>{values.version}</td><td>{k.domain === entryDomain && <button onClick={() => kwFrom(k)}>编辑</button>}</td>
                </tr>)}</tbody>
              </table></div>}
              {keywords.length > 0 && keywordView.rows.length === 0 && <p className="empty">没有符合筛选条件的关键词。</p>}
            </section>
            <section className="card full">
              <h2>{user.role === "admin" ? "关键词审批记录" : "我的申请"}</h2>
              {changes.map((c) => (
                <article key={c.id} className="keyword">
                  <div className="section-head">
                    <b>
                      {labels[c.action]} · {c.domain === entryDomain ? `${c.payload.c} / ${c.payload.e}` : `${c.domain} / ${c.key}`}
                    </b>
                    <span className="pill">{labels[c.state]}</span>
                  </div>
                  <p>{c.reason}</p>
                  <pre>{c.domain === entryDomain ? keywordText(c.payload) : JSON.stringify(c.payload, null, 2)}</pre>
                  {c.review_note && <p>审批说明：{c.review_note}</p>}
                  {user.role === "admin" && c.state === "pending" && (
                    <div className="actions">
                      {c.domain === legacyEntryDomain && <span className="muted">请按指标名称重新提交旧申请</span>}
                      <button
                        disabled={c.domain === legacyEntryDomain}
                        onClick={() => {
                          setDecision({ id: c.id, approve: true });
                          setDecisionNote("");
                        }}
                      >
                        批准
                      </button>
                      <button
                        onClick={() => {
                          setDecision({ id: c.id, approve: false });
                          setDecisionNote("");
                        }}
                      >
                        驳回
                      </button>
                    </div>
                  )}
                </article>
              ))}
              {pager(changePage, setChangePage, changes.length)}
            </section>
          </div>
        )}
        {tab === "audit" && (
          <section className="card activity-card">
            <h2>
              {user.role === "admin" ? "全体用户操作记录" : "我的操作记录"}
            </h2>
            <div className="activity-table-wrap"><table className="activity-table">
              <thead><tr><th>操作时间</th><th>操作人</th><th>操作</th><th>报告 / 关键词</th><th>说明</th></tr></thead>
              <tbody>{audit.map(a => <tr key={a.id}>
                <td className="activity-time"><span>{new Date(a.created_at + "Z").toLocaleDateString()}</span>
                  <small>{new Date(a.created_at + "Z").toLocaleTimeString()}</small></td>
                <td><div className="actor-name"><span className="actor-avatar" aria-hidden="true">{a.actor_username.slice(0, 1).toUpperCase()}</span>{a.actor_username}</div></td>
                <td><span className={`activity-tag activity-${a.category}`}>{a.action_label}</span></td>
                <td className="activity-target">{a.target_label}</td><td className="activity-reason">{a.reason || "—"}</td>
              </tr>)}</tbody>
            </table></div>
            {!audit.length && <p className="empty">暂无操作记录。</p>}
            {pager(auditPage, setAuditPage, audit.length)}
          </section>
        )}
        {tab === "users" && user.role === "admin" && (
          <section className="card">
            <h2>内网账号与系统权限</h2>
            <p className="muted">
              新账号首次登录默认为无权限用户，经管理员授权后才能使用系统。
            </p>
            <table>
              <thead>
                <tr>
                  <th>账号</th>
                  <th>角色</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>{u.username}</td>
                    <td>{roleLabel(u.role)}</td>
                    <td>{u.active ? "启用" : "停用"}</td>
                    <td>
                      <button
                        disabled={u.id === user.id}
                        onClick={() => {
                          setPermission({ ...u });
                          setPermissionReason("");
                        }}
                      >
                        配置权限
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </main>
      {authAlert && <div className="overlay"><section role="alertdialog" aria-modal="true" aria-label="审查已停止" className="modal card">
        <h2>审查已停止</h2><p>{authAlert}</p><p className="muted">请联系管理员处理，重新登录后可继续；中止后可按所选模式重新发起 AI 审查。</p>
        <button className="primary" onClick={() => setAuthAlert("")}>我知道了</button>
      </section></div>}
      {uploading && createPortal(<div className="upload-overlay">
        <section role="dialog" aria-modal="true" aria-label={uploadLabel} className="upload-progress card">
          <div className="loading-spinner" aria-hidden="true" />
          <h2>{uploadLabel}</h2><p role="status">请稍候…</p>
        </section>
      </div>, document.body)}
      {keywordDialog && <div className="overlay">
        <section role="dialog" aria-modal="true" aria-label="编辑当前项关键词" className="modal card keyword-modal"
          onKeyDown={event => { if (event.key === "Escape" && !busy) setKeywordDialog(false); }}>
          <div className="section-head"><h2>{action === "create" ? "新增当前项关键词" : "编辑当前项关键词"}</h2>
            <button disabled={busy} onClick={() => setKeywordDialog(false)}>关闭</button></div>
          {error && <p role="alert" className="error">{error}</p>}
          <form onSubmit={event => { event.preventDefault(); void submitKeyword(); }}>
            <div className="keyword-identity">{keywordKeyColumns.map(([key, label]) =>
              <label key={key}>{label}<input readOnly value={entry[key]} /></label>)}</div>
            <label>关键词<textarea autoFocus required maxLength={32767} rows={5} value={entry.i}
              onChange={event => setEntry({ ...entry, i: event.target.value })} /></label>
            <label>变更原因<textarea required value={kwReason} onChange={event => setKwReason(event.target.value)} /></label>
            <div className="actions"><button type="button" disabled={busy} onClick={() => setKeywordDialog(false)}>取消</button>
              <button className="primary" disabled={busy}>{user.role === "admin" ? "保存并生效" : "提交审批"}</button></div>
          </form>
        </section>
      </div>}
      {verdictDetail && <div className="overlay" onClick={() => setVerdictDetail(null)}>
        <section role="dialog" aria-modal="true" aria-label="AI 审查详情" className="modal card verdict-modal"
          onClick={e => e.stopPropagation()}>
          <div className="section-head"><h2>AI 审查详情</h2><button onClick={() => setVerdictDetail(null)}>关闭</button></div>
          <p className="muted">{verdictDetail.domain} · {verdictDetail.fields["用例名称"]}</p>
          <span className={`activity-tag verdict-${verdictDetail.status}`}>{verdictDetail.result_label || labels[verdictDetail.status]}</span>
          <dl><dt>识别门限</dt><dd>{verdictDetail.ai_threshold || "—"}</dd>
            <dt>识别值</dt><dd>{verdictDetail.ai_value || "—"}</dd>
            <dt>审查说明</dt><dd>{verdictDetail.explanation}</dd>
            <dt>判断依据</dt><dd>{verdictDetail.evidence.join("；") || "—"}</dd>
            <dt>修改建议</dt><dd>{verdictDetail.suggestion || "—"}</dd></dl>
        </section>
      </div>}
      {decision && (
        <div className="overlay">
          <section
            role="dialog"
            aria-modal="true"
            aria-label="关键词审批"
            className="modal card"
          >
            <h2>{decision.approve ? "批准" : "驳回"}关键词申请</h2>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  await api("/keyword-requests/" + decision.id + "/decision", {
                    method: "POST",
                    body: json({
                      approve: decision.approve,
                      note: decisionNote,
                    }),
                  });
                  setDecision(null);
                  setKeywords(await api<Keyword[]>("/keywords"));
                  setChanges(
                    await api<Change[]>(
                      "/keyword-requests?limit=" +
                        PAGE +
                        "&offset=" +
                        changePage * PAGE,
                    ),
                  );
                  setNotice("审批已保存");
                });
              }}
            >
              <label>
                审批说明
                <textarea
                  required
                  value={decisionNote}
                  onChange={(e) => setDecisionNote(e.target.value)}
                />
              </label>
              <div className="actions">
                <button type="button" onClick={() => setDecision(null)}>
                  取消
                </button>
                <button className="primary" disabled={busy}>
                  确认{decision.approve ? "批准" : "驳回"}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
      {permission && (
        <div className="overlay">
          <section
            role="dialog"
            aria-modal="true"
            aria-label="配置用户权限"
            className="modal card"
          >
            <h2>配置权限 · {permission.username}</h2>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  await api("/users/" + permission.id, {
                    method: "PATCH",
                    body: json({
                      role: permission.role,
                      active: permission.active,
                      reason: permissionReason,
                    }),
                  });
                  setPermission(null);
                  setUsers(await api<User[]>("/users"));
                  setNotice("用户权限已更新");
                });
              }}
            >
              <label>
                角色
                <select
                  aria-label="角色"
                  value={permission.role}
                  onChange={(e) =>
                    setPermission({ ...permission, role: e.target.value })
                  }
                >
                  <option value="none">无权限用户</option>
                  <option value="user">普通用户</option>
                  <option value="admin">管理员</option>
                </select>
              </label>
              <label>
                状态
                <select
                  value={String(permission.active)}
                  onChange={(e) =>
                    setPermission({
                      ...permission,
                      active: e.target.value === "true",
                    })
                  }
                >
                  <option value="true">启用</option>
                  <option value="false">停用</option>
                </select>
              </label>
              <label>
                变更原因
                <textarea
                  required
                  value={permissionReason}
                  onChange={(e) => setPermissionReason(e.target.value)}
                />
              </label>
              <div className="actions">
                <button type="button" onClick={() => setPermission(null)}>
                  取消
                </button>
                <button className="primary" disabled={busy}>
                  保存权限
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
