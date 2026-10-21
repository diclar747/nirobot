import { useCallback, useEffect, useState } from 'react';
import { apiGet, apiPost, ApiError } from '../lib/api';
import { getSocket } from '../lib/socket';
import { useAuth } from '../context/AuthContext';
import { useAlerts } from '../context/AlertContext';
import { PageHeader, PageShell, Panel, StatCard, StatGrid, EmptyState, LoadingRows } from '../components/PageKit';
import { Ui } from '../components/Ui';

const gs = (v: number) => `Gs. ${Math.round(v).toLocaleString('es-PY')}`;

type WalletInfo = { balance: number; suggested: number[]; min: number; max: number };
type Price = { channel: string; category: string; price: number; cost: number | null; active: boolean; note?: string };
type WTx = { id: string; type: string; channel: string | null; category: string | null; amount: number; balanceAfter: number; quantity: number; note: string | null; createdAt: string };

const CHANNEL_LABEL: Record<string, string> = { WHATSAPP: 'WhatsApp Oficial', SMS: 'SMS', PLAN: 'Plan' };
const CATEGORY_LABEL: Record<string, string> = { marketing: 'Marketing', utility: 'Utilidad', authentication: 'Autenticación', service: 'Servicio', sms: 'SMS' };
const TYPE_LABEL: Record<string, string> = { TOPUP: 'Recarga', DEBIT: 'Consumo', REFUND: 'Devolución', ADJUST: 'Ajuste' };

