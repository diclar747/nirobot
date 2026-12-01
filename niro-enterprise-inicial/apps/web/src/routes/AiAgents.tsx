import { ChangeEvent, FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiDelete, apiGet, apiPatch, apiPost, ApiError } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { useAlerts } from '../context/AlertContext';
import { Modal } from '../components/Modal';
import { EmptyState, LoadingRows, PageHeader, PageShell, Panel, Pill, StatCard, StatGrid } from '../components/PageKit';
import type { AiAgent, AiAgentCategory, AiChatTurn, AiStatus, AiUsageByAgent, AiUsageSummary } from '../types';
import { Ui } from '../components/Ui';
import '../styles/ai-agents.css';

const CATEGORY_LABEL: Record<AiAgentCategory, string> = {
  CHAT: 'Chat general',
  CODING: 'Programación',
  RESEARCH: 'Investigación'
};

// Mismos topes que el servidor (se usan si /status todavía no los devolvió).
const DEFAULT_LIMITS = { systemPrompt: 20000, knowledge: 30000 };

const nf = new Intl.NumberFormat('es-PY');

// El bot de WhatsApp se maneja desde el flujo (/bot): publicado, encendido en algún número de negocio y con un
// bloque IA. Acá se muestra ese estado real y qué agente responde.
function botCard(status: AiStatus | null, agents: AiAgent[]): { value: string; hint: ReactNode; tone: 'success' | 'neutral' | 'warning' } {
  const bot = status?.bot;
  if (!bot) return { value: '—', hint: 'Se configura en Bot', tone: 'neutral' };
  const open = <Link to="/bot">Abrir Bot</Link>;
  if (!bot.published) return { value: 'Apagado', hint: <>El flujo no está publicado · {open}</>, tone: 'neutral' };
  if (bot.activeLines === 0) return { value: 'Apagado', hint: <>No está encendido en ningún número · {open}</>, tone: 'neutral' };
  if (bot.aiNodes === 0) return { value: 'Sin IA', hint: <>Encendido, pero el flujo no tiene bloque IA · {open}</>, tone: 'warning' };
  const names = bot.agentIds.map((id) => agents.find((a) => a.id === id)?.name).filter(Boolean) as string[];
  const lines = `${bot.activeLines} ${bot.activeLines === 1 ? 'número' : 'números'}`;
  if (names.length) return { value: 'Activado', hint: <>Responde como {names.join(', ')} · {lines}</>, tone: 'success' };
  return { value: 'Activado', hint: <>Con la IA general, sin agente · elegilo en {open}</>, tone: 'warning' };
}
function formatGs(value: number | null | undefined) {
  if (value === null || value === undefined) return '—';
  return `Gs. ${nf.format(Math.round(value))}`;
}

function AgentIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="9" width="18" height="11" rx="2" />
      <circle cx="8.5" cy="14.5" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="15.5" cy="14.5" r="1.4" fill="currentColor" stroke="none" />
      <path d="M12 9V5" />
      <circle cx="12" cy="3.5" r="1.5" />
    </svg>
  );
}

