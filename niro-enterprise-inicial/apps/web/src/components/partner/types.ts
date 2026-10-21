// Tipos compartidos del programa de socios (menú «Socios» y su administración).
import type { Tone } from '../PageKit';

export type PartnerState = 'none' | 'submitted' | 'needs_changes' | 'rejected' | 'approved' | 'suspended';

export interface Membership { active: boolean; state: 'trial' | 'active' | 'expired' | 'exempt'; endsAt: string | null; daysLeft: number | null }
export interface Declaration { key: string; text: string; acceptedAt?: string | null }
export interface Terms { version: string; title: string; sections: { title: string; paragraphs: string[] }[]; declarations: Declaration[] }
export interface Policy { rate: number; minPayoutGs: number; holdDays: number; renewals: boolean; rules: string[] }
export interface ApplicationEvent { id: string; type: string; label: string; note: string | null; createdAt: string; actor?: string | null }
export interface OwnApplication {
  id: string; status: string; fullName: string; documentNumber: string; birthDate: string; address: string; phone: string;
  document: { name: string | null; mime: string | null; size: number | null; url: string } | null;
  termsVersion: string; termsAcceptedAt: string; submittedAt: string; reviewedAt: string | null; reviewNote: string | null;
  events: ApplicationEvent[];
}
export interface ApplicationState {
  state: PartnerState; canSubmit: boolean; isApplicant: boolean; termsCurrent: boolean | null;
  application: (Partial<OwnApplication> & { id: string; status: string; submittedAt: string; applicantName?: string | null }) | null;
  membership: Membership; profile: { name: string; phone: string | null; email: string }; terms: Terms; policy: Policy;
}

export interface Balance { pending: number; available: number; requested: number; paid: number; lost: number; earned: number }
export interface ReferralCounts { total: number; active: number; inactive: number; trial: number; expiring7: number; expiring15: number; expiring30: number }
export interface PayoutProfile { bank: string; accountType: string; accountTypeLabel: string; accountNumber: string; holderName: string; holderDocument: string; extra: string; updatedAt: string | null }
export interface Dashboard {
  enabled: boolean; verified: boolean; verifiedAt: string | null; code: string | null; link: string | null; rate: number; minPayoutGs: number; holdDays: number;
  membership: Membership; balance: Balance; counts: ReferralCounts; policy: Policy; payoutProfile: PayoutProfile | null;
  partner: { name: string; organization: string; verified: boolean };
  period: { from: string; to: string; days: number; granularity: 'day' | 'week' | 'month'; earned: number; lost: number; sales: number; lostCount: number; newReferrals: number; paidOut: number };
  series: { date: string; earned: number; lost: number; referrals: number }[];
}
export interface Referral {
  id: string; name: string; phone: string | null; joinedAt: string; state: 'trial' | 'active' | 'expired' | 'exempt'; active: boolean; planName: string | null;
  paidUntil: string | null; daysLeft: number | null; totalPaid: number; payments: number; lastPaymentAt: string | null; commission: number; lost: number;
}
export interface Earning {
  id: string; kind: 'sale' | 'refund' | 'adjustment'; client: string | null; baseAmount: number; rate: number; amount: number; status: string; reason: string | null;
  note: string | null; availableAt: string | null; createdAt: string; payment: { ref: string; planName: string | null; paidAt: string | null; method: string | null } | null;
}
export interface Payout {
  id: string; amount: number; status: 'pending' | 'approved' | 'paid' | 'rejected'; details: string; bank: PayoutProfile | null; reference: string | null; note: string | null;
  requestedAt: string; approvedAt: string | null; paidAt: string | null; processedAt: string | null; receipt: { name: string | null; mime: string | null; url: string } | null;
}
export interface Page<T> { items: T[]; total: number; page: number; pageSize: number; sum?: number }

export const COMMISSION_STATE: Record<string, { label: string; tone: Tone }> = {
  pending: { label: 'En garantía', tone: 'warning' }, available: { label: 'Disponible', tone: 'success' }, requested: { label: 'En retiro', tone: 'primary' },
  paid: { label: 'Pagada', tone: 'violet' }, lost: { label: 'Perdida', tone: 'danger' }, void: { label: 'Anulada', tone: 'neutral' }, reversed: { label: 'Revertida', tone: 'neutral' }
};
export const KIND_LABEL: Record<string, string> = { sale: 'Venta', refund: 'Devolución', adjustment: 'Ajuste' };
export const PAYOUT_STATE: Record<string, { label: string; tone: Tone }> = {
  pending: { label: 'Pendiente', tone: 'warning' }, approved: { label: 'Aprobado', tone: 'primary' }, paid: { label: 'Pagado', tone: 'success' }, rejected: { label: 'Rechazado', tone: 'danger' }
};
export const APPLICATION_STATE: Record<string, { label: string; tone: Tone }> = {
  submitted: { label: 'En revisión', tone: 'warning' }, needs_changes: { label: 'Requiere correcciones', tone: 'primary' }, rejected: { label: 'Rechazada', tone: 'danger' },
  approved: { label: 'Aprobada', tone: 'success' }, suspended: { label: 'Suspendida', tone: 'neutral' }
};
export const MEMBERSHIP_LABEL: Record<string, string> = { active: 'Activa', exempt: 'Activa (sin cargo)', trial: 'Inactiva (en prueba gratuita)', expired: 'Vencida' };
export const ACCOUNT_TYPES: { value: string; label: string }[] = [
  { value: 'savings', label: 'Caja de ahorro' }, { value: 'checking', label: 'Cuenta corriente' }, { value: 'wallet', label: 'Billetera electrónica' }, { value: 'alias', label: 'Alias' }
];

export const fmtDate = (v: string | null | undefined) => (v ? new Date(v).toLocaleString('es-PY', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
export const fmtDay = (v: string | null | undefined) => (v ? new Date(v).toLocaleDateString('es-PY', { dateStyle: 'medium' }) : '—');
/** Fecha "solo día" guardada como AAAA-MM-DD (nacimiento): sin corrimiento de zona horaria. */
export const fmtPlainDay = (v: string | null | undefined) => { if (!v) return '—'; const [y, m, d] = v.slice(0, 10).split('-'); return `${d}/${m}/${y}`; };
/** Día de hoy en Paraguay (UTC−3), como lo cuenta el servidor. */
export const localToday = (offsetDays = 0) => new Date(Date.now() - 3 * 3600 * 1000 + offsetDays * 86400000).toISOString().slice(0, 10);
export const MEMBERSHIP_INACTIVE_NOTICE = 'Tu membresía está inactiva. Los pagos de tus referidos que se confirmen durante este período no generarán comisiones a tu favor. Reactivá tu membresía para participar en futuras comisiones.';
