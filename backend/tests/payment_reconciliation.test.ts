import { describe, expect, it } from 'vitest';
import { projectBilling, receiptCycle, stayCycle, newStayIdentity } from '../src/services/billing.js';
import { formatPatient } from '../src/routes/patients.js';

describe('unallocated payment reconciliation', () => {
  it('keeps a settled prior invoice out of a zero current cycle awaiting placement', async () => {
    const admission = new Date('2026-12-13T06:00:00Z');
    const cycle = String(admission.getTime());
    const patient = { id: 'two-cycles', status: 'active', admission_date: admission,
      advance_billed_amount: '800.00', current_due_amount: '800.00', admission_balances: {
        prior: { total: 800, finalized: true }, [cycle]: { total: 0, paid: 0, due: 0 },
      } };
    const projection = await projectBilling({} as any, patient, { source: {
      stays: [], records: [], pricing: {}, roster: [],
      receipts: [{ id: 'prior-receipt', cycle_id: 'prior', amount: '800.00' }],
    } });
    const response = formatPatient(projection.patient);
    expect(response.financialReconciliation.accountNetPaid).toBe(800);
    expect(response.admissionBalances[cycle]).toMatchObject({ total: 0, netPaid: 0, due: 0, status: 'Paid' });
    expect(response).toMatchObject({ advanceBilledAmount: 0, totalPaidAmount: 0, currentDueAmount: 0, paymentStatus: 'Paid' });
  });

  it('counts receipt 5110 once in its explicit historical cycle, rather than trusting saved paid totals', async () => {
    const historical = '1786249800000';
    const start = new Date(1791716975040);
    const current = String(start.getTime());
    const patient = { id: 'cash-explicit-fixture', status: 'discharged', admission_date: start,
      admission_balances: {
        [historical]: { total: 800, paid: 2400, refunded: 0, netPaid: 2400, refundDue: 1600, due: 0 },
        [current]: { total: 1800 },
      } };
    const cash = { id: '-Ozqe-6ZKqeqZ1eobipg', cycle_id: historical,
      receipt_number: '5110', amount: '1200.00', method: 'Cash', source: 'firebase_export' };
    const receipts = [cash,
      { id: 'later-payment', cycle_id: current, amount: '1800.00' },
      { id: 'unassigned-a', cycle_id: null, amount: '800.00' },
      { id: 'unassigned-b', cycle_id: null, amount: '400.00' },
    ];
    const source = { receipts, records: [], pricing: {}, roster: [], stays: [
      { id: 'historical-stay', cycle_id: historical, status: 'completed', total_cost: '800.00' },
      // Multiple placement rows in one cycle must not multiply its receipts.
      { id: 'same-cycle-placement', cycle_id: historical, status: 'completed', total_cost: '0.00' },
    ] };
    const before = JSON.stringify({ patient, source });
    for (let retry = 0; retry < 2; retry++) {
      const result = await projectBilling({} as any, patient, { source });
      expect(receiptCycle(cash, patient, source.stays)).toBe(historical);
      expect(result.balances[historical]).toMatchObject({ paid: 1200, refunded: 0,
        total: 800, refundDue: 400, refundEligible: false });
      expect(result.reconciliation.unallocatedReceipts.map(r => r.id)).not.toContain(cash.id);
      expect(Object.values(result.balances).reduce((sum, b) => sum + b.paid, 0)).toBe(3000);
      expect(result.reconciliation.accountPaid).toBe(4200);
    }
    expect(JSON.stringify({ patient, source })).toBe(before);
  });
  it('leaves receipt 6777 unallocated without admission evidence and never deduces the saved refund', async () => {
    const historical = '1785742200000';
    const current = '1791262760158';
    const patient = { id: 'cash-ambiguous-fixture', status: 'discharged', admission_date: new Date(Number(current)),
      admission_balances: {
        [historical]: { total: 2200, paid: 4400, refunded: 0, netPaid: 4400, due: 0, refundDue: 2200 },
        middle: { total: 2400 }, [current]: { total: 2400 },
      } };
    const cash = { id: 'pay_1786606802012', cycle_id: null, receipt_number: '6777',
      amount: '2000.00', method: 'Cash', source: 'firebase_export' };
    const source = { stays: [], records: [], roster: [], pricing: {}, receipts: [cash,
      { id: 'untagged-qr-a', cycle_id: null, amount: '2400.00', method: 'Online (QR Code)' },
      { id: 'untagged-qr-b', cycle_id: null, amount: '2400.00', method: 'Online (QR Code)' },
      { id: 'later-a', cycle_id: current, amount: '1200.00' },
      { id: 'later-b', cycle_id: current, amount: '1200.00' },
    ] };
    const before = JSON.stringify(source);
    const result = await projectBilling({} as any, patient, { source });
    expect(receiptCycle(cash, patient, [])).toBeNull();
    expect(result.reconciliation).toMatchObject({ accountPaid: 9200, unallocatedNet: 6800, required: true });
    expect(result.balances[historical]).toMatchObject({ paid: 0, refundDue: 0, refundEligible: false });
    expect(result.balances[current].paid).toBe(2400);
    expect(result.receipts.filter(r => r.id === cash.id)).toHaveLength(1);
    expect(JSON.stringify(source)).toBe(before);
  });
  async function independentCycles(options: { unallocated?: boolean; conflictOld?: boolean; provisional?: boolean } = {}) {
    const start = new Date('2026-10-01T04:00:00Z');
    const current = String(start.getTime());
    const patient = { id: 'cycles', status: 'discharged', admission_date: start,
      admission_balances: {
        old: { total: 300, paid: 500, refunded: 50, netPaid: 450, due: 0, refundDue: 150,
          finalized: true, provisional: options.provisional === true },
        [current]: { total: 200, finalized: true },
      } };
    const source = { stays: [{ id: 'later-stay', cycle_id: current, status: 'completed',
      patient_snapshot: { admissionDate: options.conflictOld ? 'old' : 'conflicting-later-identity' },
      admission_date: start, total_cost: '200.00' }], records: [], roster: [], pricing: {},
      receipts: [
        { id: 'original', cycle_id: 'old', amount: '500.00', source: 'firebase_export' },
        { id: 'refund', cycle_id: 'old', amount: '-50.00', source: 'firebase_export' },
        ...(options.unallocated ? [{ id: 'unknown-refund', cycle_id: null, amount: '-20.00', source: 'firebase_export' }] : []),
      ] };
    const result = await projectBilling({} as any, patient, { source });
    expect(result.reconciliation.required).toBe(true);
    return result;
  }
  it('confirms an explicitly evidenced legacy invoice independently of a later identity conflict', async () => {
    const result = await independentCycles();
    expect(result.balances.old).toMatchObject({ total: 300, paid: 500, refunded: 50,
      refundDue: 150, reconciliationRequired: false, refundEligible: true });
    const current = String(new Date('2026-10-01T04:00:00Z').getTime());
    expect(result.balances[current]).toMatchObject({ reconciliationRequired: true, refundEligible: false });
    const response = JSON.parse(JSON.stringify(formatPatient(result.patient as any)));
    expect(response.financialReconciliation.required).toBe(true);
    expect(response.admissionBalances.old).toMatchObject({ refundEligible: true, refundDue: 150 });
    expect(response.admissionBalances[current].refundEligible).toBe(false);
  });
  it('does not convert an arithmetically valid three-cycle saved refund into verified receipt ownership', async () => {
    const start = new Date('2026-10-01T04:00:00Z');
    const current = String(start.getTime());
    const patient = { id: 'historical-unassigned', status: 'discharged', admission_date: start,
      admission_balances: {
        old: { total: 2200, paid: 4400, refunded: 0, netPaid: 4400, due: 0, refundDue: 2200, finalized: true },
        middle: { total: 2400, finalized: true },
        [current]: { total: 2400, finalized: true },
      } };
    const receipts = [
      { id: 'untagged-a', amount: '4400.00', cycle_id: null, source: 'firebase_export' },
      { id: 'untagged-b', amount: '2400.00', cycle_id: null, source: 'firebase_export' },
      { id: 'later-a', amount: '1200.00', cycle_id: current },
      { id: 'later-b', amount: '1200.00', cycle_id: current },
    ];
    const before = JSON.stringify({ patient, receipts });
    const result = await projectBilling({} as any, patient, {
      source: { stays: [], records: [], roster: [], pricing: {}, receipts },
    });
    expect(result.reconciliation).toMatchObject({ required: true, allocationRequired: true,
      unallocatedNet: 6800, legacyInvoiceSupported: false });
    expect(result.balances.old).toMatchObject({ paid: 0, refundDue: 0, refundEligible: false });
    expect(result.balances[current].paid).toBe(2400);
    expect(JSON.stringify({ patient, receipts })).toBe(before);
    const response = JSON.parse(JSON.stringify(formatPatient(result.patient as any)));
    expect(response.admissionBalances.old.refundEligible).toBe(false);
  });
  it('excludes every identity claimed by a conflicting stay', async () => {
    const result = await independentCycles({ conflictOld: true });
    expect(result.balances.old).toMatchObject({ reconciliationRequired: true, refundEligible: false });
  });
  it('keeps an old saved refund unconfirmed with untagged receipts and conflicting later stay identities', async () => {
    const start = new Date('2026-10-01T04:00:00Z');
    const current = String(start.getTime());
    const patient = { id: 'historical-conflict', status: 'discharged', admission_date: start,
      admission_balances: {
        old: { total: 800, paid: 2400, refunded: 0, netPaid: 2400, due: 0, refundDue: 1600, finalized: true },
        [current]: { total: 1200, finalized: true },
      } };
    const stays = ['A', 'B'].map(suffix => ({ id: `stay-${suffix}`, cycle_id: `explicit-${suffix}`,
      patient_snapshot: { admissionDate: 'shared-snapshot' }, status: 'completed',
      admission_date: start, total_cost: '1200.00' }));
    const receipts = [
      { id: 'untagged', cycle_id: null, source: 'firebase_export', amount: '1200.00' },
      { id: 'later', cycle_id: current, amount: '1200.00' },
    ];
    const result = await projectBilling({} as any, patient, {
      source: { stays, receipts, records: [], pricing: {}, roster: [] },
    });
    expect(result.reconciliation.unallocatedNet).toBe(1200);
    expect(result.reconciliation.cycleIdentityIssues).toHaveLength(2);
    expect(result.balances.old).toMatchObject({ refundDue: 0, refundEligible: false });
    expect(result.balances['explicit-A'].refundEligible).toBe(false);
    expect(result.balances['explicit-B'].refundEligible).toBe(false);
    expect(patient.admission_balances.old.refundDue).toBe(1600);
    expect(receipts[0].cycle_id).toBeNull();
  });
  it('does not certify any cycle when an unallocated refund could change its balance', async () => {
    const result = await independentCycles({ unallocated: true });
    expect(result.balances.old.refundEligible).toBe(false);
    expect(result.reconciliation.unallocatedReceipts).toHaveLength(1);
    expect(result.receipts.at(-1)?.cycle_id).toBeNull();
  });
  it('excludes provisional frozen legacy balances', async () => {
    expect((await independentCycles({ provisional: true })).balances.old.refundEligible).toBe(false);
  });
  const legacyStart = new Date('2026-08-01T04:00:00Z');
  const legacyCycle = String(legacyStart.getTime());
  async function legacyProjection(overrides: any = {}, receiptOverrides: any = {}) {
    const patient = { id: 'imported', status: 'discharged', admission_date: legacyStart,
      admission_balances: { [legacyCycle]: { total: 300, paid: 600, refunded: 50, netPaid: 550,
        due: 0, refundDue: 250, finalized: true } }, ...overrides };
    const receipts = [
      { id: 'cash', cycle_id: null, source: 'firebase_export', method: 'Cash', amount: '200.00', ...receiptOverrides },
      { id: 'qr', cycle_id: null, source: 'firebase_export', method: 'Online (QR Code)', amount: '400.00' },
      { id: 'returned', cycle_id: legacyCycle, source: 'manual', amount: '-50.00' },
    ];
    const source = { stays: [], records: [], roster: [], pricing: {}, receipts };
    const original = JSON.stringify({ patient, source });
    const result = await projectBilling({} as any, patient, { source });
    expect(JSON.stringify({ patient, source })).toBe(original);
    return result;
  }
  it('retains a ledger-supported closed Firebase invoice without allocating or duplicating legacy receipts', async () => {
    const result = await legacyProjection();
    expect(result.reconciliation).toMatchObject({ required: false, allocationRequired: true,
      legacyInvoiceSupported: true, unallocatedNet: 600, accountPaid: 600, accountRefunded: 50 });
    expect(result.balances[legacyCycle]).toMatchObject({ total: 300, paid: 600, refunded: 50,
      netPaid: 550, refundDue: 250, reconciliationRequired: false });
    expect(result.patient.total_refund_due_amount).toBe('250.00');
    expect(result.receipts.map(r => r.method)).toEqual(['Cash', 'Online (QR Code)', undefined]);
    expect(result.receipts[0].cycle_id).toBeNull();
    expect(receiptCycle(result.receipts[0], result.patient, [])).toBeNull();
  });
  it.each([
    ['manual receipt', {}, { source: 'manual' }],
    ['unknown explicit cycle', {}, { cycle_id: 'unknown' }],
    ['active admission', { status: 'active' }, {}],
    ['multiple cycles', { admission_balances: { [legacyCycle]: { total: 300, paid: 600, refunded: 50, netPaid: 550, due: 0, refundDue: 250 }, old: { total: 100 } } }, {}],
    ['inconsistent invoice', { admission_balances: { [legacyCycle]: { total: 300, paid: 700, refunded: 50, netPaid: 650, due: 0, refundDue: 350 } } }, {}],
    ['provisional invoice', { admission_balances: { [legacyCycle]: { total: 300, paid: 600, refunded: 50, netPaid: 550, due: 0, refundDue: 250, provisional: true } } }, {}],
    ['missing invoice', { admission_balances: {} }, {}],
  ])('keeps reconciliation for %s', async (_name, patient, receipt) => {
    const result = await legacyProjection(patient, receipt);
    expect(result.reconciliation.required).toBe(true);
    expect(result.reconciliation.legacyInvoiceSupported).toBeFalsy();
  });
  it('uses the same conservative allocation for projections, mutations and imports', () => {
    const patient = { admission_date: new Date('2026-10-01T00:00:00Z') };
    const old = { cycle_id: 'old', status: 'completed' };
    expect(receiptCycle({ payment_date: patient.admission_date }, patient, [old])).toBeNull();
    expect(receiptCycle({ cycle_id: 'verified', payment_date: patient.admission_date }, patient, [old])).toBe('verified');
    expect(receiptCycle({}, patient, [])).toBeNull();
    expect(receiptCycle({}, patient, [], 'new')).toBe(String(patient.admission_date.getTime()));
  });
  it('retains orphan and ambiguous receipts once without authorizing their allocation', async () => {
    const start = new Date('2026-10-01T04:00:00Z');
    const cycle = String(start.getTime());
    const historical = String(new Date('2026-09-10T04:00:00Z').getTime());
    const patient = { id: 'fixture', status: 'active', admission_date: start, exit_date: start, attendants: [], admission_balances: { [historical]: { total: 800, finalized: true } } };
    const stays = [
      { id: 'current', cycle_id: cycle, status: 'active', admission_date: start, room_type: 'general', patient_snapshot: { attendants: [] } },
      { id: 'old', cycle_id: historical, status: 'completed', admission_date: new Date('2026-09-01T04:00:00Z'), completed_at: new Date('2026-09-08T04:00:00Z'), room_type: 'general', total_cost: '800.00' },
    ];
    const receipts = [
      { id: 'matched', cycle_id: cycle, amount: '400.00', payment_date: start },
      { id: 'orphan', cycle_id: 'unknown', amount: '1200.00', payment_date: start },
      { id: 'ambiguous', cycle_id: null, amount: '4400.00', payment_date: new Date('2026-09-04T04:00:00Z') },
    ];
    const result = await projectBilling({} as any, patient, { source: { stays, records: [], receipts, pricing: {}, roster: [] }, checkoutAt: start });
    expect(result.reconciliation).toMatchObject({ required: true, unallocatedNet: 5600, accountPaid: 6000, accountRefunded: 0 });
    expect(result.reconciliation.unallocatedReceipts.map(r => r.id)).toEqual(['orphan', 'ambiguous']);
    expect(result.balances[cycle]).toMatchObject({ paid: 400, reconciliationRequired: true });
    expect(result.balances[historical]).toMatchObject({ total: 800, paid: 0, reconciliationRequired: true });
  });
  it('preserves the 5157 structural conflict, both frozen charges and the shared-snapshot receipt', async () => {
    const admission = new Date('2026-10-11T11:09:35.040Z');
    const patient = { id: 'structural-fixture', status: 'discharged', admission_date: admission,
      admission_balances: { explicitA: { total: 1200, finalized: true }, explicitB: { total: 1200, finalized: true } } };
    const stays = ['A', 'B'].map(suffix => ({ id: `stay${suffix}`, patient_id: patient.id, room_id: 'same-room', bed_id: `bed${suffix}`,
      cycle_id: `explicit${suffix}`, patient_snapshot: { admissionDate: 'shared-snapshot' }, status: 'completed',
      admission_date: new Date('2026-09-20T04:00:00Z'), completed_at: new Date('2026-09-23T04:00:00Z'), total_cost: '1200.00' }));
    const receipts = [{ id: 'receipt', cycle_id: 'shared-snapshot', amount: '1200.00' }];
    const source = { stays, receipts, records: [], pricing: {}, roster: [] };
    const original = JSON.stringify(source);
    const result = await projectBilling({} as any, patient, { source });
    expect(result.reconciliation).toMatchObject({ required: true, accountPaid: 1200, unallocatedNet: 1200 });
    expect(result.reconciliation.cycleIdentityIssues).toHaveLength(2);
    expect(result.balances.explicitA).toMatchObject({ total: 1200, paid: 0, reconciliationRequired: true });
    expect(result.balances.explicitB).toMatchObject({ total: 1200, paid: 0, reconciliationRequired: true });
    expect(result.balances['shared-snapshot']).toBeUndefined();
    expect(JSON.stringify(source)).toBe(original);
    expect(result.stays).toEqual(stays);
  });
  it('does not prove legacy ownership from one remaining cycle or a saved aggregate', async () => {
    const start = new Date('2026-10-01T04:00:00Z');
    const cycle = String(start.getTime());
    const patient = { id: 'legacy', status: 'discharged', admission_date: start,
      admission_balances: { [cycle]: { total: 100, paid: 200, finalized: true } } };
    const result = await projectBilling({} as any, patient, { source: { stays: [], records: [], roster: [], pricing: {},
      receipts: [{ id: 'legacy', cycle_id: null, amount: '200.00', payment_date: start }] } });
    expect(result.reconciliation).toMatchObject({ required: true, accountPaid: 200, unallocatedNet: 200 });
    expect(result.balances[cycle]).toMatchObject({ total: 100, paid: 0, refundDue: 0 });
  });
  it('resolves missing stay identity only from a unique saved segment owner', () => {
    const patient = { admission_date: new Date(), admission_balances: { established: { segmentCharges: { segment: 1200 } } } };
    const stay = { id: 'segment', created_at: new Date(), admission_date: patient.admission_date };
    expect(stayCycle(stay, patient)).toBe('established');
    expect(stayCycle(stay, { ...patient, admission_balances: {} })).toBe('unresolved-stay:segment');
    expect(stayCycle(stay, { ...patient, admission_balances: { ...patient.admission_balances, other: { segmentCharges: { segment: 1200 } } } })).toBe('unresolved-stay:segment');
  });
  it('stamps admission identity for placements and rejects conflicting explicit or snapshot cycles', () => {
    const patient = { admission_date: new Date('2026-10-01T04:00:00Z') };
    const cycle = String(patient.admission_date.getTime());
    expect(newStayIdentity(patient, { admissionDate: new Date('2026-10-10T04:00:00Z') })).toEqual({ cycleId: cycle, snapshotAdmission: Number(cycle) });
    expect(() => newStayIdentity(patient, { cycleId: 'placement-time' })).toThrow(/cycle conflicts/);
    expect(() => newStayIdentity(patient, { cycleId: cycle, patientSnapshot: { admissionDate: 'stale-snapshot' } })).toThrow(/cycle conflicts/);
    expect(() => newStayIdentity(patient, { status: 'completed' })).toThrow(/cycle conflicts/);
    expect(() => newStayIdentity(patient, { billingSummary: { admissionId: 'stale' } })).toThrow(/cycle conflicts/);
  });
  it('does not certify the stored-field 800 credit without invoice evidence', async () => {
    const start = new Date('2026-10-01T04:00:00Z');
    const cycle = String(start.getTime());
    const patient = { id: 'missing-invoice', admission_date: start, status: 'discharged', advance_billed_amount: '3200.00',
      attendance_charges: '0.00', total_paid_amount: '4000.00', refund_due_amount: '0.00' };
    const result = await projectBilling({} as any, patient, { source: { stays: [], records: [], pricing: {}, roster: [],
      receipts: [{ id: 'receipt', cycle_id: cycle, amount: '4000.00' }] } });
    expect(result.reconciliation).toMatchObject({ required: true, accountPaid: 4000, unallocatedNet: 0,
      chargeIssues: [{ reason: 'missing_invoice_evidence' }] });
    expect(result.balances[cycle]).toMatchObject({ total: 3200, refundDue: 800, reconciliationRequired: true });
  });
});
