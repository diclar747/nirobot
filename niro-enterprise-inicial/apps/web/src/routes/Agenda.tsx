import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { apiDelete, apiGet, apiPatch, apiPost, ApiError } from '../lib/api';
import { useAlerts } from '../context/AlertContext';
import { EmptyState, LoadingRows, PageHeader, PageShell, Panel, Pill } from '../components/PageKit';
import { Modal } from '../components/Modal';
import type { CalendarEvent, EventCategory, EventStatus } from '../types';
import '../styles/agenda.css';

const TZ = 'America/Asuncion';
type ViewMode = 'month' | 'week' | 'day';

const CATEGORY: Record<EventCategory, { label: string; emoji: string }> = {
  MEETING: { label: 'Reunión', emoji: '🗓️' },
  MEDICATION: { label: 'Medicación', emoji: '💊' },
  TASK: { label: 'Tarea', emoji: '✅' },
  OTHER: { label: 'Actividad', emoji: '🔔' }
};
const WEEKDAYS = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const REMINDER_PRESETS = [
  { min: 0, label: 'A la hora' },
  { min: 10, label: '10 min' },
  { min: 30, label: '30 min' },
  { min: 60, label: '1 hora' },
  { min: 180, label: '3 horas' },
  { min: 1440, label: '1 día' }
];

const pad = (n: number) => String(n).padStart(2, '0');

// --- Fecha/hora en horario de Paraguay (igual que el bot) ---
function pyParts(date: Date) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(date).reduce<Record<string, string>>((a, x) => { a[x.type] = x.value; return a; }, {});
  return { y: +p.year, m: +p.month, d: +p.day, hh: p.hour === '24' ? '00' : p.hour, mm: p.minute };
}
function dayKeyOf(iso: string) { const p = pyParts(new Date(iso)); return `${p.y}-${pad(p.m)}-${pad(p.d)}`; }
function tzOffsetMinutes(date: Date) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(date).reduce<Record<string, string>>((a, x) => { a[x.type] = x.value; return a; }, {});
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour === 24 ? 0 : +p.hour, +p.minute, +p.second);
  return (asUtc - date.getTime()) / 60000;
}
// Hora de pared de Paraguay (YYYY-MM-DD, HH:MM) → instante ISO (UTC).
function pyToUtcISO(dateStr: string, timeStr: string) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const [h, mi] = timeStr.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h || 0, mi || 0, 0);
  const offset = tzOffsetMinutes(new Date(guess));
  return new Date(guess - offset * 60000).toISOString();
}
function timeLabel(iso: string) { const p = pyParts(new Date(iso)); return `${p.hh}:${p.mm}`; }
function longDate(y: number, m: number, d: number) { return `${d} de ${MONTHS[m - 1]} de ${y}`; }

// Lunes = 0 … Domingo = 6
function mondayIndex(y: number, m: number, d: number) { return (new Date(y, m - 1, d).getDay() + 6) % 7; }
function addDays(y: number, m: number, d: number, n: number) { const dt = new Date(y, m - 1, d + n); return { y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate() }; }

function offsetLabel(min: number) {
  if (!min) return 'a la hora';
  if (min % 1440 === 0) return `${min / 1440} día${min / 1440 > 1 ? 's' : ''} antes`;
  if (min % 60 === 0) return `${min / 60} h antes`;
  return `${min} min antes`;
}

type EventTone = 'pending' | 'overdue' | 'done' | 'cancelled';
function eventTone(ev: CalendarEvent): EventTone {
  if (ev.status === 'CANCELLED') return 'cancelled';
  if (ev.status === 'DONE') return 'done';
  return new Date(ev.startAt).getTime() < Date.now() ? 'overdue' : 'pending';
}
const TONE_PILL: Record<EventTone, { label: string; tone: 'success' | 'danger' | 'primary' | 'neutral' }> = {
  pending: { label: 'Pendiente', tone: 'success' },
  overdue: { label: 'Vencida', tone: 'danger' },
  done: { label: 'Hecha', tone: 'primary' },
  cancelled: { label: 'Cancelada', tone: 'neutral' }
};

