import { Navigate, useParams } from 'react-router-dom';
import { captureReferral } from '../lib/referral';

/** /r/CODIGO: guarda el código del socio y sigue al inicio de sesión (ahí se escanea el QR). */
export function ReferralLanding() {
  const { code } = useParams();
  // Se guarda antes de redirigir (el <Navigate> se ejecuta al montar).
  captureReferral(code);
  return <Navigate to="/login" replace />;
}
