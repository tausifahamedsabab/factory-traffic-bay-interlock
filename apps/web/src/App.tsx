import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Clock3,
  Factory,
  History,
  LayoutDashboard,
  Plus,
  RadioTower,
  RefreshCw,
  ServerCog,
  Settings,
  ShieldAlert,
  Siren,
  TrafficCone,
} from 'lucide-react';
import './App.css';
import { api, ApiError } from './lib/api';
import {
  CREATE_JUNCTION_HINT,
  POLL_FALLBACK_INTERVAL_MS,
  manualControlBlockReason,
  shouldResyncForEvent,
} from './lib/dashboard';
import { realtimeClient, type SseConnectionStatus } from './lib/sse';
import type {
  AuditLog,
  ControllerStatusResponse,
  Direction,
  HistoryResponse,
  JunctionDetail,
  JunctionSummary,
  OperatorCommandResponse,
  SignalPhase,
  TelemetryEventType,
  TelemetryResponse,
  VehicleType,
} from './lib/types';

type Page = 'overview' | 'junctions' | 'controls' | 'telemetry' | 'audit' | 'settings';

const PAGES: { id: Page; label: string; icon: typeof LayoutDashboard }[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'junctions', label: 'Junctions', icon: Factory },
  { id: 'controls', label: 'Operator Controls', icon: ShieldAlert },
  { id: 'telemetry', label: 'Telemetry', icon: RadioTower },
  { id: 'audit', label: 'Audit History', icon: History },
  { id: 'settings', label: 'System Settings', icon: Settings },
];

const DIRECTIONS: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const VEHICLE_TYPES: VehicleType[] = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];

function nowIso() { return new Date().toISOString(); }
function uid(prefix: string) { return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }
function fmtTime(value: string | null | undefined) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString();
}
function badgeTone(status: string) {
  const s = status.toUpperCase();
  if (['ONLINE', 'OK', 'ACCEPTED', 'ACKED', 'GREEN', 'AUTO', 'CONNECTED'].includes(s)) return 'tone-ok';
  if (['DEGRADED', 'YELLOW', 'MANUAL', 'UNKNOWN', 'PENDING', 'RECONNECTING'].includes(s)) return 'tone-warn';
  if (['OFFLINE', 'ALL_RED', 'RED', 'ERROR', 'FAILED', 'NACKED', 'TIMED_OUT', 'DISCONNECTED'].includes(s)) return 'tone-danger';
  return 'tone-neutral';
}
function phaseColor(phase: SignalPhase | 'RED') {
  if (phase === 'GREEN') return 'signal-green';
  if (phase === 'YELLOW') return 'signal-yellow';
  return 'signal-red';
}
function getErrorMessage(err: unknown) {
  if (err instanceof ApiError) return `${err.message}${err.code ? ` (${err.code})` : ''}`;
  if (err instanceof Error) return err.message;
  return 'Unknown error';
}
async function fetchJunctions(signal?: AbortSignal) {
  const res = await api.get<{ status: string; data: JunctionSummary[] }>('/junctions', signal);
  return res.data;
}
async function fetchJunctionDetail(id: string, signal?: AbortSignal) {
  const res = await api.get<{ status: string; data: JunctionDetail }>(`/junctions/${encodeURIComponent(id)}`, signal);
  return res.data;
}
async function fetchControllerStatus(id: string, signal?: AbortSignal) {
  const res = await api.get<{ status: string; data: ControllerStatusResponse }>(`/controller/junctions/${encodeURIComponent(id)}/status`, signal);
  return res.data;
}
async function fetchHistory(id: string, params: Record<string, string>, signal?: AbortSignal) {
  const qs = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => { if (v) qs.set(k, v); });
  const res = await api.get<{ status: string; data: HistoryResponse }>(`/junctions/${encodeURIComponent(id)}/history?${qs.toString()}`, signal);
  return res.data;
}

function StatusBadge({ value }: { value: string }) {
  return <span className={`status-badge ${badgeTone(value)}`}>{value}</span>;
}

function Skeleton({ className = '', style }: { className?: string; style?: import('react').CSSProperties }) {
  return <div className={`skeleton ${className}`.trim()} style={style} aria-hidden="true" />;
}

function SkeletonPage({ label }: { label: string }) {
  return <span className="sr-only" role="status" aria-live="polite">{label}</span>;
}

