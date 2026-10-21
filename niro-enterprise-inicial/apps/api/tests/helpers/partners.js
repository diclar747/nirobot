// Atajos para las pruebas del programa de socios: dejar una cuenta como socio aprobado y mover un retiro por sus estados.
const affiliates = require('../../src/lib/affiliates');
const applications = require('../../src/lib/partnerApplications');

const BANK = { bank: 'Banco Familiar', accountType: 'savings', accountNumber: '1234567', holderName: 'Ana Gómez', holderDocument: '1234567', extra: '' };
// PNG de 1×1 (alcanza como copia de documento o comprobante).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const today = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);

// Deja a `org` como socio aprobado y verificado (lo que queda después de aprobar su solicitud) y devuelve su código.
async function approvePartner(prisma, org, { rate = null, bank = true } = {}) {
  const owner = await prisma.user.findFirst({ where: { organizationId: org.id, role: 'OWNER' } });
  if (!owner) throw new Error('approvePartner: la organización necesita un dueño');
  const now = new Date();
  const data = {
    userId: owner.id, status: 'approved', fullName: owner.name, documentNumber: '1234567', birthDate: new Date('1990-05-10T00:00:00.000Z'),
    address: 'Av. Siempre Viva 123, Asunción', phone: '+595981000000', termsVersion: applications.TERMS_VERSION, termsAcceptedAt: now,
    declarations: applications.DECLARATIONS.map((d) => ({ key: d.key, text: d.text, acceptedAt: now.toISOString() })), submittedAt: now, reviewedAt: now
  };
  await prisma.partnerApplication.upsert({ where: { organizationId: org.id }, update: data, create: { organizationId: org.id, ...data } });
  await prisma.organization.update({ where: { id: org.id }, data: { affiliateEnabled: true, affiliateVerifiedAt: now, ...(rate ? { affiliateRate: rate } : {}), ...(bank ? { affiliatePayoutProfile: BANK } : {}) } });
  await prisma.user.update({ where: { id: owner.id }, data: { partnerVerifiedAt: now } });
  return affiliates.ensureCode(org.id);
}

// El socio pide el retiro confirmando el importe disponible que ve en su panel.
async function requestPayout(s) {
  const overview = await s.agent.get('/api/org/affiliate/overview');
  return s.agent.post('/api/org/affiliate/payouts').set('X-CSRF-Token', s.csrfToken).send({ expectedAmount: Math.max(0, overview.body.balance?.available || 0), confirm: true });
}
const approvePayout = (sa, id) => sa.agent.post(`/api/superadmin/affiliates/payouts/${id}/approve`).set('X-CSRF-Token', sa.csrfToken).send({});
// Registrar la transferencia: fecha, referencia y comprobante adjunto.
const registerPayment = (sa, id, { reference = 'T1', transferDate = today(), receipt = true } = {}) => {
  const req = sa.agent.post(`/api/superadmin/affiliates/payouts/${id}/pay`).set('X-CSRF-Token', sa.csrfToken).field('reference', reference).field('transferDate', transferDate);
  return receipt ? req.attach('receipt', PNG, { filename: 'comprobante.png', contentType: 'image/png' }) : req;
};
// Aprobado y pagado de una vez.
async function payPayout(sa, id, options = {}) {
  const approved = await approvePayout(sa, id);
  if (approved.status !== 200) return approved;
  return registerPayment(sa, id, options);
}

module.exports = { BANK, PNG, today, approvePartner, requestPayout, approvePayout, registerPayment, payPayout };
