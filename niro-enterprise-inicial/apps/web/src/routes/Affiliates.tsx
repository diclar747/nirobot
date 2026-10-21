import { useCallback, useEffect, useState } from 'react';
import { apiGet, ApiError } from '../lib/api';
import { getSocket } from '../lib/socket';
import { useAuth } from '../context/AuthContext';
import { LoadingRows, PageHeader, PageShell, Panel } from '../components/PageKit';
import { Ui } from '../components/Ui';
import { PartnerDashboard } from '../components/partner/PartnerDashboard';
import { PartnerOnboarding } from '../components/partner/PartnerOnboarding';
import type { ApplicationState } from '../components/partner/types';
import '../styles/affiliates.css';
import '../styles/partner.css';

/** Menú «Socios»: cambia según el estado de la solicitud. Sin aprobación muestra la solicitud; aprobada, el panel completo. */
export function Affiliates() {
  const { user, refreshMe } = useAuth();
  const [data, setData] = useState<ApplicationState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setData(await apiGet<ApplicationState>('/api/org/affiliate/application')); setError(null); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo cargar el programa de socios'); }
  }, []);
  useEffect(() => { load(); }, [load]);
  // La respuesta de la administración llega como aviso: la pantalla se actualiza sola, sin volver a iniciar sesión.
  useEffect(() => {
    const socket = getSocket();
    socket.on('notice:new', load);
    return () => { socket.off('notice:new', load); };
  }, [load]);
  // Al aprobarse (o suspenderse), se refresca la sesión para que aparezca (o se quite) la estrella «Socio verificado».
  const approved = data?.state === 'approved';
  useEffect(() => {
    if (data && data.isApplicant && Boolean(user?.partnerVerified) !== approved) refreshMe().catch(() => {});
  }, [data, approved, user?.partnerVerified, refreshMe]);

  if (approved) return <PartnerDashboard />;
  if (data) return <PartnerOnboarding key={`${data.state}:${data.application?.submittedAt || ''}`} data={data} onChanged={load} />;
  return (
    <PageShell>
      <PageHeader tone="emerald" icon={<Ui name="crown" size={22} />} title="Programa de socios" subtitle="Tus referidos, ganancias y retiros" />
      {error ? <div className="campaign-alert error">{error}</div> : <Panel><LoadingRows rows={4} /></Panel>}
    </PageShell>
  );
}