export function Billetera() {
  const { user } = useAuth();
  const { notify } = useAlerts();
  const canBuy = Boolean(user && ['OWNER', 'ADMIN'].includes(user.role));
  const [info, setInfo] = useState<WalletInfo | null>(null);
  const [prices, setPrices] = useState<Price[]>([]);
  const [tx, setTx] = useState<WTx[]>([]);
  const [loading, setLoading] = useState(true);
  const [amount, setAmount] = useState<number>(0);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [w, p, t] = await Promise.all([
        apiGet<WalletInfo>('/api/org/wallet'),
        apiGet<{ prices: Price[] }>('/api/org/wallet/prices'),
        apiGet<{ transactions: WTx[] }>('/api/org/wallet/transactions?take=30'),
      ]);
      setInfo(w); setPrices(p.prices); setTx(t.transactions);
    } catch { notify('No se pudo cargar la billetera.', { tone: 'error' }); }
    finally { setLoading(false); }
  }, [notify]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const socket = getSocket();
    const onBalance = ({ balance }: { balance: number }) => setInfo((i) => (i ? { ...i, balance } : i));
    socket.on('wallet:balance', onBalance);
    return () => { socket.off('wallet:balance', onBalance); };
  }, []);

  // Al volver de la página de pago (?paid=1): confirma y refresca el saldo.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('paid') === '1' && canBuy) {
      apiPost('/api/org/wallet/topup/verify', {}).then(() => { notify('Verificación completada. Revisá el saldo y los movimientos para confirmar la acreditación.', { tone: 'info' }); load(); }).catch(() => notify('No se pudo verificar la recarga. Volvé a intentar.', { tone: 'error' }));
      window.history.replaceState({}, '', '/billetera');
    }
  }, [canBuy, load, notify]);

  const recharge = async (amt: number) => {
    if (!canBuy) { notify('Solo el propietario o un administrador puede cargar saldo.', { tone: 'error' }); return; }
    if (!info || !Number.isInteger(amt) || amt < info.min || amt > info.max) { notify(`Elegí un monto entre ${gs(info?.min || 0)} y ${gs(info?.max || 0)}.`, { tone: 'error' }); return; }
    setBusy(true);
    try {
      const res = await apiPost<{ topup: { paymentUrl: string | null } }>('/api/org/wallet/topup', { amount: amt });
      if (res.topup.paymentUrl) { window.location.assign(res.topup.paymentUrl); }
      else notify('No se pudo generar el link de pago.', { tone: 'error' });
    } catch (e) { notify(e instanceof ApiError ? e.message : 'No se pudo generar la recarga.', { tone: 'error' }); }
    finally { setBusy(false); }
  };

  const balance = info?.balance ?? 0;

  return (
    <PageShell>
      <PageHeader
        icon={<Ui name="cart" size={22} />}
        title="Billetera"
        subtitle="Tu saldo en guaraníes para WhatsApp oficial, SMS y más. Cargás con tarjeta o QR y se descuenta a medida que usás."
        tone="emerald"
      />
      {loading ? <LoadingRows rows={4} /> : (
        <>
          <StatGrid>
            <StatCard label="Saldo disponible" value={gs(balance)} tone="primary" icon={<Ui name="cart" size={16} />} />
          </StatGrid>

          <Panel title="Cargar saldo" actions={canBuy ? <button className="btn secondary" disabled={busy} onClick={async () => { setBusy(true); try { await apiPost('/api/org/wallet/topup/verify', {}); await load(); notify('Saldo actualizado.', { tone: 'info' }); } catch { notify('No se pudo verificar el pago.', { tone: 'error' }); } finally { setBusy(false); } }}>Verificar pago pendiente</button> : undefined}>
            {canBuy ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>
                  Elegí un monto o escribí el tuyo. El pago es con <b>Winsap</b> (tarjeta o QR bancario); apenas se confirma, el saldo se acredita solo.
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                  {(info?.suggested || []).map((s) => (
                    <button key={s} type="button" className="btn secondary" disabled={busy} onClick={() => recharge(s)}>{gs(s)}</button>
                  ))}
                </div>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                  <input type="number" className="input" placeholder="Otro monto (Gs.)" min={info?.min} max={info?.max} value={amount || ''} onChange={(e) => setAmount(Math.round(Number(e.target.value) || 0))} style={{ maxWidth: 200 }} />
                  <button type="button" className="btn" disabled={busy || !amount} onClick={() => recharge(amount)}><Ui name="cart" size={15} /> Cargar</button>
                </div>
              </div>
            ) : <EmptyState icon={<Ui name="lock" size={22} />} title="Sin permiso" text="Solo el propietario o un administrador puede cargar saldo." />}
          </Panel>

          <Panel title="Precios por mensaje">
            <div className="table-wrap">
              <table className="data">
                <thead><tr><th>Canal</th><th>Tipo</th><th style={{ textAlign: 'right' }}>Precio</th></tr></thead>
                <tbody>
                  {prices.filter((p) => p.active).map((p, i) => (
                    <tr key={i}>
                      <td>{CHANNEL_LABEL[p.channel] || p.channel}</td>
                      <td>{CATEGORY_LABEL[p.category] || p.category}</td>
                      <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{p.price === 0 ? 'Gratis' : gs(p.price)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel title="Movimientos">
            {tx.length === 0 ? <EmptyState icon={<Ui name="clock" size={22} />} title="Sin movimientos todavía" text="Acá vas a ver tus recargas y consumos." /> : (
              <div className="table-wrap">
                <table className="data">
                  <thead><tr><th>Fecha</th><th>Detalle</th><th style={{ textAlign: 'right' }}>Monto</th><th style={{ textAlign: 'right' }}>Saldo</th></tr></thead>
                  <tbody>
                    {tx.map((t) => (
                      <tr key={t.id}>
                        <td className="time">{new Date(t.createdAt).toLocaleString('es-PY', { dateStyle: 'short', timeStyle: 'short' })}</td>
                        <td>{TYPE_LABEL[t.type] || t.type}{t.channel ? ` · ${CHANNEL_LABEL[t.channel] || t.channel}` : ''}{t.category ? ` (${CATEGORY_LABEL[t.category] || t.category})` : ''}{t.note ? ` — ${t.note}` : ''}</td>
                        <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: t.amount < 0 ? 'var(--danger)' : 'var(--success)' }}>{t.amount < 0 ? '−' : '+'}{gs(Math.abs(t.amount))}</td>
                        <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{gs(t.balanceAfter)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </>
      )}
    </PageShell>
  );
}