function OverviewSkeleton() {
  return (
    <div className="page-stack" aria-busy="true">
      <SkeletonPage label="Loading overview dashboard data" />
      <div className="stats-grid">
        {Array.from({ length: 4 }).map((_, i) => (
          <div className="panel stat-card" key={i}>
            <div className="stat-top">
              <div className="skeleton-stack" style={{ width: '65%' }}>
                <Skeleton className="skeleton-line sm" style={{ width: '70%' }} />
              </div>
              <Skeleton className="skeleton-circle" />
            </div>
            <Skeleton className="skeleton-stat-value" />
            <Skeleton className="skeleton-line sm" style={{ width: '80%', marginTop: 10 }} />
          </div>
        ))}
      </div>
      <div className="section-head">
        <div style={{ width: 'min(420px,100%)' }}>
          <Skeleton className="skeleton-line sm" style={{ width: 120, marginBottom: 10 }} />
          <Skeleton className="skeleton-line xl" style={{ width: 220, marginBottom: 10 }} />
          <Skeleton className="skeleton-line" style={{ width: '100%' }} />
        </div>
        <Skeleton className="skeleton-pill" style={{ width: 110, height: 40 }} />
      </div>
      <div className="junction-grid">
        {Array.from({ length: 2 }).map((_, i) => (
          <div className="panel junction-card skeleton-card" key={i}>
            <div className="skeleton-between" style={{ marginBottom: 16 }}>
              <div className="skeleton-stack" style={{ width: '60%' }}>
                <Skeleton className="skeleton-line lg" style={{ width: '70%' }} />
                <Skeleton className="skeleton-line sm" style={{ width: '45%' }} />
              </div>
              <Skeleton className="skeleton-pill" />
            </div>
            <div className="junction-meta" style={{ marginBottom: 16 }}>
              {Array.from({ length: 3 }).map((__, j) => (
                <div key={j} className="skeleton-stack">
                  <Skeleton className="skeleton-line sm" style={{ width: 60 }} />
                  <Skeleton className="skeleton-pill" style={{ width: 72 }} />
                </div>
              ))}
            </div>
            <Skeleton className="skeleton-block" style={{ height: 44 }} />
            <div className="skeleton-between" style={{ marginTop: 14 }}>
              <Skeleton className="skeleton-line sm" style={{ width: '45%' }} />
              <Skeleton className="skeleton-line sm" style={{ width: 50 }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function DetailSkeleton({ label }: { label: string }) {
  return (
    <div className="page-stack" aria-busy="true">
      <SkeletonPage label={label} />
      <div className="detail-grid">
        <div className="panel">
          <div className="panel-head">
            <Skeleton className="skeleton-line lg" style={{ width: 140 }} />
            <Skeleton className="skeleton-pill" style={{ width: 100 }} />
          </div>
          <div className="state-compare">
            {Array.from({ length: 3 }).map((_, i) => (
              <div className="state-box" key={i}>
                <Skeleton className="skeleton-line sm" style={{ width: 90, marginBottom: 10 }} />
                <Skeleton className="skeleton-pill" style={{ width: 80 }} />
              </div>
            ))}
          </div>
          <div className="signal-grid">
            {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="skeleton-signal" />)}
          </div>
        </div>
        <div className="panel">
          <div className="panel-head">
            <Skeleton className="skeleton-line lg" style={{ width: 160 }} />
            <Skeleton className="skeleton-pill" style={{ width: 90 }} />
          </div>
          <div className="skeleton-stack">
            {Array.from({ length: 6 }).map((_, i) => (
              <div className="skeleton-between" key={i}>
                <Skeleton className="skeleton-line sm" style={{ width: '30%' }} />
                <Skeleton className="skeleton-line sm" style={{ width: '45%' }} />
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="detail-grid">
        <div className="panel">
          <div className="panel-head"><Skeleton className="skeleton-line lg" style={{ width: 120 }} /></div>
          <div className="skeleton-stack">
            {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="skeleton-block" style={{ height: 62 }} />)}
          </div>
        </div>
        <div className="panel">
          <div className="panel-head"><Skeleton className="skeleton-line lg" style={{ width: 180 }} /></div>
          <div className="skeleton-form-grid">
            {Array.from({ length: 4 }).map((_, i) => (
              <div className="skeleton-stack" key={i}>
                <Skeleton className="skeleton-line sm" style={{ width: 80 }} />
                <Skeleton className="skeleton-input" />
              </div>
            ))}
          </div>
          <Skeleton className="skeleton-pill" style={{ width: 140, height: 40, marginTop: 16 }} />
        </div>
      </div>
    </div>
  );
}

function AuditSkeleton() {
  return (
    <div aria-busy="true">
      <SkeletonPage label="Loading audit history" />
      <div className="skeleton-table">
        <div className="skeleton-table-row header">
          {Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="skeleton-line" />)}
        </div>
        {Array.from({ length: 6 }).map((_, i) => (
          <div className="skeleton-table-row" key={i}>
            <Skeleton className="skeleton-line" style={{ width: '80%' }} />
            <Skeleton className="skeleton-line" style={{ width: '55%' }} />
            <Skeleton className="skeleton-line" style={{ width: '70%' }} />
            <Skeleton className="skeleton-line" />
            <Skeleton className="skeleton-line" />
          </div>
        ))}
      </div>
    </div>
  );
}

function StatCard({ label, value, icon: Icon, tone = 'tone-neutral', meta }: { label: string; value: string | number; icon: typeof Activity; tone?: string; meta?: string }) {
  return (
    <div className="panel stat-card">
      <div className="stat-top">
        <span className="stat-label">{label}</span>
        <span className={`stat-icon ${tone}`}><Icon size={16} /></span>
      </div>
      <div className="stat-value">{value}</div>
      {meta && <div className="stat-meta">{meta}</div>}
    </div>
  );
}

function SignalHead({ direction, desired, actual, pending }: { direction: Direction; desired: SignalPhase; actual: SignalPhase; pending: boolean }) {
  const lamp = (phase: SignalPhase, color: 'RED' | 'YELLOW' | 'GREEN') => {
    const active = (phase === 'GREEN' && color === 'GREEN') || (phase === 'YELLOW' && color === 'YELLOW') || (phase === 'ALL_RED' && color === 'RED');
    return <span className={`lamp ${active ? `lamp-on ${phaseColor(color === 'GREEN' ? 'GREEN' : color === 'YELLOW' ? 'YELLOW' : 'ALL_RED')}` : ''}`} aria-hidden="true" />;
  };
  return (
    <div className="signal-head">
      <div className="signal-direction">{direction}</div>
      <div className="signal-columns">
        <div className="signal-col">
          <div className="signal-col-label">ACTUAL (CONFIRMED)</div>
          <div className="signal-lamps" aria-label={`${direction} actual ${actual}`}>
            {lamp(actual, 'RED')}
            {lamp(actual, 'YELLOW')}
            {lamp(actual, 'GREEN')}
          </div>
          <div className="signal-phase-text">{actual}</div>
        </div>
        <div className="signal-col desired-col">
          <div className="signal-col-label">DESIRED (REQUESTED)</div>
          <div className="signal-lamps dimmed" aria-label={`${direction} desired ${desired}`}>
            {lamp(desired, 'RED')}
            {lamp(desired, 'YELLOW')}
            {lamp(desired, 'GREEN')}
          </div>
          <div className="signal-phase-text">{desired}</div>
        </div>
      </div>
      <div className="signal-meta">{pending ? <span className="pending-pill">PENDING CONFIRMATION</span> : <span className="muted">No pending divergence shown</span>}</div>
    </div>
  );
}

export default function App() {
  const [page, setPage] = useState<Page>('overview');
  const [junctions, setJunctions] = useState<JunctionSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [detail, setDetail] = useState<JunctionDetail | null>(null);
  const [controller, setController] = useState<ControllerStatusResponse | null>(null);
  const [loadingJunctions, setLoadingJunctions] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [connection, setConnection] = useState<'connected' | 'degraded' | 'offline'>('offline');
  const [sseStatus, setSseStatus] = useState<SseConnectionStatus>('DISCONNECTED');
  const [lastEventAt, setLastEventAt] = useState<string | null>(null);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [clock, setClock] = useState(new Date());

  const [telemetryDirection, setTelemetryDirection] = useState<Direction>('NORTH');
  const [telemetryVehicleType, setTelemetryVehicleType] = useState<VehicleType>('TRUCK');
  const [telemetryVehicleId, setTelemetryVehicleId] = useState('TRUCK-001');
  const [telemetryEventType, setTelemetryEventType] = useState<TelemetryEventType>('VEHICLE_ARRIVED');
  const [telemetryBusy, setTelemetryBusy] = useState(false);
  const [telemetryMsg, setTelemetryMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [recentEvents, setRecentEvents] = useState<Array<{ at: string; msg: string; tone: 'ok' | 'err' }>>([]);
  const seqRef = useRef<Record<string, number>>({});

  const [manualDirection, setManualDirection] = useState<Direction>('NORTH');
  const [operatorId, setOperatorId] = useState('operator-001');
  const [manualReason, setManualReason] = useState('');
  const [manualDuration, setManualDuration] = useState(120);
  const [manualBusy, setManualBusy] = useState(false);
  const [manualMsg, setManualMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const [ackCommandId, setAckCommandId] = useState('');
  const [ackOutcome, setAckOutcome] = useState<'ACK' | 'NACK' | 'OFFLINE' | 'DELAYED_ACK'>('ACK');
  const [ackPhase, setAckPhase] = useState<SignalPhase>('GREEN');
  const [ackReason, setAckReason] = useState('');
  const [ackBusy, setAckBusy] = useState(false);
  const [ackMsg, setAckMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const [newJunctionId, setNewJunctionId] = useState('');
  const [newJunctionName, setNewJunctionName] = useState('');
  const [createBusy, setCreateBusy] = useState(false);
  const [createMsg, setCreateMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const [auditEventType, setAuditEventType] = useState('');
  const [auditDirection, setAuditDirection] = useState('');
  const [auditMode, setAuditMode] = useState('');
  const [auditFrom, setAuditFrom] = useState('');
  const [auditTo, setAuditTo] = useState('');
  const [auditLimit, setAuditLimit] = useState('25');
  const [auditOffset, setAuditOffset] = useState(0);
  const [auditRows, setAuditRows] = useState<AuditLog[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditBusy, setAuditBusy] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);

  const [stressBusy, setStressBusy] = useState(false);
  const [stressResults, setStressResults] = useState<Array<{ label: string; ok: boolean; status: number | null; message: string; at: string }>>([]);

  const selected = useMemo(() => junctions.find((j) => j.id === selectedId) ?? null, [junctions, selectedId]);
  const selectedIdRef = useRef(selectedId);
  const pageRef = useRef(page);
  const loadJunctionsRef = useRef<((signal?: AbortSignal) => Promise<void>) | null>(null);
  const loadDetailRef = useRef<((id: string, signal?: AbortSignal) => Promise<void>) | null>(null);
  const auditRefreshRef = useRef<(() => Promise<void>) | null>(null);
  const junctionsInFlightRef = useRef(false);
  const junctionsQueuedRef = useRef(false);
  const detailInFlightRef = useRef(false);
  const detailQueuedRef = useRef(false);
  useEffect(() => { selectedIdRef.current = selectedId; }, [selectedId]);
  useEffect(() => { pageRef.current = page; }, [page]);

  const loadJunctions = useCallback(async (signal?: AbortSignal) => {
    if (junctionsInFlightRef.current) {
      junctionsQueuedRef.current = true;
      return;
    }
    junctionsInFlightRef.current = true;
    try {
      if (!signal) setLoadingJunctions((v) => v && junctions.length === 0 ? true : v);
      const data = await fetchJunctions(signal);
      if (signal?.aborted) return;
      setJunctions(data);
      setConnection('connected');
      setLastSync(nowIso());
      setGlobalError(null);
      setSelectedId((prev) => (prev && data.some((j) => j.id === prev) ? prev : data[0]?.id ?? ''));
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setConnection('offline');
      setGlobalError(getErrorMessage(err));
    } finally {
      if (!signal?.aborted) setLoadingJunctions(false);
      junctionsInFlightRef.current = false;
      if (junctionsQueuedRef.current) {
        junctionsQueuedRef.current = false;
        void loadJunctionsRef.current?.();
      }
    }
  }, [junctions.length]);

  const loadDetail = useCallback(async (id: string, signal?: AbortSignal) => {
    if (!id) { setDetail(null); setController(null); return; }
    if (detailInFlightRef.current) {
      detailQueuedRef.current = true;
      return;
    }
    detailInFlightRef.current = true;
    try {
      setLoadingDetail(true);
      const [d, c] = await Promise.all([fetchJunctionDetail(id, signal), fetchControllerStatus(id, signal).catch(() => null)]);
      if (signal?.aborted || id !== selectedIdRef.current) return;
      setDetail(d);
      setController(c);
      setDetailError(null);
      setConnection('connected');
      setLastSync(nowIso());
      if (c?.pendingCommands?.[0]?.id) setAckCommandId((prev) => prev || c.pendingCommands[0].id);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (id !== selectedIdRef.current) return;
      setDetailError(getErrorMessage(err));
      setConnection('degraded');
    } finally {
      if (!signal?.aborted) setLoadingDetail(false);
      detailInFlightRef.current = false;
      if (detailQueuedRef.current) {
        detailQueuedRef.current = false;
        const nextId = selectedIdRef.current;
        if (nextId) void loadDetailRef.current?.(nextId);
      }
    }
  }, []);

  useEffect(() => { loadJunctionsRef.current = loadJunctions; loadDetailRef.current = loadDetail; }, [loadJunctions, loadDetail]);

  useEffect(() => { void loadJunctions(); }, []); // initial
  useEffect(() => { const t = window.setInterval(() => setClock(new Date()), 1000); return () => window.clearInterval(t); }, []);
  useEffect(() => { const ctrl = new AbortController(); void loadDetail(selectedId, ctrl.signal); return () => ctrl.abort(); }, [selectedId, loadDetail]);

  // Polling is a fallback only; SSE drives live updates when connected.
  useEffect(() => {
    if (sseStatus === 'CONNECTED' && connection === 'connected') return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      if (cancelled) return;
      await loadJunctionsRef.current?.();
      const sid = selectedIdRef.current;
      if (sid) await loadDetailRef.current?.(sid);
      if (!cancelled) timer = window.setTimeout(tick, POLL_FALLBACK_INTERVAL_MS);
    };
    timer = window.setTimeout(tick, POLL_FALLBACK_INTERVAL_MS);
    return () => { cancelled = true; if (timer) window.clearTimeout(timer); };
  }, [sseStatus, connection]);

  useEffect(() => {
    let resyncTimer: number | undefined;
    let resyncDetail = false;

    const runResync = async () => {
      resyncTimer = undefined;
      const refreshDetail = resyncDetail;
      resyncDetail = false;
      await loadJunctionsRef.current?.();
      const sid = selectedIdRef.current;
      if (sid && refreshDetail) await loadDetailRef.current?.(sid);
      if (sid && pageRef.current === 'audit') await auditRefreshRef.current?.();
    };

    const scheduleResync = (immediate: boolean) => {
      if (resyncTimer !== undefined) {
        window.clearTimeout(resyncTimer);
        resyncTimer = undefined;
      }
      if (immediate) {
        void runResync();
      } else {
        resyncTimer = window.setTimeout(() => { void runResync(); }, 250);
      }
    };

    const offStatus = realtimeClient.onStatus(setSseStatus);
    const offEvent = realtimeClient.onEvent((evt) => {
      setLastEventAt(evt.timestamp || new Date().toISOString());
      if (evt.event_type === 'system.resync_required') {
        resyncDetail = true;
        scheduleResync(true);
        return;
      }
      if (evt.event_type === 'system.connected') {
        // First connect and every reconnect are resync points.
        resyncDetail = true;
        scheduleResync(false);
        return;
      }
      if (!shouldResyncForEvent(evt.event_type)) return;
      const sid = selectedIdRef.current;
      if (!evt.junction_id || evt.junction_id === sid) resyncDetail = true;
      scheduleResync(false);
    });
    realtimeClient.connect();
    return () => {
      offEvent();
      offStatus();
      if (resyncTimer !== undefined) window.clearTimeout(resyncTimer);
      realtimeClient.disconnect();
    };
  }, []);

  const summary = useMemo(() => {
    const total = junctions.length;
    const degraded = junctions.filter((j) => j.controllerStatus === 'DEGRADED' || j.controllerStatus === 'OFFLINE' || j.controllerStatus === 'UNKNOWN').length;
    const active = junctions.filter((j) => j.controllerStatus === 'ONLINE').length;
    const manualOrTransition = junctions.filter((j) => j.mode === 'MANUAL' || j.desiredState !== j.actualState).length;
    return { total, degraded, active, manualOrTransition };
  }, [junctions]);

  function nextSeq(junctionId: string, vehicleId: string) {
    const key = `${junctionId}::${vehicleId}`;
    const next = (seqRef.current[key] ?? 0) + 1;
    seqRef.current[key] = next;
    return next;
  }

  async function submitTelemetry(eventType?: TelemetryEventType, vehicleType?: VehicleType, direction?: Direction) {
    if (!selectedId) return;
    const et = eventType ?? telemetryEventType;
    const vt = vehicleType ?? telemetryVehicleType;
    const dir = direction ?? telemetryDirection;
    const vehicleId = vehicleType ? (vehicleType === 'EMERGENCY' ? `AMB-${Date.now().toString().slice(-4)}` : telemetryVehicleId) : telemetryVehicleId;
    const body = {
      event_id: uid('evt'),
      junction_id: selectedId,
      vehicle_id: vehicleId,
      vehicle_type: vt,
      direction: dir,
      sequence_no: nextSeq(selectedId, vehicleId),
      event_type: et,
      timestamp: nowIso(),
    };
    setTelemetryBusy(true);
    setTelemetryMsg(null);
    try {
      const res = await api.post<TelemetryResponse>('/telemetry/events', body);
      setTelemetryMsg({ tone: 'ok', text: res.message });
      setRecentEvents((prev) => [{ at: new Date().toLocaleTimeString(), msg: `${et} ${vt} ${vehicleId} ${dir} seq=${body.sequence_no} - ${res.message}`, tone: 'ok' as const }, ...prev].slice(0, 12));
      await Promise.all([loadJunctions(), loadDetail(selectedId)]);
    } catch (err) {
      const msg = getErrorMessage(err);
      setTelemetryMsg({ tone: 'err', text: msg });
      setRecentEvents((prev) => [{ at: new Date().toLocaleTimeString(), msg: `${et} ${vt} ${vehicleId} ${dir} — ${msg}`, tone: 'err' as const }, ...prev].slice(0, 12));
    } finally {
      setTelemetryBusy(false);
    }
  }

  async function submitManualCommand() {
    if (!selectedId) return;
    const blockReason = manualControlBlockReason(
      detail?.controllerStatus,
      !!controller?.pendingCommands?.length || (detail ? detail.desiredState !== detail.actualState : false),
      true,
    );
    if (blockReason) { setManualMsg({ tone: 'err', text: blockReason }); return; }
    if (!operatorId.trim() || !manualReason.trim()) { setManualMsg({ tone: 'err', text: 'Operator ID and reason are required.' }); return; }
    if (manualDuration < 10 || manualDuration > 600) { setManualMsg({ tone: 'err', text: 'Duration must be between 10 and 600 seconds.' }); return; }
    if (!window.confirm(`Submit MANUAL_GREEN_REQUEST for ${selectedId} (${manualDirection})? This sends a real backend command.`)) return;
    setManualBusy(true); setManualMsg(null);
    try {
      const res = await api.post<OperatorCommandResponse>(`/junctions/${encodeURIComponent(selectedId)}/commands`, {
        command: 'MANUAL_GREEN_REQUEST', direction: manualDirection, operator_id: operatorId.trim(), reason: manualReason.trim(), duration_seconds: Number(manualDuration), request_id: uid('manual'),
      });
      setManualMsg({ tone: 'ok', text: res.message });
      await Promise.all([loadJunctions(), loadDetail(selectedId)]);
    } catch (err) { setManualMsg({ tone: 'err', text: getErrorMessage(err) }); }
    finally { setManualBusy(false); }
  }

  async function submitReturnToAuto() {
    if (!selectedId) return;
    const blockReason = manualControlBlockReason(
      detail?.controllerStatus,
      !!controller?.pendingCommands?.length || (detail ? detail.desiredState !== detail.actualState : false),
      true,
    );
    if (blockReason) { setManualMsg({ tone: 'err', text: blockReason }); return; }
    if (!operatorId.trim() || !manualReason.trim()) { setManualMsg({ tone: 'err', text: 'Operator ID and reason are required.' }); return; }
    if (!window.confirm(`Return ${selectedId} to AUTOMATIC mode? This sends a real backend command.`)) return;
    setManualBusy(true); setManualMsg(null);
    try {
      const res = await api.post<OperatorCommandResponse>(`/junctions/${encodeURIComponent(selectedId)}/commands`, {
        command: 'RETURN_TO_AUTOMATIC', operator_id: operatorId.trim(), reason: manualReason.trim(), request_id: uid('auto'),
      });
      setManualMsg({ tone: 'ok', text: res.message });
      await Promise.all([loadJunctions(), loadDetail(selectedId)]);
    } catch (err) { setManualMsg({ tone: 'err', text: getErrorMessage(err) }); }
    finally { setManualBusy(false); }
  }

  async function submitControllerAck() {
    if (!selectedId) return;
    if (!ackCommandId.trim()) { setAckMsg({ tone: 'err', text: 'Command ID is required.' }); return; }
    setAckBusy(true); setAckMsg(null);
    try {
      const res = await api.post<{ status: string; message: string; data: { command: { outcome: string | null; status: string }; junction: { actualState: string; controllerStatus: string } } }>(
        '/controller/ack',
        { junction_id: selectedId, command_id: ackCommandId.trim(), outcome: ackOutcome, reported_phase: ackPhase, reason: ackReason.trim() || undefined, delay_ms: ackOutcome === 'DELAYED_ACK' ? 1000 : undefined },
      );
      setAckMsg({ tone: 'ok', text: res.message });
      await Promise.all([loadJunctions(), loadDetail(selectedId)]);
    } catch (err) { setAckMsg({ tone: 'err', text: getErrorMessage(err) }); }
    finally { setAckBusy(false); }
  }

  async function runConcurrentStressTest() {
    if (!selectedId) return;
    if (!window.confirm(`Run concurrent stress test on ${selectedId}? This sends 5 rapid real backend requests (truck + emergency + manual override + forklift + employee).`)) return;
    setStressBusy(true);
    const startedAt = new Date().toLocaleTimeString();
    const mkEvent = (vehicleType: VehicleType, direction: Direction, eventType: TelemetryEventType, vehicleId: string) => ({
      event_id: uid('stress-evt'),
      junction_id: selectedId,
      vehicle_id: vehicleId,
      vehicle_type: vehicleType,
      direction,
      sequence_no: nextSeq(selectedId, vehicleId),
      event_type: eventType,
      timestamp: nowIso(),
    });
    const calls: Array<{ label: string; run: () => Promise<{ status: number; message: string }> }> = [
      { label: 'Telemetry TRUCK ARRIVED NORTH', run: async () => { const r = await api.post<TelemetryResponse>('/telemetry/events', mkEvent('TRUCK','NORTH','VEHICLE_ARRIVED',`STRESS-TRUCK-${Date.now().toString().slice(-4)}`)); return { status: 201, message: r.message }; } },
      { label: 'Telemetry EMERGENCY ARRIVED EAST', run: async () => { const r = await api.post<TelemetryResponse>('/telemetry/events', mkEvent('EMERGENCY','EAST','VEHICLE_ARRIVED',`STRESS-AMB-${Date.now().toString().slice(-4)}`)); return { status: 201, message: r.message }; } },
      { label: 'Manual override MANUAL_GREEN_REQUEST WEST', run: async () => { const r = await api.post<OperatorCommandResponse>(`/junctions/${encodeURIComponent(selectedId)}/commands`, { command: 'MANUAL_GREEN_REQUEST', direction: 'WEST', operator_id: operatorId.trim() || 'stress-operator', reason: 'Concurrent stress test', duration_seconds: 60, request_id: uid('stress-manual') }); return { status: 201, message: r.message }; } },
      { label: 'Telemetry FORKLIFT ARRIVED SOUTH', run: async () => { const r = await api.post<TelemetryResponse>('/telemetry/events', mkEvent('FORKLIFT','SOUTH','VEHICLE_ARRIVED',`STRESS-FORK-${Date.now().toString().slice(-4)}`)); return { status: 201, message: r.message }; } },
      { label: 'Telemetry EMPLOYEE ARRIVED NORTH', run: async () => { const r = await api.post<TelemetryResponse>('/telemetry/events', mkEvent('EMPLOYEE_VEHICLE','NORTH','VEHICLE_ARRIVED',`STRESS-CAR-${Date.now().toString().slice(-4)}`)); return { status: 201, message: r.message }; } },
    ];

    const settled = await Promise.allSettled(calls.map((c) => c.run()));
    const results = settled.map((r, i) => {
      if (r.status === 'fulfilled') return { label: calls[i].label, ok: true, status: r.value.status, message: r.value.message, at: startedAt };
      const err = r.reason;
      if (err instanceof ApiError) return { label: calls[i].label, ok: false, status: err.status, message: `${err.message}${err.code ? ` (${err.code})` : ''}`, at: startedAt };
      return { label: calls[i].label, ok: false, status: null, message: getErrorMessage(err), at: startedAt };
    });
    setStressResults(results);
    setRecentEvents((prev) => [
      ...results.map((r) => ({ at: new Date().toLocaleTimeString(), msg: `[STRESS] ${r.label} -> ${r.ok ? 'OK' : 'ERR'} ${r.status ?? ''} ${r.message}`, tone: (r.ok ? 'ok' : 'err') as 'ok' | 'err' })),
      ...prev,
    ].slice(0, 20));
    await Promise.all([loadJunctions(), loadDetail(selectedId)]);
    setStressBusy(false);
  }

  async function createJunction() {
    const id = newJunctionId.trim();
    const name = newJunctionName.trim();
    if (!id || !name) { setCreateMsg({ tone: 'err', text: 'Junction ID and name are required.' }); return; }
    setCreateBusy(true); setCreateMsg(null);
    try {
      await api.post('/junctions', { id, name, configuration: { manual_override_enabled: true, max_manual_duration_seconds: 300 } });
      setCreateMsg({ tone: 'ok', text: `Junction ${id} created.` });
      setNewJunctionId(''); setNewJunctionName('');
      await loadJunctions();
      setSelectedId(id);
    } catch (err) { setCreateMsg({ tone: 'err', text: getErrorMessage(err) }); }
    finally { setCreateBusy(false); }
  }

  async function loadAudit(resetOffset = false) {
    if (!selectedId) return;
    const offset = resetOffset ? 0 : auditOffset;
    if (resetOffset) setAuditOffset(0);
    setAuditBusy(true); setAuditError(null);
    try {
      const params: Record<string, string> = {
        event_type: auditEventType.trim(), direction: auditDirection, mode: auditMode,
        from: auditFrom ? new Date(auditFrom).toISOString() : '', to: auditTo ? new Date(auditTo).toISOString() : '',
        limit: auditLimit, offset: String(offset),
      };
      const res = await fetchHistory(selectedId, params);
      setAuditRows(res.items);
      setAuditTotal(res.total);
    } catch (err) { setAuditError(getErrorMessage(err)); }
    finally { setAuditBusy(false); }
  }

  useEffect(() => { auditRefreshRef.current = () => loadAudit(false); });
  useEffect(() => { if (page === 'audit' && selectedId) void loadAudit(true); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [page, selectedId]);

  const pendingCommand = controller?.pendingCommands?.[0] ?? null;
  const lastCommand = controller?.lastCommand ?? null;
  const displayedCommand = pendingCommand ?? lastCommand;
  const pending = !!pendingCommand || (detail ? detail.desiredState !== detail.actualState : false);
  const manualBlockReason = manualControlBlockReason(detail?.controllerStatus, pending, !!selectedId);
  const connectionLabel = connection === 'connected' ? 'Connected' : connection === 'degraded' ? 'Degraded' : 'Offline';
  const sseLabel = sseStatus === 'CONNECTED' ? 'CONNECTED' : sseStatus === 'RECONNECTING' ? 'RECONNECTING' : 'DISCONNECTED';
  const sseDot = sseStatus === 'CONNECTED' ? 'dot-ok' : sseStatus === 'RECONNECTING' ? 'dot-warn' : 'dot-danger';
  const stale = sseStatus !== 'CONNECTED';

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark"><TrafficCone size={18} /></div>
          <div>
            <div className="brand-title">FACTORY INTERLOCK</div>
            <div className="brand-sub">Traffic & Bay Control</div>
          </div>
        </div>
        <nav className="nav">
          {PAGES.map(({ id, label, icon: Icon }) => (
            <button key={id} className={`nav-item ${page === id ? 'active' : ''}`} onClick={() => setPage(id)}>
              <Icon size={16} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="sidebar-foot-label">API base</div>
          <div className="sidebar-foot-value">{(import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '/api (proxy)'}</div>
          <div className="sidebar-foot-label">Last sync</div>
          <div className="sidebar-foot-value">{lastSync ? fmtTime(lastSync) : '—'}</div>
        </div>
      </aside>

      <div className="main-wrap">
        <header className="topbar">
          <div>
            <div className="topbar-title">{PAGES.find((p) => p.id === page)?.label}</div>
            <div className="topbar-sub">Real-time industrial traffic operations, controller state, and safety controls.</div>
          </div>
          <div className="topbar-right">
            <label className="topbar-field">
              <span>Junction</span>
              <select value={selectedId} onChange={(e) => setSelectedId(e.target.value)}>
                {junctions.length === 0 && <option value="">No junctions</option>}
                {junctions.map((j) => <option key={j.id} value={j.id}>{j.name} ({j.id})</option>)}
              </select>
            </label>
            <div className="topbar-pill" title={lastEventAt ? `Last event: ${fmtTime(lastEventAt)}` : 'No events received yet'}>
              <span className={`dot ${sseDot}`} />SSE {sseLabel}{stale ? ' (stale data possible)' : ''}
            </div>
            <div className="topbar-pill"><span className={`dot ${connection === 'connected' ? 'dot-ok' : connection === 'degraded' ? 'dot-warn' : 'dot-danger'}`} />API {connectionLabel}</div>
            <div className="topbar-pill"><ServerCog size={14} />Controller issues: {summary.degraded}</div>
            <div className="topbar-pill mono"><Clock3 size={14} />{clock.toLocaleTimeString()}</div>
          </div>
        </header>

        <main className="content">
          {globalError && <div className="banner banner-error"><AlertTriangle size={16} /><span>{globalError}</span><button className="btn btn-ghost" onClick={() => void loadJunctions()}>Retry</button></div>}
          {sseStatus !== 'CONNECTED' && (
            <div className={`banner ${sseStatus === 'RECONNECTING' ? 'banner-warn' : 'banner-error'}`}>
              <AlertTriangle size={16} />
              <span>
                Real-time stream {sseLabel}. Showing last known data{lastEventAt ? ` (last event: ${fmtTime(lastEventAt)})` : ''}. Data may be stale until reconnected.
              </span>
              {sseStatus === 'DISCONNECTED' && <button className="btn btn-ghost" onClick={() => { realtimeClient.connect(); void loadJunctions(); if (selectedId) void loadDetail(selectedId); }}>Reconnect</button>}
            </div>
          )}

          {page === 'overview' && (
            <div className="page-stack">
              <div className="stats-grid">
                <StatCard label="Total Junctions" value={summary.total} icon={Factory} tone="tone-info" meta="Configured traffic/bay junctions" />
                <StatCard label="Controllers Online" value={summary.active} icon={CheckCircle2} tone="tone-ok" meta="Healthy controller connections" />
                <StatCard label="Manual / Transition" value={summary.manualOrTransition} icon={Siren} tone="tone-warn" meta="Needs operator awareness" />
                <StatCard label="Degraded / Offline / Unknown" value={summary.degraded} icon={AlertTriangle} tone={summary.degraded ? 'tone-danger' : 'tone-ok'} meta="Controllers requiring attention" />
              </div>
              <div className="section-head">
                <div>
                  <div className="section-kicker">Live operations</div><h2>Junction status</h2>
                  <p className="muted">Real backend state. Click a junction to inspect and control.</p>
                </div>
                <button className="btn" onClick={() => void loadJunctions()}><RefreshCw size={14} />Refresh</button>
              </div>
              {loadingJunctions && junctions.length === 0 ? (
                <OverviewSkeleton />
              ) : !loadingJunctions && junctions.length === 0 ? (
                <div className="panel empty">
                  <div>{CREATE_JUNCTION_HINT}</div>
                  <button className="btn btn-primary" onClick={() => setPage('settings')}><Plus size={14} />Open System Settings</button>
                </div>
              ) : (
                <div className="junction-grid">
                {junctions.map((j) => (
                  <button key={j.id} className={`panel junction-card ${j.id === selectedId ? 'selected' : ''}`} onClick={() => { setSelectedId(j.id); setPage('junctions'); }}>
                    <div className="junction-card-top">
                      <div><div className="junction-name">{j.name}</div><div className="junction-id mono">{j.id}</div></div>
                      <StatusBadge value={j.mode} />
                    </div>
                    <div className="junction-meta">
                      <div><span className="meta-label">Controller</span><StatusBadge value={j.controllerStatus} /></div>
                      <div><span className="meta-label">Desired</span><StatusBadge value={j.desiredState} /></div>
                      <div><span className="meta-label">Actual</span><StatusBadge value={j.actualState} /></div>
                    </div>
                    <div className="queue-mini">
                      {DIRECTIONS.map((d) => (<div key={d} className="queue-mini-item"><span>{d.slice(0,1)}</span><strong>{j.queueSummary.byDirection[d] ?? 0}</strong></div>))}
                      <div className="queue-mini-total">Total <strong>{j.queueSummary.totalVehicles}</strong></div>
                    </div>
                    <div className="junction-card-foot">
                      <span className="muted">{j.desiredState !== j.actualState ? 'Transition / awaiting confirmation' : 'States aligned'}</span>
                      <span className="linkish">Open <ArrowRightLeft size={12} /></span>
                    </div>
                  </button>
                ))}
              </div>
              )}
            </div>
          )}

          {page === 'junctions' && (
            <div className="page-stack">
              <div className="section-head">
                <div><div className="section-kicker">Inspection</div><h2>Junction detail</h2><p className="muted">Desired vs actual state is shown separately. Actual is confirmed state only.</p></div>
                <div className="inline-actions">
                  <button className="btn" onClick={() => void loadDetail(selectedId)} disabled={!selectedId || loadingDetail}><RefreshCw size={14} />Refresh</button>
                </div>
              </div>
              {detailError && <div className="banner banner-error"><AlertTriangle size={16} /><span>{detailError}</span></div>}
              {!selectedId && <div className="panel empty">Select a junction.</div>}
              {selectedId && loadingDetail && !detail && <DetailSkeleton label="Loading junction details" />}
              {detail && (
                <>
                  <div className="detail-grid">
                    <div className="panel">
                      <div className="panel-head"><h3>Signal state</h3><div className="panel-head-right"><StatusBadge value={detail.mode} /><StatusBadge value={detail.controllerStatus} /></div></div>
                      <div className="state-compare">
                        <div className="state-box"><span className="meta-label">Desired (requested)</span><StatusBadge value={detail.desiredState} /></div>
                        <div className="state-box"><span className="meta-label">Actual (confirmed)</span><StatusBadge value={detail.actualState} /></div>
                        <div className="state-box"><span className="meta-label">Transition</span><span className="mono small">{pending ? 'Pending / diverged' : 'Aligned'}</span></div>
                      </div>
                      <div className="signal-grid">
                        {DIRECTIONS.map((d) => (
                          <SignalHead key={d} direction={d} desired={detail.desiredState} actual={detail.actualState} pending={pending} />
                        ))}
                      </div>
                      <p className="muted small-note">Note: the backend models junction phase state (GREEN/YELLOW/ALL_RED) plus scheduler direction. Lamps shown per direction reflect the junction phase; use queue/scheduler/audit context for direction intent. Unconfirmed desired state is never shown as actual.</p>
                    </div>
                    <div className="panel">
                      <div className="panel-head">
                        <h3>Controller status</h3>
                        {pendingCommand ? <StatusBadge value="PENDING" /> : lastCommand ? <StatusBadge value={lastCommand.status} /> : <StatusBadge value={detail.controllerStatus} />}
                      </div>
                      <div className="kv">
                        <div><span className="meta-label">Controller</span><div><StatusBadge value={detail.controllerStatus} /></div></div>
                        <div><span className="meta-label">Pending command</span><div className="mono">{pendingCommand?.id ?? 'None'}</div></div>
                        <div><span className="meta-label">Latest command</span><div className="mono">{displayedCommand?.id ?? '?'}</div></div>
                        <div><span className="meta-label">Requested phase</span><div>{displayedCommand?.requestedPhase ?? '?'}</div></div>
                        <div><span className="meta-label">Command status</span><div>{displayedCommand?.status ?? '?'}</div></div>
                        <div><span className="meta-label">Last outcome</span><div>{displayedCommand?.outcome ?? '?'}</div></div>
                        <div><span className="meta-label">Reason</span><div>{displayedCommand?.reason ?? '?'}</div></div>
                        <div><span className="meta-label">Last command update</span><div className="mono small">{fmtTime(displayedCommand?.timeoutAt ?? displayedCommand?.ackedAt ?? displayedCommand?.updatedAt)}</div></div>
                        <div><span className="meta-label">Transition deadline</span><div className="mono small">{fmtTime(detail.transitionDeadlineAt)}</div></div>
                      </div>
                      {lastCommand?.status === 'TIMED_OUT' ? (
                        <div className="banner banner-warn">
                          <AlertTriangle size={14} />
                          <span>Last command {lastCommand.id} timed out ({lastCommand.reason ?? 'Acknowledgement timeout'}). Controller is {detail.controllerStatus}; actual state remains {detail.actualState} until a valid ACK.</span>
                        </div>
                      ) : detail.controllerStatus !== 'ONLINE' ? (
                        <div className="banner banner-warn"><AlertTriangle size={14} /><span>Controller is {detail.controllerStatus}. Manual/scheduling actions may be blocked by backend safety rules.</span></div>
                      ) : null}
                    </div>
                  </div>

                  <div className="detail-grid">
                    <div className="panel">
                      <div className="panel-head"><h3>Queue counts</h3><span className="muted">Total: {detail.queues.totalVehicles}</span></div>
                      <div className="queue-bars">
                        {DIRECTIONS.map((d) => {
                          const q = detail.queues.directions[d];
                          const byType = { EMERGENCY: 0, TRUCK: 0, FORKLIFT: 0, EMPLOYEE_VEHICLE: 0 } as Record<string, number>;
                          q.vehicles.forEach((v) => { byType[v.vehicleType] = (byType[v.vehicleType] ?? 0) + 1; });
                          return (
                            <div key={d} className="queue-dir">
                              <div className="queue-dir-head"><span>{d}</span><strong>{q.count}</strong></div>
                              <div className="queue-type-grid">
                                {VEHICLE_TYPES.map((t) => <div key={t} className="queue-type"><span>{t.replace('_', ' ')}</span><strong>{byType[t] ?? 0}</strong></div>)}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                    <div className="panel">
                      <div className="panel-head"><h3>Quick telemetry simulation</h3><span className="muted">Uses real backend API</span></div>
                      <div className="form-grid">
                        <label><span>Vehicle type</span><select value={telemetryVehicleType} onChange={(e) => setTelemetryVehicleType(e.target.value as VehicleType)}>{VEHICLE_TYPES.map((v) => <option key={v} value={v}>{v}</option>)}</select></label>
                        <label><span>Direction</span><select value={telemetryDirection} onChange={(e) => setTelemetryDirection(e.target.value as Direction)}>{DIRECTIONS.map((d) => <option key={d} value={d}>{d}</option>)}</select></label>
                        <label><span>Vehicle ID</span><input value={telemetryVehicleId} onChange={(e) => setTelemetryVehicleId(e.target.value)} /></label>
                        <label><span>Event type</span><select value={telemetryEventType} onChange={(e) => setTelemetryEventType(e.target.value as TelemetryEventType)}><option value="VEHICLE_ARRIVED">VEHICLE_ARRIVED</option><option value="VEHICLE_CLEARED">VEHICLE_CLEARED</option></select></label>
                      </div>
                      <div className="inline-actions">
                        <button className="btn btn-primary" disabled={telemetryBusy || !selectedId} onClick={() => void submitTelemetry()}>{telemetryBusy ? 'Submitting...' : 'Submit event'}</button>
                        <button className="btn" disabled={telemetryBusy || !selectedId} onClick={() => void submitTelemetry('VEHICLE_ARRIVED', 'EMERGENCY', telemetryDirection)}><Siren size={14} />Simulate emergency arrival</button>
                      </div>
                      {telemetryMsg && <div className={`banner ${telemetryMsg.tone === 'ok' ? 'banner-ok' : 'banner-error'}`}>{telemetryMsg.text}</div>}
                      <div className="muted small-note">Queue counts refresh after backend-confirmed success. No optimistic queue mutation.</div>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {page === 'controls' && (
            <div className="page-stack">
              <div className="section-head">
                <div><div className="section-kicker">Safe control</div><h2>Operator controls</h2><p className="muted">Sends real backend commands. Manual commands are intent-only (no raw signal states).</p></div>
              </div>
              {!selectedId && <div className="panel empty">Select a junction.</div>}
              {selectedId && loadingDetail && !detail && <DetailSkeleton label="Loading operator controls" />}
              {detail && (
                <div className="detail-grid">
                  <div className="panel">
                    <div className="panel-head"><h3>Manual green request</h3><StatusBadge value={detail.mode} /></div>
                    <div className="form-grid">
                      <label><span>Direction</span><select value={manualDirection} onChange={(e) => setManualDirection(e.target.value as Direction)}>{DIRECTIONS.map((d) => <option key={d} value={d}>{d}</option>)}</select></label>
                      <label><span>Operator ID</span><input value={operatorId} onChange={(e) => setOperatorId(e.target.value)} placeholder="operator-001" /></label>
                      <label><span>Duration (seconds)</span><input type="number" min={10} max={600} value={manualDuration} onChange={(e) => setManualDuration(Number(e.target.value))} /></label>
                      <label className="span-2"><span>Reason</span><input value={manualReason} onChange={(e) => setManualReason(e.target.value)} placeholder="Maintenance inspection" /></label>
                    </div>
                    {manualBlockReason && <div className="banner banner-warn"><AlertTriangle size={14} /><span>Manual actions disabled: {manualBlockReason} Backend validation remains authoritative.</span></div>}
                    <div className="inline-actions">
                      <button className="btn btn-primary" disabled={manualBusy || !!manualBlockReason} onClick={() => void submitManualCommand()}>Request manual green</button>
                      <button className="btn" disabled={manualBusy || !!manualBlockReason} onClick={() => void submitReturnToAuto()}>Return to automatic</button>
                    </div>
                    <div className="muted small-note">Manual actions are enabled only when the controller is ONLINE and no transition/pending command is active. The backend still enforces CONTROLLER_UNSAFE and transition rules.</div>
                    {manualMsg && <div className={`banner ${manualMsg.tone === 'ok' ? 'banner-ok' : 'banner-error'}`}>{manualMsg.text}</div>}
                  </div>
                  <div className="panel">
                    <div className="panel-head"><h3>Concurrent stress test</h3><span className="muted small">One-click</span></div>
                    <p className="muted small-note" style={{ marginTop: 0 }}>Fires 5 rapid real backend requests (Truck + Emergency + Manual Override + Forklift + Employee). Results show actual API responses; no fake UI-only simulation.</p>
                    <div className="inline-actions">
                      <button className="btn btn-primary" disabled={stressBusy || !selectedId} onClick={() => void runConcurrentStressTest()}>{stressBusy ? 'Running stress test...' : 'Run concurrent stress test'}</button>
                    </div>
                    {stressResults.length > 0 && (
                      <ul className="event-list" style={{ marginTop: 12 }}>
                        {stressResults.map((r, i) => (
                          <li key={i} className={r.ok ? 'event-ok' : 'event-err'}>
                            <span className="mono small">{r.status ?? '-'}</span>
                            <span><strong>{r.ok ? 'OK' : 'FAILED'}</strong> {r.label} ? {r.message}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div className="panel">
                    <div className="panel-head"><h3>Controller simulation</h3><StatusBadge value={detail.controllerStatus} /></div>
                    <div className="kv compact">
                      <div><span className="meta-label">Desired</span><div><StatusBadge value={detail.desiredState} /></div></div>
                      <div><span className="meta-label">Actual</span><div><StatusBadge value={detail.actualState} /></div></div>
                      <div><span className="meta-label">Pending command</span><div className="mono">{pendingCommand?.id ?? 'None'}</div></div>
                      <div><span className="meta-label">Last command</span><div className="mono">{lastCommand?.id ?? 'None'}</div></div>
                      <div><span className="meta-label">Last status</span><div>{lastCommand ? <StatusBadge value={lastCommand.status} /> : '—'}</div></div>
                    </div>
                    <div className="form-grid">
                      <label className="span-2"><span>Command ID</span><input value={ackCommandId} onChange={(e) => setAckCommandId(e.target.value)} placeholder="cmd-..." /></label>
                      <label><span>Outcome</span><select value={ackOutcome} onChange={(e) => setAckOutcome(e.target.value as 'ACK' | 'NACK' | 'OFFLINE' | 'DELAYED_ACK')}><option value="ACK">ACK</option><option value="NACK">NACK</option><option value="OFFLINE">OFFLINE</option><option value="DELAYED_ACK">DELAYED_ACK</option></select></label>
                      <label><span>Reported phase</span><select value={ackPhase} onChange={(e) => setAckPhase(e.target.value as SignalPhase)}><option value="GREEN">GREEN</option><option value="YELLOW">YELLOW</option><option value="ALL_RED">ALL_RED</option></select></label>
                      <label className="span-2"><span>Reason (optional)</span><input value={ackReason} onChange={(e) => setAckReason(e.target.value)} /></label>
                    </div>
                    <div className="inline-actions">
                      <button className="btn btn-primary" disabled={ackBusy || !selectedId} onClick={() => void submitControllerAck()}>Send controller response</button>
                    </div>
                    {ackMsg && <div className={`banner ${ackMsg.tone === 'ok' ? 'banner-ok' : 'banner-error'}`}>{ackMsg.text}</div>}
                    <div className="muted small-note">Uses backend controller ACK endpoint. No fake local acknowledgements.</div>
                  </div>
                </div>
              )}
            </div>
          )}

          {page === 'telemetry' && (
            <div className="page-stack">
              <div className="section-head">
                <div><div className="section-kicker">Event ingestion</div><h2>Telemetry simulation</h2><p className="muted">Send real telemetry events to the selected junction. Queue counts update only after backend confirmation.</p></div>
              </div>
              {!selectedId && <div className="panel empty">Select a junction.</div>}
              {selectedId && loadingDetail && !detail && <DetailSkeleton label="Loading telemetry data" />}
              {!(selectedId && loadingDetail && !detail) && selectedId && (
                <div className="detail-grid">
                  <div className="panel">
                    <div className="panel-head"><h3>Send event</h3>{selected && <StatusBadge value={selected.controllerStatus} />}</div>
                    <div className="form-grid">
                      <label><span>Vehicle type</span><select value={telemetryVehicleType} onChange={(e) => setTelemetryVehicleType(e.target.value as VehicleType)}>{VEHICLE_TYPES.map((v) => <option key={v} value={v}>{v}</option>)}</select></label>
                      <label><span>Direction</span><select value={telemetryDirection} onChange={(e) => setTelemetryDirection(e.target.value as Direction)}>{DIRECTIONS.map((d) => <option key={d} value={d}>{d}</option>)}</select></label>
                      <label><span>Vehicle ID</span><input value={telemetryVehicleId} onChange={(e) => setTelemetryVehicleId(e.target.value)} /></label>
                      <label><span>Event type</span><select value={telemetryEventType} onChange={(e) => setTelemetryEventType(e.target.value as TelemetryEventType)}><option value="VEHICLE_ARRIVED">VEHICLE_ARRIVED</option><option value="VEHICLE_CLEARED">VEHICLE_CLEARED</option></select></label>
                    </div>
                    <div className="inline-actions">
                      <button className="btn btn-primary" disabled={telemetryBusy} onClick={() => void submitTelemetry()}>{telemetryBusy ? 'Submitting...' : 'Submit telemetry event'}</button>
                      <button className="btn" disabled={telemetryBusy} onClick={() => void submitTelemetry('VEHICLE_ARRIVED', 'EMERGENCY', telemetryDirection)}><Siren size={14} />Emergency arrival</button>
                    </div>
                    {telemetryMsg && <div className={`banner ${telemetryMsg.tone === 'ok' ? 'banner-ok' : 'banner-error'}`}>{telemetryMsg.text}</div>}
                  </div>
                  <div className="panel">
                    <div className="panel-head"><h3>Recent telemetry actions (this UI session)</h3></div>
                    {recentEvents.length === 0 ? <div className="muted">No telemetry submitted yet.</div> : (
                      <ul className="event-list">
                        {recentEvents.map((e, i) => <li key={i} className={e.tone === 'ok' ? 'event-ok' : 'event-err'}><span className="mono small">{e.at}</span><span>{e.msg}</span></li>)}
                      </ul>
                    )}
                    {detail && <div className="queue-summary-line"><span className="muted">Current total queue (backend):</span> <strong>{detail.queues.totalVehicles}</strong></div>}
                  </div>
                </div>
              )}
            </div>
          )}

          {page === 'audit' && (
            <div className="page-stack">
              <div className="section-head">
                <div><div className="section-kicker">Traceability</div><h2>Audit history</h2><p className="muted">Immutable backend audit records for the selected junction.</p></div>
                <button className="btn" onClick={() => void loadAudit(true)} disabled={!selectedId || auditBusy}><RefreshCw size={14} />Query</button>
              </div>
              {!selectedId && <div className="panel empty">Select a junction.</div>}
              {selectedId && (
                <div className="panel">
                  <div className="filters-grid">
                    <label><span>Event type</span><input value={auditEventType} onChange={(e) => setAuditEventType(e.target.value)} placeholder="e.g. VEHICLE_ARRIVED" /></label>
                    <label><span>Direction</span><select value={auditDirection} onChange={(e) => setAuditDirection(e.target.value)}><option value="">Any</option>{DIRECTIONS.map((d) => <option key={d} value={d}>{d}</option>)}</select></label>
                    <label><span>Mode</span><select value={auditMode} onChange={(e) => setAuditMode(e.target.value)}><option value="">Any</option><option value="AUTO">AUTO</option><option value="MANUAL">MANUAL</option></select></label>
                    <label><span>From</span><input type="datetime-local" value={auditFrom} onChange={(e) => setAuditFrom(e.target.value)} /></label>
                    <label><span>To</span><input type="datetime-local" value={auditTo} onChange={(e) => setAuditTo(e.target.value)} /></label>
                    <label><span>Limit</span><input type="number" min={1} max={200} value={auditLimit} onChange={(e) => setAuditLimit(e.target.value)} /></label>
                  </div>
                  <div className="inline-actions">
                    <button className="btn btn-primary" disabled={auditBusy} onClick={() => void loadAudit(true)}>Apply filters</button>
                    <button className="btn" disabled={auditBusy || auditOffset === 0} onClick={() => { const next = Math.max(0, auditOffset - Number(auditLimit || 25)); setAuditOffset(next); setTimeout(() => void loadAudit(false), 0); }}>Prev</button>
                    <button className="btn" disabled={auditBusy || (auditOffset + Number(auditLimit || 25)) >= auditTotal} onClick={() => { const next = auditOffset + Number(auditLimit || 25); setAuditOffset(next); setTimeout(() => void loadAudit(false), 0); }}>Next</button>
                    <span className="muted">Total: {auditTotal} &middot; Offset: {auditOffset}</span>
                  </div>
                  {auditError && <div className="banner banner-error">{auditError}</div>}
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead><tr><th>Time</th><th>Junction</th><th>Event</th><th>Description</th><th>Metadata</th></tr></thead>
                      <tbody>
                        {auditBusy && auditRows.length === 0 && (
                          <tr><td colSpan={5} style={{ padding: 0, border: 0 }}>
                            <AuditSkeleton />
                          </td></tr>
                        )}
                        {auditBusy && auditRows.length > 0 && <tr><td colSpan={5} className="muted">Refreshing...</td></tr>}
                        {!auditBusy && auditRows.length === 0 && <tr><td colSpan={5} className="muted">No audit records.</td></tr>}
                        {!auditBusy && auditRows.map((row) => (
                          <tr key={row.id}>
                            <td className="mono small">{fmtTime(row.createdAt)}</td>
                            <td className="mono small">{row.junctionId ?? '—'}</td>
                            <td><span className="event-pill">{row.eventType}</span></td>
                            <td>{row.description}</td>
                            <td className="mono small meta-cell">{row.metadata ? JSON.stringify(row.metadata) : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {page === 'settings' && (
            <div className="page-stack">
              <div className="section-head"><div><div className="section-kicker">Configuration</div><h2>System settings</h2><p className="muted">Runtime configuration and integration status.</p></div></div>
              <div className="panel">
                <div className="kv">
                  <div><span className="meta-label">Frontend API base URL</span><div className="mono">{(import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '/api (Vite proxy to localhost:4000)'}</div></div>
                  <div><span className="meta-label">Realtime transport</span><div>Server-Sent Events (SSE) <span className="mono">/api/events/stream</span></div></div>
                  <div><span className="meta-label">SSE status</span><div><StatusBadge value={sseStatus} /> {lastEventAt ? `Last event ${fmtTime(lastEventAt)}` : 'No events received yet'}</div></div>
                  <div><span className="meta-label">Polling fallback</span><div>{sseStatus === 'CONNECTED' && connection === 'connected' ? 'Inactive while SSE is connected' : `Active every ${POLL_FALLBACK_INTERVAL_MS / 1000}s until SSE reconnects`}</div></div>
                  <div><span className="meta-label">Backend health endpoint</span><div className="mono">/api/health</div></div>
                </div>
                <div className="inline-actions" style={{ marginTop: 16 }}>
                  <button className="btn" onClick={async () => { try { const h = await api.get<{status:string;service:string}>('/health'); setGlobalError(null); alert(`Health OK: ${h.service}`); } catch (e) { alert(getErrorMessage(e)); } }}>Test health</button>
                  <button className="btn" onClick={() => void loadJunctions()}><RefreshCw size={14} />Refresh data</button>
                </div>
              </div>
              <div className="panel">
                <div className="panel-head"><h3>Create junction</h3></div>
                <div className="form-grid">
                  <label><span>Junction ID</span><input value={newJunctionId} onChange={(e) => setNewJunctionId(e.target.value)} placeholder="junction-b" /></label>
                  <label><span>Name</span><input value={newJunctionName} onChange={(e) => setNewJunctionName(e.target.value)} placeholder="Factory Junction B" /></label>
                </div>
                <div className="inline-actions">
                  <button className="btn btn-primary" disabled={createBusy} onClick={() => void createJunction()}><Plus size={14} />Create junction</button>
                </div>
                {createMsg && <div className={`banner ${createMsg.tone === 'ok' ? 'banner-ok' : 'banner-error'}`}>{createMsg.text}</div>}
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