interface FormState {
  id: string | null;
  title: string;
  category: EventCategory;
  date: string;
  time: string;
  allDay: boolean;
  location: string;
  description: string;
  reminders: number[];
  status: EventStatus;
}

function emptyForm(dateStr: string): FormState {
  return { id: null, title: '', category: 'MEETING', date: dateStr, time: '09:00', allDay: false, location: '', description: '', reminders: [30], status: 'SCHEDULED' };
}

export function Agenda() {
  const { notify, confirm } = useAlerts();
  const [view, setView] = useState<ViewMode>('month');
  const [cursor, setCursor] = useState(() => { const p = pyParts(new Date()); return { y: p.y, m: p.m, d: p.d }; });
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);

  const today = useMemo(() => { const p = pyParts(new Date()); return `${p.y}-${pad(p.m)}-${pad(p.d)}`; }, []);

  // Rango a pedir según la vista (con margen).
  const range = useMemo(() => {
    if (view === 'month') {
      const from = new Date(cursor.y, cursor.m - 1 - 1, 1);
      const to = new Date(cursor.y, cursor.m - 1 + 2, 1);
      return { from: from.toISOString(), to: to.toISOString() };
    }
    if (view === 'week') {
      const start = addDays(cursor.y, cursor.m, cursor.d, -mondayIndex(cursor.y, cursor.m, cursor.d) - 7);
      const from = new Date(start.y, start.m - 1, start.d);
      return { from: from.toISOString(), to: new Date(from.getTime() + 21 * 86400000).toISOString() };
    }
    const from = new Date(cursor.y, cursor.m - 1, cursor.d - 2);
    return { from: from.toISOString(), to: new Date(from.getTime() + 5 * 86400000).toISOString() };
  }, [view, cursor]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiGet<{ events: CalendarEvent[] }>(`/api/org/agenda?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`);
      setEvents(res.events || []);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo cargar la agenda', { tone: 'error' });
    } finally {
      setLoading(false);
    }
  }, [range, notify]);

  useEffect(() => { void load(); }, [load]);

  const byDay = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const ev of events) {
      const key = dayKeyOf(ev.startAt);
      const list = map.get(key) || [];
      list.push(ev);
      map.set(key, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.startAt.localeCompare(b.startAt));
    return map;
  }, [events]);

  const navigate = (dir: -1 | 0 | 1) => {
    if (dir === 0) { const p = pyParts(new Date()); setCursor({ y: p.y, m: p.m, d: p.d }); return; }
    if (view === 'month') { const dt = new Date(cursor.y, cursor.m - 1 + dir, 1); setCursor({ y: dt.getFullYear(), m: dt.getMonth() + 1, d: 1 }); return; }
    const step = view === 'week' ? 7 : 1;
    setCursor(addDays(cursor.y, cursor.m, cursor.d, dir * step));
  };

  const openNew = (dateStr: string) => setModal(emptyForm(dateStr));
  const openEdit = (ev: CalendarEvent) => {
    const p = pyParts(new Date(ev.startAt));
    setModal({
      id: ev.id, title: ev.title, category: ev.category, date: `${p.y}-${pad(p.m)}-${pad(p.d)}`, time: `${p.hh}:${p.mm}`,
      allDay: ev.allDay, location: ev.location || '', description: ev.description || '',
      reminders: ev.reminders.map((r) => r.offsetMinutes), status: ev.status
    });
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!modal) return;
    if (!modal.title.trim()) { notify('Poné un título', { tone: 'error' }); return; }
    setSaving(true);
    try {
      const startAt = pyToUtcISO(modal.date, modal.allDay ? '09:00' : modal.time);
      const body = {
        title: modal.title.trim(), category: modal.category, startAt, allDay: modal.allDay,
        location: modal.location.trim() || undefined, description: modal.description.trim() || undefined,
        reminders: Array.from(new Set(modal.reminders)).sort((a, b) => a - b)
      };
      if (modal.id) {
        await apiPatch(`/api/org/agenda/${modal.id}`, { ...body, status: modal.status });
        notify('Actividad actualizada', { tone: 'success' });
      } else {
        await apiPost('/api/org/agenda', body);
        notify('Actividad agendada', { tone: 'success' });
      }
      setModal(null);
      await load();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo guardar', { tone: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const setStatus = async (status: EventStatus) => {
    if (!modal?.id) return;
    setSaving(true);
    try {
      await apiPatch(`/api/org/agenda/${modal.id}`, { status });
      notify(status === 'DONE' ? 'Marcada como hecha' : 'Actividad cancelada', { tone: 'success' });
      setModal(null);
      await load();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo actualizar', { tone: 'error' });
    } finally { setSaving(false); }
  };

  const remove = async () => {
    if (!modal?.id) return;
    const ok = await confirm({ message: '¿Eliminar esta actividad?', tone: 'danger', confirmLabel: 'Eliminar' });
    if (!ok) return;
    setSaving(true);
    try {
      await apiDelete(`/api/org/agenda/${modal.id}`);
      notify('Actividad eliminada', { tone: 'success' });
      setModal(null);
      await load();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo eliminar', { tone: 'error' });
    } finally { setSaving(false); }
  };

  const title = view === 'month'
    ? `${MONTHS[cursor.m - 1]} ${cursor.y}`
    : view === 'week'
      ? `Semana del ${(() => { const s = addDays(cursor.y, cursor.m, cursor.d, -mondayIndex(cursor.y, cursor.m, cursor.d)); return longDate(s.y, s.m, s.d); })()}`
      : longDate(cursor.y, cursor.m, cursor.d);

  return (
    <PageShell>
      <PageHeader
        title="Agenda"
        subtitle="Tus reuniones, tareas y recordatorios. Escribite a tu propio WhatsApp y Niro los agenda solo."
        actions={<button type="button" className="btn primary" onClick={() => openNew(today)}>+ Nueva actividad</button>}
      />

      <Panel flush>
        <div className="agenda-toolbar">
          <div className="agenda-nav">
            <button type="button" className="btn secondary small" onClick={() => navigate(-1)} aria-label="Anterior">‹</button>
            <button type="button" className="btn secondary small" onClick={() => navigate(0)}>Hoy</button>
            <button type="button" className="btn secondary small" onClick={() => navigate(1)} aria-label="Siguiente">›</button>
            <strong className="agenda-title">{title}</strong>
          </div>
          <div className="agenda-views">
            {(['month', 'week', 'day'] as ViewMode[]).map((v) => (
              <button key={v} type="button" className={`agenda-view-btn ${view === v ? 'active' : ''}`} onClick={() => setView(v)}>
                {v === 'month' ? 'Mes' : v === 'week' ? 'Semana' : 'Día'}
              </button>
            ))}
          </div>
        </div>

        {loading ? (
          <div style={{ padding: 16 }}><LoadingRows rows={6} /></div>
        ) : view === 'month' ? (
          <MonthGrid cursor={cursor} today={today} byDay={byDay} onDay={openNew} onEvent={openEdit} />
        ) : view === 'week' ? (
          <WeekView cursor={cursor} today={today} byDay={byDay} onDay={openNew} onEvent={openEdit} />
        ) : (
          <DayView cursor={cursor} byDay={byDay} onNew={openNew} onEvent={openEdit} />
        )}
      </Panel>

      {modal && (
        <Modal title={modal.id ? 'Editar actividad' : 'Nueva actividad'} onClose={() => setModal(null)} className="agenda-modal">
          <form onSubmit={save} className="agenda-form">
            <label className="field">
              <span>Título</span>
              <input className="input" value={modal.title} onChange={(e) => setModal({ ...modal, title: e.target.value })} placeholder="Ej: Reunión con Ramón" autoFocus />
            </label>
            <div className="agenda-form-row">
              <label className="field">
                <span>Tipo</span>
                <select className="input" value={modal.category} onChange={(e) => setModal({ ...modal, category: e.target.value as EventCategory })}>
                  {(Object.keys(CATEGORY) as EventCategory[]).map((c) => <option key={c} value={c}>{CATEGORY[c].emoji} {CATEGORY[c].label}</option>)}
                </select>
              </label>
              <label className="field">
                <span>Fecha</span>
                <input className="input" type="date" value={modal.date} onChange={(e) => setModal({ ...modal, date: e.target.value })} />
              </label>
              <label className="field agenda-time-field">
                <span>Hora</span>
                <input className="input" type="time" value={modal.time} disabled={modal.allDay} onChange={(e) => setModal({ ...modal, time: e.target.value })} />
              </label>
            </div>
            <label className="agenda-check">
              <input type="checkbox" checked={modal.allDay} onChange={(e) => setModal({ ...modal, allDay: e.target.checked })} />
              <span>Todo el día</span>
            </label>
            <label className="field">
              <span>Lugar <small>(opcional)</small></span>
              <input className="input" value={modal.location} onChange={(e) => setModal({ ...modal, location: e.target.value })} placeholder="Ej: Oficina, Zoom…" />
            </label>
            <div className="field">
              <span>Avisarme</span>
              <div className="agenda-reminders">
                {REMINDER_PRESETS.map((r) => {
                  const on = modal.reminders.includes(r.min);
                  return (
                    <button key={r.min} type="button" className={`agenda-chip ${on ? 'on' : ''}`}
                      onClick={() => setModal({ ...modal, reminders: on ? modal.reminders.filter((m) => m !== r.min) : [...modal.reminders, r.min] })}>
                      {r.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <label className="field">
              <span>Notas <small>(opcional)</small></span>
              <textarea className="input" rows={2} value={modal.description} onChange={(e) => setModal({ ...modal, description: e.target.value })} />
            </label>

            <div className="agenda-modal-actions">
              <div className="agenda-modal-left">
                {modal.id && modal.status !== 'DONE' && <button type="button" className="btn secondary small" disabled={saving} onClick={() => setStatus('DONE')}>✓ Hecha</button>}
                {modal.id && modal.status !== 'CANCELLED' && <button type="button" className="btn secondary small" disabled={saving} onClick={() => setStatus('CANCELLED')}>Cancelar actividad</button>}
                {modal.id && <button type="button" className="btn danger small" disabled={saving} onClick={remove}>Eliminar</button>}
              </div>
              <div className="agenda-modal-right">
                <button type="button" className="btn secondary" onClick={() => setModal(null)}>Cerrar</button>
                <button type="submit" className="btn primary" disabled={saving}>{saving ? 'Guardando…' : modal.id ? 'Guardar' : 'Agendar'}</button>
              </div>
            </div>
          </form>
        </Modal>
      )}
    </PageShell>
  );
}

function EventChip({ ev, onClick }: { ev: CalendarEvent; onClick: () => void }) {
  const tone = eventTone(ev);
  return (
    <button type="button" className={`agenda-event tone-${tone}`} onClick={(e) => { e.stopPropagation(); onClick(); }} title={ev.title}>
      {!ev.allDay && <span className="agenda-event-time">{timeLabel(ev.startAt)}</span>}
      <span className="agenda-event-emoji">{CATEGORY[ev.category].emoji}</span>
      <span className="agenda-event-title">{ev.title}</span>
    </button>
  );
}

function MonthGrid({ cursor, today, byDay, onDay, onEvent }: { cursor: { y: number; m: number; d: number }; today: string; byDay: Map<string, CalendarEvent[]>; onDay: (d: string) => void; onEvent: (e: CalendarEvent) => void }) {
  const firstIdx = mondayIndex(cursor.y, cursor.m, 1);
  const start = addDays(cursor.y, cursor.m, 1, -firstIdx);
  const cells = Array.from({ length: 42 }, (_, i) => addDays(start.y, start.m, start.d, i));
  return (
    <div className="agenda-month">
      <div className="agenda-month-head">{WEEKDAYS.map((w) => <div key={w}>{w}</div>)}</div>
      <div className="agenda-month-grid">
        {cells.map((c) => {
          const key = `${c.y}-${pad(c.m)}-${pad(c.d)}`;
          const list = byDay.get(key) || [];
          const outside = c.m !== cursor.m;
          return (
            <div key={key} className={`agenda-cell ${outside ? 'outside' : ''} ${key === today ? 'today' : ''}`} onClick={() => onDay(key)}>
              <div className="agenda-cell-num">{c.d}</div>
              <div className="agenda-cell-events">
                {list.slice(0, 4).map((ev) => <EventChip key={ev.id} ev={ev} onClick={() => onEvent(ev)} />)}
                {list.length > 4 && <span className="agenda-more">+{list.length - 4} más</span>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function WeekView({ cursor, today, byDay, onDay, onEvent }: { cursor: { y: number; m: number; d: number }; today: string; byDay: Map<string, CalendarEvent[]>; onDay: (d: string) => void; onEvent: (e: CalendarEvent) => void }) {
  const start = addDays(cursor.y, cursor.m, cursor.d, -mondayIndex(cursor.y, cursor.m, cursor.d));
  const days = Array.from({ length: 7 }, (_, i) => addDays(start.y, start.m, start.d, i));
  return (
    <div className="agenda-week">
      {days.map((c, i) => {
        const key = `${c.y}-${pad(c.m)}-${pad(c.d)}`;
        const list = byDay.get(key) || [];
        return (
          <div key={key} className={`agenda-week-col ${key === today ? 'today' : ''}`}>
            <div className="agenda-week-head" onClick={() => onDay(key)}>
              <span className="agenda-week-dow">{WEEKDAYS[i]}</span>
              <span className="agenda-week-num">{c.d}</span>
            </div>
            <div className="agenda-week-body">
              {list.length === 0 ? <span className="agenda-week-empty">—</span> : list.map((ev) => <EventChip key={ev.id} ev={ev} onClick={() => onEvent(ev)} />)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function DayView({ cursor, byDay, onNew, onEvent }: { cursor: { y: number; m: number; d: number }; byDay: Map<string, CalendarEvent[]>; onNew: (d: string) => void; onEvent: (e: CalendarEvent) => void }) {
  const key = `${cursor.y}-${pad(cursor.m)}-${pad(cursor.d)}`;
  const list = byDay.get(key) || [];
  return (
    <div className="agenda-day">
      {list.length === 0 ? (
        <EmptyState icon="📅" title="Sin actividades este día" text="Agendá algo o escribite a tu propio WhatsApp." action={<button type="button" className="btn primary" onClick={() => onNew(key)}>+ Nueva actividad</button>} />
      ) : (
        <ul className="agenda-day-list">
          {list.map((ev) => {
            const tone = eventTone(ev);
            return (
              <li key={ev.id} className={`agenda-day-item tone-${tone}`} onClick={() => onEvent(ev)}>
                <div className="agenda-day-time">{ev.allDay ? 'Todo el día' : timeLabel(ev.startAt)}</div>
                <div className="agenda-day-main">
                  <div className="agenda-day-title">{CATEGORY[ev.category].emoji} {ev.title}</div>
                  <div className="agenda-day-meta">
                    <Pill tone={TONE_PILL[tone].tone}>{TONE_PILL[tone].label}</Pill>
                    {ev.location && <span className="agenda-day-loc">📍 {ev.location}</span>}
                    {ev.reminders[0] && <span className="agenda-day-rem">🔔 {offsetLabel(ev.reminders[0].offsetMinutes)}</span>}
                    {ev.reminders.some((r) => r.status === 'FAILED') && <span className="agenda-day-rem" title="WhatsApp estaba desconectado y no había notificaciones activas">⚠️ Un aviso no se pudo mandar</span>}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
