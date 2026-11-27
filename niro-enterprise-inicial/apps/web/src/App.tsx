import { lazy, Suspense, useEffect } from 'react';
import { PwaExperience } from './components/PwaExperience';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { captureReferral } from './lib/referral';
import { AuthProvider } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { AlertProvider } from './context/AlertContext';
import { OutcomeProvider } from './context/OutcomeContext';
import { ProtectedRoute } from './components/ProtectedRoute';
import { Layout } from './components/Layout';
import { Login } from './routes/Login';
import { ChangePassword } from './routes/ChangePassword';
import { Home } from './routes/Home';
import { Landing } from './routes/Landing';

// El resto de las páginas se cargan solo cuando se visitan (en vez de todas de una en el bundle
// principal): así el primer login no descarga, por ejemplo, el editor de flujos de bot si el
// usuario solo va a usar el Inbox. Login/ChangePassword/Home/Layout quedan eager porque son la
// primera pantalla que ve todo el mundo, con o sin sesión.
const SuperadminOrganizations = lazy(() => import('./routes/SuperadminOrganizations').then((m) => ({ default: m.SuperadminOrganizations })));
const OrgUsers = lazy(() => import('./routes/OrgUsers').then((m) => ({ default: m.OrgUsers })));
const OrgDepartments = lazy(() => import('./routes/OrgDepartments').then((m) => ({ default: m.OrgDepartments })));
const OrgSettings = lazy(() => import('./routes/OrgSettings').then((m) => ({ default: m.OrgSettings })));
const Conexiones = lazy(() => import('./routes/Conexiones').then((m) => ({ default: m.Conexiones })));
const Inbox = lazy(() => import('./routes/Inbox').then((m) => ({ default: m.Inbox })));
const CrmBoard = lazy(() => import('./routes/CrmBoard').then((m) => ({ default: m.CrmBoard })));
const Campaigns = lazy(() => import('./routes/Campaigns').then((m) => ({ default: m.Campaigns })));
const Orders = lazy(() => import('./routes/Orders').then((m) => ({ default: m.Orders })));
const Reports = lazy(() => import('./routes/Reports').then((m) => ({ default: m.Reports })));
const History = lazy(() => import('./routes/History').then((m) => ({ default: m.History })));
const Management = lazy(() => import('./routes/Management').then((m) => ({ default: m.Management })));
const Agenda = lazy(() => import('./routes/Agenda').then((m) => ({ default: m.Agenda })));
const Movimientos = lazy(() => import('./routes/Movimientos').then((m) => ({ default: m.Movimientos })));
const Sms = lazy(() => import('./routes/Sms').then((m) => ({ default: m.Sms })));
const SmsAdmin = lazy(() => import('./routes/SmsAdmin').then((m) => ({ default: m.SmsAdmin })));
const ApiPortal = lazy(() => import('./routes/ApiPortal').then((m) => ({ default: m.ApiPortal })));
const AiAgents = lazy(() => import('./routes/AiAgents').then((m) => ({ default: m.AiAgents })));
const BotFlow = lazy(() => import('./routes/BotFlow').then((m) => ({ default: m.BotFlow })));
const CallCampaigns = lazy(() => import('./routes/CallCampaigns').then((m) => ({ default: m.CallCampaigns })));
const MediaLibrary = lazy(() => import('./routes/MediaLibrary').then((m) => ({ default: m.MediaLibrary })));
const StatusPosts = lazy(() => import('./routes/StatusPosts').then((m) => ({ default: m.StatusPosts })));
const Billing = lazy(() => import('./routes/Billing').then((m) => ({ default: m.Billing })));
const Billetera = lazy(() => import('./routes/Billetera').then((m) => ({ default: m.Billetera })));
const WhatsAppOficial = lazy(() => import('./routes/WhatsAppOficial').then((m) => ({ default: m.WhatsAppOficial })));
const Contacts = lazy(() => import('./routes/Contacts').then((m) => ({ default: m.Contacts })));
const Groups = lazy(() => import('./routes/Groups').then((m) => ({ default: m.Groups })));
const SuperadminPlans = lazy(() => import('./routes/SuperadminPlans').then((m) => ({ default: m.SuperadminPlans })));
const FacebookPanel = lazy(() => import('./routes/FacebookPanel').then((m) => ({ default: m.FacebookPanel })));
const ReferralLanding = lazy(() => import('./routes/ReferralLanding').then((m) => ({ default: m.ReferralLanding })));
const Affiliates = lazy(() => import('./routes/Affiliates').then((m) => ({ default: m.Affiliates })));
const SuperadminAffiliates = lazy(() => import('./routes/SuperadminAffiliates').then((m) => ({ default: m.SuperadminAffiliates })));
const SuperadminDemos = lazy(() => import('./routes/SuperadminDemos').then((m) => ({ default: m.SuperadminDemos })));
const SuperadminBilling = lazy(() => import('./routes/SuperadminBilling').then((m) => ({ default: m.SuperadminBilling })));