export function AiAgents() {
  const { user } = useAuth();
  const { confirm, notify } = useAlerts();
  // Crear/editar/eliminar: mismos roles que exige el servidor. Probar: cualquiera con acceso a la pantalla.
  const canManage = user ? ['OWNER', 'ADMIN', 'SUPERVISOR'].includes(user.role) : false;

  const [status, setStatus] = useState<AiStatus | null>(null);
  const [agents, setAgents] = useState<AiAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<AiAgent | 'new' | null>(null);
  const [chatAgent, setChatAgent] = useState<AiAgent | null>(null);
  const [usageDays, setUsageDays] = useState(30);
  const [usage, setUsage] = useState<AiUsageSummary | null>(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageError, setUsageError] = useState(false);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const [statusRes, agentsRes] = await Promise.all([
        apiGet<AiStatus>('/api/org/ai/status'),
        apiGet<{ agents: AiAgent[] }>('/api/org/ai/agents')
      ]);
      setStatus(statusRes);
      setAgents(agentsRes.agents);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudieron cargar los agentes de IA');
    } finally {
      setLoading(false);
    }
  }

  const loadUsage = useCallback(async () => {
    setUsageLoading(true);
    try {
      setUsage(await apiGet<AiUsageSummary>(`/api/org/ai/usage/summary?days=${usageDays}`));
      setUsageError(false);
    } catch {
      setUsageError(true);
    } finally {
      setUsageLoading(false);
    }
  }, [usageDays]);

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    loadUsage();
  }, [loadUsage]);

  async function removeAgent(agent: AiAgent) {
    const inBot = status?.bot?.agentIds.includes(agent.id);
    const accepted = await confirm({
      title: 'Eliminar agente',
      message: `¿Eliminar el agente “${agent.name}”? Deja de aparecer y ya no se puede usar. El historial de uso y costo se conserva.${inBot ? ' Ojo: el bot de WhatsApp lo está usando; después de eliminarlo va a responder con la IA general hasta que elijas otro agente en Bot.' : ''}`,
      confirmLabel: 'Eliminar agente',
      tone: 'danger'
    });
    if (!accepted) return;
    try {
      await apiDelete(`/api/org/ai/agents/${agent.id}`);
      setAgents((prev) => prev.filter((a) => a.id !== agent.id));
      notify(`Se eliminó el agente “${agent.name}”.`, { tone: 'success' });
      loadUsage();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo eliminar el agente', { tone: 'error' });
    }
  }

  const usageByAgent = new Map<string, AiUsageByAgent>((usage?.byAgent || []).map((row) => [row.agentId, row]));
  const limits = status?.limits || DEFAULT_LIMITS;
  const bot = botCard(status, agents);

  return (
    <PageShell>
      <PageHeader tone="fuchsia" hero={{ eyebrow: 'Inteligencia artificial', title: 'Agentes que trabajan por vos.', text: 'Creá agentes con su propio prompt y probá sus respuestas antes de llevarlas al bot de WhatsApp.', features: [{ icon: 'sparkles', label: 'Prompts a medida' }, { icon: 'chat', label: 'Pruebas en vivo' }, { icon: 'bot', label: 'Listos para el bot' }], art: ['sparkles', 'bot', 'chat'] }}
        icon={<AgentIcon />}
        title="Agentes IA"
        subtitle="Agentes con su propio prompt, potenciados por la API de Niro IA. Se usan para tareas puntuales o para probar respuestas antes de llevarlas al bot de WhatsApp."
        actions={
          canManage && (
            <button className="btn" onClick={() => setEditing('new')}>
              + Nuevo agente
            </button>
          )
        }
      />

      {error && <div className="alert error">{error}</div>}

      {status && !status.configured && (
        <div className="alert error">
          Falta configurar la API key de Niro IA en el servidor (<code>NIRO_AI_API_KEY</code>). Los agentes no van a poder
          responder hasta que se configure.
        </div>
      )}

      <StatGrid>
        <StatCard
          label="Estado de la API"
          value={status ? (status.configured ? 'Conectada' : 'Sin configurar') : '—'}
          hint="niro.cnid.com.py"
          tone={status?.configured ? 'success' : 'danger'}
          icon={<AgentIcon />}
        />
        <StatCard label="Bot de WhatsApp" value={bot.value} hint={bot.hint} tone={bot.tone} icon={<AgentIcon />} />
        <StatCard label="Agentes propios" value={loading ? '—' : agents.length} hint="Creados en esta organización" tone="violet" icon={<AgentIcon />} />
        <StatCard
          label="Uso de IA (24 h)"
          value={usage && usage.dailyLimit ? `${nf.format(usage.usedLast24h)} / ${nf.format(usage.dailyLimit)}` : '—'}
          hint="Llamadas en las últimas 24 h / tope diario"
          tone={usage && usage.dailyLimit && usage.usedLast24h >= usage.dailyLimit * 0.8 ? 'warning' : 'primary'}
          icon={<Ui name="zap" size={18} />}
        />
      </StatGrid>

      <Panel flush title="Tus agentes">
        {loading ? (
          <LoadingRows rows={3} />
        ) : agents.length === 0 ? (
          <EmptyState
            icon={<AgentIcon />}
            title="Todavía no creaste ningún agente"
            text="Un agente tiene su propio prompt (personalidad + instrucciones) y la información que necesita (precios, horarios, productos). Podés conversar con él para probarlo."
            action={
              canManage && (
                <button className="btn" onClick={() => setEditing('new')}>
                  + Crear el primero
                </button>
              )
            }
          />
        ) : (
          <div className="page-card-grid" style={{ padding: 16 }}>
            {agents.map((a) => {
              const agentUsage = usageByAgent.get(a.id);
              return (
                <div className="page-card" key={a.id}>
                  <div className="row between" style={{ alignItems: 'flex-start', gap: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <h3 className="page-card-title">{a.name}</h3>
                      <p className="page-card-text">{a.description || 'Sin descripción'}</p>
                    </div>
                    <div className="ai-agent-pills">
                      {status?.bot?.agentIds.includes(a.id) && <Pill tone="success">En el bot</Pill>}
                      <Pill tone="primary">{CATEGORY_LABEL[a.category] || a.category}</Pill>
                    </div>
                  </div>
                  <div className="ai-agent-meta">
                    <span title="Largo del prompt que se envía en cada mensaje (instrucciones + información)">
                      <Ui name="note" size={13} /> {nf.format(a.promptChars)} caracteres
                      {a.knowledge ? ' · con información' : ''}
                    </span>
                    <span title={`Uso en los últimos ${usageDays} días`}>
                      <Ui name="chart" size={13} />{' '}
                      {agentUsage
                        ? `${nf.format(agentUsage.calls)} ${agentUsage.calls === 1 ? 'mensaje' : 'mensajes'} · ${formatGs(agentUsage.avgCost)} c/u`
                        : `Sin uso en ${usageDays} días`}
                    </span>
                  </div>
                  <div className="page-card-footer">
                    {canManage && (
                      <>
                        <button className="btn secondary small" onClick={() => setEditing(a)}>
                          <Ui name="edit" size={14} /> Editar
                        </button>
                        <button className="btn secondary small danger-text" onClick={() => removeAgent(a)}>
                          <Ui name="trash" size={14} /> Eliminar
                        </button>
                      </>
                    )}
                    <button className="btn secondary small" style={{ marginLeft: 'auto' }} onClick={() => setChatAgent(a)}>
                      <Ui name="chat" size={14} /> Probar
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Panel>

      <UsagePanel summary={usage} loading={usageLoading} failed={usageError} days={usageDays} onDaysChange={setUsageDays} />

      {editing && (
        <AgentFormModal
          agent={editing === 'new' ? null : editing}
          limits={limits}
          avgCost={editing !== 'new' ? usageByAgent.get(editing.id)?.avgCost ?? null : null}
          onClose={() => setEditing(null)}
          onSaved={(saved, isNew) => {
            setEditing(null);
            setAgents((prev) => (isNew ? [...prev, saved] : prev.map((a) => (a.id === saved.id ? saved : a))));
            notify(isNew ? `Se creó el agente “${saved.name}”.` : `Se guardaron los cambios de “${saved.name}”.`, { tone: 'success' });
          }}
        />
      )}

      {chatAgent && (
        <AgentChatModal
          agent={chatAgent}
          onClose={() => {
            setChatAgent(null);
            loadUsage();
          }}
        />
      )}
    </PageShell>
  );
}

function UsagePanel({
  summary,
  loading,
  failed,
  days,
  onDaysChange
}: {
  summary: AiUsageSummary | null;
  loading: boolean;
  failed: boolean;
  days: number;
  onDaysChange: (days: number) => void;
}) {
  return (
    <Panel
      flush
      title="Uso de IA"
      actions={
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => onDaysChange(Number(e.target.value))} aria-label="Período">
          <option value={7}>Últimos 7 días</option>
          <option value={30}>Últimos 30 días</option>
          <option value={90}>Últimos 90 días</option>
        </select>
      }
    >
      {loading && !summary ? (
        <LoadingRows rows={2} />
      ) : failed && !summary ? (
        <div className="alert error" style={{ margin: 16 }}>No se pudo cargar el uso de IA. Probá recargar la página.</div>
      ) : !summary || summary.totalCalls === 0 ? (
        <EmptyState icon={<AgentIcon />} title="Todavía no hay uso registrado" text="Cada llamada a la IA (bot, agentes, transcripción, OCR, imágenes) va a aparecer acá." />
      ) : (
        <div style={{ padding: 16 }}>
          <div className="ai-usage-totals">
            <div>
              <span>Llamadas</span>
              <strong>{nf.format(summary.totalCalls)}</strong>
            </div>
            <div>
              <span>Costo informado</span>
              <strong>{formatGs(summary.totalCost)}</strong>
            </div>
            <div>
              <span>Período</span>
              <strong>{summary.days} días</strong>
            </div>
          </div>

          <div className="page-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Tipo</th>
                  <th className="num">Llamadas</th>
                  <th className="num">Costo total</th>
                  <th className="num">Promedio por llamada</th>
                </tr>
              </thead>
              <tbody>
                {summary.byKind.map((k) => (
                  <tr key={k.kind}>
                    <td>{k.label}</td>
                    <td className="num">{nf.format(k.calls)}</td>
                    <td className="num">
                      {k.cost === null ? <span className="page-muted">No informado</span> : formatGs(k.cost)}
                      {k.cost !== null && k.callsWithoutCost > 0 && (
                        <div className="page-muted" style={{ fontSize: 11 }}>+{nf.format(k.callsWithoutCost)} sin costo informado</div>
                      )}
                    </td>
                    <td className="num">{formatGs(k.avgCost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {summary.byAgent.length > 0 && (
            <>
              <h3 className="ai-usage-subtitle">Por agente</h3>
              <div className="page-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Agente</th>
                      <th className="num">Mensajes</th>
                      <th className="num">Costo total</th>
                      <th className="num">Promedio por mensaje</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.byAgent.map((a) => (
                      <tr key={a.agentId}>
                        <td>
                          {a.name} {a.deleted && <Pill tone="neutral">Eliminado</Pill>}
                        </td>
                        <td className="num">{nf.format(a.calls)}</td>
                        <td className="num">{formatGs(a.cost)}</td>
                        <td className="num">{formatGs(a.avgCost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          <p className="page-muted" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
            El costo es el que descuenta Niro IA de la wallet en cada llamada (en guaraníes).
            {summary.callsWithoutCost > 0 &&
              ` ${nf.format(summary.callsWithoutCost)} llamadas (por ejemplo, las respuestas del bot) no informan su costo en la API, así que no están sumadas: el detalle exacto está en la wallet de Niro IA.`}{' '}
            El uso de chat con agentes por agente se registra desde esta versión; los mensajes anteriores figuran solo en el total por tipo.
          </p>
        </div>
      )}
    </Panel>
  );
}

const KNOWLEDGE_FILE_TYPES = '.txt,.md,.csv,.json,text/plain,text/markdown,text/csv';

function AgentFormModal({
  agent,
  limits,
  avgCost,
  onClose,
  onSaved
}: {
  agent: AiAgent | null;
  limits: { systemPrompt: number; knowledge: number };
  avgCost: number | null;
  onClose: () => void;
  onSaved: (agent: AiAgent, isNew: boolean) => void;
}) {
  const isNew = !agent;
  const [name, setName] = useState(agent?.name || '');
  const [description, setDescription] = useState(agent?.description || '');
  const [category, setCategory] = useState<AiAgentCategory>(agent?.category || 'CHAT');
  const [systemPrompt, setSystemPrompt] = useState(agent?.systemPrompt || '');
  const [knowledge, setKnowledge] = useState(agent?.knowledge || '');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const { confirm } = useAlerts();

  const dirty =
    name !== (agent?.name || '') ||
    description !== (agent?.description || '') ||
    category !== (agent?.category || 'CHAT') ||
    systemPrompt !== (agent?.systemPrompt || '') ||
    knowledge !== (agent?.knowledge || '');

  // Un clic fuera de la ventana la cierra: con prompts largos, no perder lo escrito sin avisar.
  async function requestClose() {
    if (submitting) return;
    if (dirty && !(await confirm({ title: 'Descartar cambios', message: 'Hay cambios sin guardar en este agente. ¿Cerrar igual?', confirmLabel: 'Descartar', tone: 'danger' }))) return;
    onClose();
  }

  const totalChars = systemPrompt.trim().length + (knowledge.trim() ? knowledge.trim().length + 100 : 0);
  const promptChanged =
    !isNew && (systemPrompt.trim() !== agent.systemPrompt.trim() || knowledge.trim() !== agent.knowledge.trim() || category !== agent.category);

  async function loadFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setError('El archivo es demasiado grande. Usá un .txt de hasta 2 MB.');
      return;
    }
    const text = (await file.text()).replace(/\r\n/g, '\n').trim();
    if (!text) {
      setError('El archivo está vacío o no es de texto.');
      return;
    }
    const merged = knowledge.trim() ? `${knowledge.trim()}\n\n${text}` : text;
    if (merged.length > limits.knowledge) {
      setError(`Con ese archivo la información pasaría de ${nf.format(limits.knowledge)} caracteres (${nf.format(merged.length)}). Resumilo o quitá lo que no haga falta.`);
      return;
    }
    setError(null);
    setKnowledge(merged);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const payload = { name, description: description.trim() || (isNew ? undefined : null), category, systemPrompt, knowledge };
      const res = isNew
        ? await apiPost<{ agent: AiAgent }>('/api/org/ai/agents', payload)
        : await apiPatch<{ agent: AiAgent }>(`/api/org/ai/agents/${agent.id}`, payload);
      onSaved(res.agent, isNew);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : isNew ? 'No se pudo crear el agente' : 'No se pudieron guardar los cambios');
    } finally {
      setSubmitting(false);
    }
  }

  const promptOver = systemPrompt.length > limits.systemPrompt;
  const knowledgeOver = knowledge.length > limits.knowledge;

  return (
    <Modal title={isNew ? 'Nuevo agente IA' : `Editar: ${agent.name}`} onClose={requestClose} className="ai-agent-modal">
      {error && <div className="alert error">{error}</div>}
      <form onSubmit={handleSubmit}>
        <div className="ai-agent-form-row">
          <div className="field">
            <label htmlFor="agent-name">Nombre</label>
            <input id="agent-name" className="input" required minLength={2} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Asesor Legal" />
          </div>
          <div className="field">
            <label htmlFor="agent-category">Categoría</label>
            <select id="agent-category" className="input" value={category} onChange={(e) => setCategory(e.target.value as AiAgentCategory)}>
              <option value="CHAT">Chat general</option>
              <option value="CODING">Programación</option>
              <option value="RESEARCH">Investigación</option>
            </select>
          </div>
        </div>
        <div className="field">
          <label htmlFor="agent-desc">Descripción (opcional)</label>
          <input
            id="agent-desc"
            className="input"
            maxLength={500}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Responde consultas legales básicas"
          />
        </div>
        <div className="field">
          <div className="ai-agent-label-row">
            <label htmlFor="agent-prompt">Instrucciones (system prompt)</label>
            <span className={`ai-agent-counter ${promptOver ? 'over' : ''}`}>
              {nf.format(systemPrompt.length)} / {nf.format(limits.systemPrompt)}
            </span>
          </div>
          <textarea
            id="agent-prompt"
            className="input ai-agent-textarea"
            rows={10}
            required
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
            placeholder={'Sos un asesor legal experto en derecho paraguayo.\n\nPERSONALIDAD\n- Respondé de forma clara y cercana.\n\nREGLAS\n- Citá la normativa relevante.\n- Si no sabés algo, decilo.'}
          />
          <p className="ai-agent-hint">Quién es el agente, cómo habla, qué pasos sigue y qué no debe hacer.</p>
        </div>
        <div className="field">
          <div className="ai-agent-label-row">
            <label htmlFor="agent-knowledge">Información para el agente (opcional)</label>
            <span className={`ai-agent-counter ${knowledgeOver ? 'over' : ''}`}>
              {nf.format(knowledge.length)} / {nf.format(limits.knowledge)}
            </span>
          </div>
          <textarea
            id="agent-knowledge"
            className="input ai-agent-textarea"
            rows={8}
            value={knowledge}
            onChange={(e) => setKnowledge(e.target.value)}
            placeholder={'Productos y precios, horarios, direcciones, formas de pago, envíos, preguntas frecuentes…\n\nEj.: Magnesio + Inositol x 60 cápsulas — 150.000 Gs. Envío gratis en Asunción.'}
          />
          <div className="ai-agent-label-row">
            <p className="ai-agent-hint">El agente usa esta información para responder y no debería inventar lo que no esté acá.</p>
            <button type="button" className="btn secondary small" onClick={() => fileRef.current?.click()}>
              <Ui name="paperclip" size={14} /> Cargar desde .txt
            </button>
            <input ref={fileRef} type="file" accept={KNOWLEDGE_FILE_TYPES} hidden onChange={loadFile} />
          </div>
        </div>

        <div className={`ai-agent-cost-note ${totalChars > 15000 ? 'warn' : ''}`}>
          <Ui name="info" size={14} />
          <span>
            Prompt total: <strong>{nf.format(totalChars)} caracteres</strong>. Se envía completo en cada mensaje, así que cuanto más largo, más
            cuesta cada respuesta.
            {avgCost !== null && <> Este agente viene costando en promedio <strong>{formatGs(avgCost)}</strong> por mensaje.</>}
            {promptChanged && ' Al guardar, las pruebas nuevas usan las instrucciones actualizadas.'}
          </span>
        </div>

        <div className="ai-agent-actions">
          <button type="button" className="btn secondary" onClick={requestClose} disabled={submitting}>
            Cancelar
          </button>
          <button className="btn" type="submit" disabled={submitting || promptOver || knowledgeOver}>
            {submitting ? (isNew ? 'Creando…' : 'Guardando…') : isNew ? 'Crear agente' : 'Guardar cambios'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function AgentChatModal({ agent, onClose }: { agent: AiAgent; onClose: () => void }) {
  const [turns, setTurns] = useState<AiChatTurn[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turns]);

  async function send(e: FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || sending) return;
    setError(null);
    const nextTurns = [...turns, { role: 'user' as const, content: text }];
    setTurns(nextTurns);
    setInput('');
    setSending(true);
    try {
      const res = await apiPost<{ reply: string; conversationId?: string | null }>(
        `/api/org/ai/agents/${agent.id}/chat`,
        { messages: nextTurns, conversationId: conversationId || undefined }
      );
      if (res.conversationId) setConversationId(res.conversationId);
      setTurns((prev) => [...prev, { role: 'assistant', content: res.reply || '(sin respuesta)' }]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'El agente no pudo responder');
    } finally {
      setSending(false);
    }
  }

  return (
    <Modal title={`Probar: ${agent.name}`} onClose={onClose}>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          maxHeight: 320,
          minHeight: 120,
          overflowY: 'auto',
          padding: '4px 2px',
          marginBottom: 12
        }}
      >
        {turns.length === 0 && <p className="page-muted" style={{ fontSize: 13 }}>Escribí algo para probar cómo responde este agente.</p>}
        {turns.map((t, i) => (
          <div
            key={i}
            style={{
              alignSelf: t.role === 'user' ? 'flex-end' : 'flex-start',
              maxWidth: '85%',
              padding: '8px 12px',
              borderRadius: 12,
              fontSize: 13,
              lineHeight: 1.4,
              background: t.role === 'user' ? 'var(--primary-soft)' : 'var(--bg-surface-2)',
              color: 'var(--text-main)',
              whiteSpace: 'pre-wrap'
            }}
          >
            {t.content}
          </div>
        ))}
        {sending && <div className="page-muted" style={{ fontSize: 12 }}>Pensando…</div>}
        <div ref={bottomRef} />
      </div>

      {error && <div className="alert error">{error}</div>}

      <form onSubmit={send} style={{ display: 'flex', gap: 8 }}>
        <input
          className="input"
          style={{ flex: 1 }}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Escribí un mensaje…"
          disabled={sending}
        />
        <button className="btn" type="submit" disabled={sending || !input.trim()}>
          Enviar
        </button>
      </form>
    </Modal>
  );
}