// Cualquier enlace con ?ref=CODIGO (además de /r/CODIGO) guarda el socio que trajo al cliente.
function ReferralFromQuery() {
  const { search } = useLocation();
  useEffect(() => { captureReferral(new URLSearchParams(search).get('ref')); }, [search]);
  return null;
}

function RouteFallback() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}>
      <span
        style={{
          width: 28, height: 28, borderRadius: '50%',
          border: '3px solid var(--border-color)', borderTopColor: 'var(--primary)',
          animation: 'app-route-spin 0.8s linear infinite'
        }}
      />
      <style>{'@keyframes app-route-spin { to { transform: rotate(360deg); } }'}</style>
    </div>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <AlertProvider>
        <BrowserRouter>
          <PwaExperience />
          <ReferralFromQuery />
          <AuthProvider>
          <OutcomeProvider>
          <Suspense fallback={<RouteFallback />}>
          <Routes>
            <Route path="/" element={<Landing />} />
            <Route path="/landing" element={<Landing />} />
            <Route path="/login" element={<Login />} />
            <Route path="/r/:code" element={<ReferralLanding />} />
            {/* Nombres viejos del programa (antes "afiliados"): siguen funcionando. */}
            <Route path="/afiliados" element={<Navigate to="/socios" replace />} />
            <Route path="/afiliados-admin" element={<Navigate to="/socios-admin" replace />} />

          <Route element={<ProtectedRoute />}>
            <Route path="/change-password" element={<ChangePassword />} />

            <Route element={<Layout />}>
              <Route path="/dashboard" element={<Home />} />
              <Route path="/home" element={<Home />} />

              <Route element={<ProtectedRoute roles={['SUPERADMIN']} />}>
                <Route path="/organizations" element={<SuperadminOrganizations />} />
                <Route path="/clientes" element={<SuperadminBilling />} />
                <Route path="/socios-admin" element={<SuperadminAffiliates />} />
                <Route path="/planes" element={<SuperadminPlans />} />
                <Route path="/demos" element={<SuperadminDemos />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} />}>
                <Route path="/inbox" element={<Inbox />} />
                <Route path="/conexiones" element={<Conexiones />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="facebook" />}>
                <Route path="/facebook-instagram" element={<FacebookPanel />} />
                <Route path="/facebook-instagram/:section" element={<FacebookPanel />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="mediaLibrary" />}>
                <Route path="/imagenes" element={<MediaLibrary />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN']} />}>
                <Route path="/billing" element={<Billing />} />
                <Route path="/socios" element={<Affiliates />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="contacts" />}>
                <Route path="/contactos" element={<Contacts />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="groups" />}>
                <Route path="/grupos" element={<Groups />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="crm" />}>
                <Route path="/board" element={<CrmBoard />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR']} />}>
                <Route path="/users" element={<OrgUsers />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} />}>
                <Route path="/departments" element={<OrgDepartments />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="orders" />}>
                <Route path="/orders" element={<Orders />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR']} permission="sms" />}>
                <Route path="/sms" element={<Sms />} />
              </Route>
              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR']} />} >
                <Route path="/billetera" element={<Billetera />} />
                <Route path="/whatsapp-oficial" element={<WhatsAppOficial />} />
              </Route>

              <Route element={<ProtectedRoute roles={['SUPERADMIN']} />}>
                <Route path="/sms-admin" element={<SmsAdmin />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="management" />}>
                <Route path="/gestion" element={<Management />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="agenda" />}>
                <Route path="/agenda" element={<Agenda />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="finanzas" />}>
                <Route path="/movimientos" element={<Movimientos />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="reports" />}>
                <Route path="/reports" element={<Reports />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="history" />}>
                <Route path="/historial" element={<History />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="campaigns" />}>
                <Route path="/campaigns" element={<Campaigns />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="calls" />}>
                <Route path="/llamadas" element={<CallCampaigns />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="statuses" />}>
                <Route path="/estados" element={<StatusPosts />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN']} />}>
                <Route path="/settings" element={<OrgSettings />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="developers" />}>
                {/* Named /desarrolladores (not /api): the backend already owns /api/* for its own routes. */}
                <Route path="/desarrolladores" element={<ApiPortal />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="aiAgents" />}>
                <Route path="/ai-agents" element={<AiAgents />} />
              </Route>

              <Route element={<ProtectedRoute roles={['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT']} permission="bot" />}>
                <Route path="/bot" element={<BotFlow />} />
              </Route>
            </Route>
          </Route>
        </Routes>
          </Suspense>
          </OutcomeProvider>
          </AuthProvider>
        </BrowserRouter>
      </AlertProvider>
    </ThemeProvider>
  );
}
