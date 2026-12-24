import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { getClient, pool, query } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { dayKey, persistBilling, projectBilling } from '../src/services/billing.js';
import { repairAttendantIdentities, repairAttendantStamps } from '../src/services/attendant_repair.js';
import { repairStayTimelines, startTimelineRepair } from '../src/services/timeline_repair.js';
import { insertStayWithClient } from '../src/routes/stays.js';
import { installTestFirebaseKeys, signedTestToken } from './helpers/auth.js';

describe.skipIf(process.env.RUN_PG_INTEGRATION !== '1')('attendant stamp and stay deletion on disposable PostgreSQL', () => {
  const app = buildApp({ logger: false });
  const patientId = 'stamp-test';
  const helper = { id: 'stamp-helper', name: 'Synthetic Helper' };
  const joiner = { id: 'stamp-joiner', name: 'Synthetic Joiner' };
  const undated = { id: 'stamp-undated', name: 'Synthetic Undated' };
  const at = (day: number, hour = 6, minute = 1) => Date.UTC(2026, 10, day, hour, minute);
  const stayPath = '/stays/stamp-stay';
  const patientPath = `/patients/${patientId}`;
  const send = (method: any, url: string, payload?: any) => app.inject({ method, url: `/api${url}`,
    headers: { authorization: `Bearer ${signedTestToken()}` }, payload });
  const stay = async (id = 'stamp-stay') => (await query('SELECT * FROM stays WHERE id=$1', [id])).rows[0];
  const patient = async (id = patientId) => (await query('SELECT * FROM patients WHERE id=$1', [id])).rows[0];
  const roster = async (id?: string) => (await stay(id)).patient_snapshot.attendants;
  const createdOn = (id: string, date: string) => query('UPDATE patient_attendants SET created_at=$2 WHERE id=$1', [id, date]);
  const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

  async function create(admission: number, attendants = [helper], id = patientId, stayId = 'stamp-stay',
    placement?: { roomId: string; roomNumber: string; roomType: string; bedId: string }) {
    const response = await send('POST', '/patients/register', { id, fullName: 'Synthetic Episode',
      dateOfBirth: '1990-01-01', gender: 'Other', contactNumber: '000', emergencyContact: '000',
      emergencyContactName: 'Synthetic', medicalCondition: 'Synthetic', registrationDate: admission, attendants,
      stays: [{ id: stayId, ...(placement ?? { roomId: `lobby:${stayId}`, roomNumber: stayId, roomType: 'lobby' }), durationDays: 14 }] });
    expect(response.statusCode, response.body).toBe(201);
  }

  async function snapshot(people: any[], id = 'stamp-stay') {
    await query("UPDATE stays SET patient_snapshot=jsonb_set(patient_snapshot,'{attendants}',$2::jsonb) WHERE id=$1",
      [id, JSON.stringify(people)]);
  }

  const snapshotText = async (id = 'stamp-stay') =>
    (await query('SELECT patient_snapshot::text AS bytes FROM stays WHERE id=$1', [id])).rows[0].bytes;

  async function record(date: string, kind: string, payload: any, id = patientId) {
    await query('INSERT INTO attendance_records(id,patient_id,attendance_date,kind,payload) VALUES($1,$2,$3,$4,$5)',
      [`${kind}/${date}/${id}`, id, date, kind, payload]);
  }

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test' || process.env.POSTGRES_HOST !== '127.0.0.1' ||
        process.env.POSTGRES_PORT !== '55439' || process.env.POSTGRES_DB !== 'ngo_audit_workflows') {
      throw new Error('Refusing non-disposable attendant stamp database');
    }
    const identity = (await query("SELECT current_database() AS db,inet_server_port() AS port,current_setting('server_version_num')::int AS version")).rows[0];
    expect(identity).toMatchObject({ db: 'ngo_audit_workflows', port: 55439 });
    expect(identity.version).toBeGreaterThanOrEqual(160000);
    expect(identity.version).toBeLessThan(170000);
    await runMigrations();
  }, 30000);

  beforeEach(async () => {
    installTestFirebaseKeys();
    await query('TRUNCATE patients,rooms,users,payment_change_history CASCADE');
    await query("INSERT INTO users(id,email,name,role) VALUES('test-uid-admin','admin@ngo.test','Synthetic Admin','admin')");
  });

  afterAll(async () => { await app.close(); await pool.end(); });

  describe('cross-cycle day ownership', () => {
    const september = 1790497260000;
    const november = 1795005000000;
    const checkoutAt = Date.parse('2026-12-24T12:00:00+05:30');
    const plannedExit = new Date('2026-10-11T12:00:00+05:30');
    const settled = { total: 800, paid: 800, due: 0, status: 'Paid', finalized: true };

    async function settleNovember() {
      await create(november, [helper], patientId, '2B Lobby 1');
      for (const day of ['2026-11-18', '2026-11-19']) {
        await record(day, 'attendance', { status: 'Present' });
        await record(day, 'attendant_attendance', { [helper.id]: 'Present' });
      }
      await query(`INSERT INTO payments(id,patient_id,cycle_id,amount,payment_date)
        VALUES('nov-receipt',$1,$2,800,'2026-11-19')`, [patientId, String(november)]);
      const result = await send('POST', `${patientPath}/discharge`, { checkoutAt: at(19) });
      expect(result.statusCode, result.body).toBe(200);
      const balance = (await patient()).admission_balances[november];
      expect(balance).toMatchObject(settled);
      return balance;
    }

    async function reconstructSeptember(exit: Date) {
      const balance = await settleNovember();
      // Reproduce a later reconstruction with an earlier registration than the settled stay.
      await query("INSERT INTO rooms(id,room_number,room_type) VALUES('lobby:2B Lobby 2','2B Lobby 2','lobby')");
      await query(`INSERT INTO stays(id,patient_id,patient_name,patient_snapshot,room_id,room_number,room_type,
        cycle_id,admission_date,duration_days,expected_discharge_date,expiry_date,status,created_at,created_by)
        VALUES('sep',$1,'Synthetic Episode',$2,'lobby:2B Lobby 2','2B Lobby 2','lobby',$3,$4,14,$5,$5,'active','2026-12-22','test-uid-admin')`,
        [patientId, { admissionDate: september, attendants: [{ ...helper, startDate: '2026-09-27' }] },
          String(september), new Date(september), exit]);
      await query(`UPDATE patients SET admission_date=$2,registration_date=$2,exit_date=$3,status='active',
        discharge_date=NULL,room_id='lobby:2B Lobby 2',room_number='2B Lobby 2' WHERE id=$1`,
        [patientId, new Date(september), exit]);
      return balance;
    }

    it('Uma 5302: overdue financials quote matches the stored zero and keeps November settled', async () => {
      const balance = await reconstructSeptember(plannedExit);
      const saved = await send('POST', `${patientPath}/recalculate-billing`, {});
      expect(saved.statusCode, saved.body).toBe(200);
      const stored = (await patient()).admission_balances[september];
      expect(stored).toMatchObject({ total: 0, paid: 0, due: 0, status: 'Paid' });
      expect(stored.pendingAttendance.at(-1).day).toBe('2026-10-11');
      const before = await stay('2B Lobby 1');
      for (const suffix of ['', `?checkoutAt=${checkoutAt}`]) {
        const response = await send('GET', `${patientPath}/financials${suffix}`);
        expect(response.statusCode, response.body).toBe(200);
        const profile = response.json().patient;
        expect(profile).toMatchObject({ admissionDate: september, advanceBilledAmount: 0, totalPaidAmount: 0,
          currentDueAmount: 0, paymentStatus: 'Paid', totalPresentDays: 0, financialReconciliation: { accountNetPaid: 800 } });
        expect(profile.admissionBalances[september]).toMatchObject({ total: 0, paid: 0, due: 0, status: 'Paid',
          actualPatientPresentDays: 0, dayCharges: [], segmentCharges: { sep: 0 } });
        expect(profile.admissionBalances[november]).toEqual(balance);
      }
      expect((await patient()).admission_balances[september]).toEqual(stored);
      expect(await stay('2B Lobby 1')).toEqual(before);
    });

    it('persists each marked day once across overlapping episodes, including marks after November', async () => {
      const balance = await reconstructSeptember(new Date(checkoutAt));
      await record('2026-10-03', 'attendance', { status: 'Present' });
      await record('2026-12-02', 'attendance', { status: 'Present' });
      for (const body of [{}, { checkoutAt }]) {
        const saved = await send('POST', `${patientPath}/recalculate-billing`, body);
        expect(saved.statusCode, saved.body).toBe(200);
        const current = await patient();
        expect(current.admission_balances[september]).toMatchObject({ total: 400, due: 400, paid: 0,
          actualPatientPresentDays: 2, segmentDays: { sep: 2 }, segmentAttendantCharges: { sep: 0 } });
        expect(current.total_present_days).toBe(2);
        expect(current.admission_balances[november]).toEqual(balance);
        expect((await stay('sep')).total_cost).toBe('400.00');
        expect((await stay('2B Lobby 1')).total_cost).toBe('800.00');
      }
    });

    it('charges only the new mark after a sequential rejoin', async () => {
      const balance = await settleNovember();
      const registrationDate = at(22);
      const rejoin = await send('POST', `${patientPath}/rejoin`, { registrationDate, requestId: 'later',
        roomId: 'lobby:later', roomNumber: 'later', roomType: 'lobby', exitDate: null, exitDateUnconfirmed: true });
      expect(rejoin.statusCode, rejoin.body).toBe(201);
      await record('2026-11-23', 'attendance', { status: 'Present' });
      const result = await send('GET', `${patientPath}/financials?checkoutAt=${checkoutAt}`);
      expect(result.statusCode, result.body).toBe(200);
      const balances = result.json().patient.admissionBalances;
      expect(balances[registrationDate]).toMatchObject({ total: 200, due: 200, actualPatientPresentDays: 1 });
      expect(balances[november]).toEqual(balance);
    });
  });

  describe('finalized zero sweep', () => {
    const start = Date.UTC(2026, 6, 1, 6);
    const cycle = String(start);
    async function closed(days: number, paid: number, id = patientId, withAttendant = false) {
      await create(start, withAttendant ? [helper] : [], id);
      const result = await send('PUT', stayPath, { status: 'completed', completedAt: start + (days - 1) * 86400000 });
      expect(result.statusCode, result.body).toBe(200);
      expect((await patient(id)).admission_balances[cycle]).toMatchObject({ finalized: true, total: 0 });
      if (paid) await query(`INSERT INTO payments(id,patient_id,cycle_id,amount,payment_date)
        VALUES('receipt',$1,$2,$3,'2026-07-01')`, [id, cycle, paid]);
    }
    async function runSweep() {
      const log = logger();
      const stop = startTimelineRepair(log);
      await stop();
      expect(log.error.mock.calls).toEqual([]);
      return log;
    }
    it('reprices 64 backfilled days, persists stay totals and is idempotent', async () => {
      await closed(64, 24400, patientId, true);
      await query(`INSERT INTO attendance_records(id,patient_id,kind,attendance_date,payload)
        SELECT 'patient-'||n,$1,'attendance',date '2026-07-01'+n,'{"status":"Present"}'::jsonb FROM generate_series(0,63) n
        UNION ALL SELECT 'helper-'||n,$1,'attendant_attendance',date '2026-07-01'+n,
          jsonb_build_object('stamp-helper',CASE WHEN n<57 THEN 'Present' ELSE 'Absent' END) FROM generate_series(0,63) n`, [patientId]);
      const frozen = await projectBilling({ query } as any, await patient());
      expect(frozen.balances[cycle]).toMatchObject({ total: 0, refundDue: 24400 });
      const log = await runSweep();
      const after = await patient();
      expect(after.admission_balances[cycle]).toMatchObject({ total: 24400, netPaid: 24400, due: 0, refundDue: 0,
        finalized: true, status: 'Paid', actualPatientPresentDays: 64 });
      expect(after).toMatchObject({ advance_billed_amount: '24400.00', total_paid_amount: '24400.00',
        current_due_amount: '0.00', total_refund_due_amount: '0.00', payment_status: 'Paid' });
      const segment = await stay();
      expect(segment).toMatchObject({ total_cost: '24400.00', billing_summary: { amount: 24400, days: 64 } });
      expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ patientId, cycleId: cycle,
        paid: 24400, actualPatientPresentDays: 64 }), expect.any(String));
      const repeated = await runSweep();
      expect(repeated.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'frozen_zero_summary', repaired: 0 }), expect.any(String));
      expect(await patient()).toEqual(after);
      expect(await stay()).toEqual(segment);
    });
    it.each([[0, 200, 0], [100, 100, 0], [300, 0, 100]])('prices a present day independently of receipts (%i)', async (paid, due, refundDue) => {
      await closed(1, paid);
      await record('2026-07-01', 'attendance', { status: 'Present' });
      await runSweep();
      expect((await patient()).admission_balances[cycle]).toMatchObject({ total: 200, paid, due, refundDue, finalized: true });
    });
    it('repairs a prior zero without rewriting a later settled cycle', async () => {
      await closed(1, 200);
      await record('2026-07-01', 'attendance', { status: 'Present' });
      const other = String(at(1));
      const settled = { total: 800, paid: 800, netPaid: 800, finalized: true, preserved: 'exact' };
      await query(`UPDATE patients SET registration_date=$2,admission_date=$2,discharge_date=$2,
        advance_billed_amount=800,total_paid_amount=800,admission_balances=admission_balances || $3::jsonb WHERE id=$1`,
        [patientId, new Date(at(1)), { [other]: settled }]);
      await query(`INSERT INTO payments(id,patient_id,cycle_id,amount,payment_date)
        VALUES('second',$1,$2,800,'2026-11-01')`, [patientId, other]);
      await runSweep();
      const after = await patient();
      expect(after.admission_balances[cycle]).toMatchObject({ total: 200, netPaid: 200, refundDue: 0 });
      expect(after.admission_balances[other]).toEqual(settled);
      expect(after.advance_billed_amount).toBe('800.00');
      expect((await stay()).total_cost).toBe('200.00');
    });
    it.each(['genuine zero', 'finalized nonzero', 'denylisted ID', 'registration 5157', 'receipt only',
      'unallocated receipt', 'legacy unallocated invoice', 'fixed stay charge', 'missing checkout'])
      ('leaves %s untouched', async kind => {
        const id = kind === 'denylisted ID' ? '-Ozqd9YQ5zcYTreXw0A0' : patientId;
        await closed(1, kind === 'genuine zero' ? 0 : 250, id);
        if (!['genuine zero', 'receipt only'].includes(kind)) await record('2026-07-01', 'attendance', { status: 'Present' }, id);
        if (kind === 'finalized nonzero') await query(`UPDATE patients SET admission_balances=jsonb_set(admission_balances,
          ARRAY[$2,'total'],'123'::jsonb) WHERE id=$1`, [id, cycle]);
        if (kind === 'registration 5157') await query("UPDATE patients SET registration_number='5157' WHERE id=$1", [id]);
        if (kind === 'unallocated receipt') await query("UPDATE payments SET cycle_id=NULL WHERE patient_id=$1", [id]);
        if (kind === 'legacy unallocated invoice') {
          await query("UPDATE payments SET cycle_id=NULL,source='firebase_export' WHERE patient_id=$1", [id]);
          await query('UPDATE patients SET admission_balances=$2 WHERE id=$1', [id, { [cycle]: {
            total: 0, paid: 250, refunded: 0, netPaid: 250, due: 0, refundDue: 250, finalized: true,
          } }]);
        }
        if (kind === 'fixed stay charge') await query('UPDATE stays SET cost_override=999 WHERE patient_id=$1', [id]);
        if (kind === 'missing checkout') await query('UPDATE stays SET completed_at=NULL WHERE patient_id=$1', [id]);
        const before = [await patient(id), await stay()];
        const log = await runSweep();
        expect([await patient(id), await stay()]).toEqual(before);
        if (kind === 'receipt only') expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({
          patientId, cycleId: cycle, paid: 250, actualPatientPresentDays: 0 }), expect.any(String));
      });
  });

  it('S1 choke point preserves stored startDate and honors a deliberate endDate', async () => {
    await create(at(9), [helper, undated]);
    await snapshot([{ ...helper, startDate: '2026-11-11', endDate: '2026-11-17' }, undated]);
    const response = await send('PUT', patientPath, { attendants: [
      { ...helper, startDate: '2026-11-12', endDate: '2026-11-18' }, undated,
    ] });
    expect(response.statusCode, response.body).toBe(200);
    expect(await roster()).toEqual([
      expect.objectContaining({ id: helper.id, startDate: '2026-11-11', endDate: '2026-11-18' }),
      expect.objectContaining({ id: undated.id }),
    ]);
    expect((await roster())[1]).not.toHaveProperty('startDate');
  });

  it('S2 stay PUT re-anchors the earlier roster member and preserves a genuine joiner', async () => {
    await create(at(20), [helper, joiner, undated]);
    await createdOn(helper.id, '2026-11-08T19:00:00Z'); // 9 Nov in IST.
    await createdOn(joiner.id, '2026-11-09T19:00:00Z');
    await snapshot([{ ...helper, startDate: '2026-11-20', endDate: '2026-11-28' },
      { ...joiner, startDate: '2026-11-20' }, undated]);
    const response = await send('PUT', stayPath, { admissionDate: at(9), patientSnapshot: { attendants: [
      { ...helper, startDate: '2026-11-23' }, { ...joiner, startDate: '2026-11-24' }, undated,
    ] } });
    expect(response.statusCode, response.body).toBe(200);
    expect((await stay()).admission_date).toEqual(new Date(at(9)));
    expect(await roster()).toEqual([
      { ...helper, startDate: '2026-11-09', endDate: '2026-11-28' },
      { ...joiner, startDate: '2026-11-20' }, undated,
    ]);
  });

  it('keeps canonical IDs and dates on a names-only save, updating a matched entry in place', async () => {
    await create(at(9), [helper, joiner]);
    await snapshot([{ ...helper, relation: 'Sibling' }, { ...joiner, startDate: '2026-11-10' }]);
    const response = await send('PUT', stayPath, { patientSnapshot: { attendants: [
      { name: helper.name, relation: 'Parent' }, { name: joiner.name },
    ] }, attendantLabels: [helper.name, joiner.name] });
    expect(response.statusCode, response.body).toBe(200);
    expect(await roster()).toEqual([{ ...helper, relation: 'Parent' }, { ...joiner, startDate: '2026-11-10' }]);
    const rosterEdit = await send('PUT', patientPath, {
      attendants: [{ name: helper.name }, { name: helper.name }, { name: joiner.name }],
    });
    expect(rosterEdit.statusCode, rosterEdit.body).toBe(200);
    expect(rosterEdit.json().attendants.map((person: any) => person.id).sort()).toEqual([helper.id, joiner.id]);
  });

  it('resolves a provisional ID and creates a roster row only once for a new attendant', async () => {
    await create(at(9));
    const newPerson = { id: 'att_1760000000000_abc', name: 'New person', aadhaarNumber: '111122223333' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await send('PUT', stayPath, { patientSnapshot: { attendants: [
        { ...helper, id: 'att_1760000000001_ffe' }, newPerson,
      ] } });
      expect(response.statusCode, response.body).toBe(200);
    }
    const rows = (await query('SELECT id,name FROM patient_attendants WHERE patient_id=$1', [patientId])).rows;
    expect(rows).toHaveLength(2);
    const id = rows.find(row => row.name === newPerson.name)!.id;
    expect(id).not.toBe(newPerson.id);
    expect(await roster()).toMatchObject([{ ...helper }, { ...newPerson, id, identityAliases: [newPerson.id] }]);
  });

  it('keeps same-name roster rows when an older editor sends ambiguous names only', async () => {
    const one = { id: 'same-a', name: 'Same', aadhaarNumber: '111122223333' };
    const two = { id: 'same-b', name: 'Same', aadhaarNumber: '555566667777' };
    await create(at(9), [one, two]);
    const initial = await roster();
    const attendants = [{ name: one.name }, { name: two.name }];
    const saved = await send('PUT', stayPath, { patientSnapshot: { attendants } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(await roster()).toEqual(initial);
    const updated = await send('PUT', patientPath, { attendants });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().attendants.map((person: any) => person.id).sort()).toEqual([one.id, two.id]);
    expect(await roster()).toEqual(initial);
  });

  it('backfills a unique name, merges disjoint mark IDs, and flags ambiguous or conflicting identities', async () => {
    const identified = { ...helper, aadhaarNumber: '111122223333' };
    const overlap = { ...joiner, aadhaarNumber: '222233334444' };
    const ambiguous = { name: 'Same' };
    await create(at(9), [identified, overlap, { ...ambiguous, id: 'same-a' }, { ...ambiguous, id: 'same-b' }]);
    const alias = { ...identified, id: 'old-helper' };
    const conflicted = { ...overlap, id: 'overlap-helper' };
    const otherName = { ...identified, id: 'conflicting-name', name: 'Changed name' };
    const people = [{ name: helper.name }, alias, overlap, conflicted, ambiguous];
    await snapshot(people);
    await record('2026-11-09', 'attendant_attendance', { [helper.id]: 'Present', [overlap.id]: 'Present', [conflicted.id]: 'Present' });
    await record('2026-11-10', 'attendant_attendance', { [alias.id]: 'Present' });
    const denylisted = '-Ozqd9YQ5zcYTreXw0A0';
    await create(at(9), [{ ...undated }], denylisted, 'identity-excluded');
    await snapshot([{ name: undated.name }], 'identity-excluded');
    const log = logger();
    const readMarks = async () => (await query('SELECT * FROM attendance_records ORDER BY id')).rows;
    const originalMarks = await readMarks();
    expect(await repairAttendantIdentities(log)).toEqual({ repaired: 2, backfilled: 1, merged: 1, skipped: 2, failed: 0 });
    expect(await roster()).toEqual([{ name: helper.name, id: helper.id },
      { ...alias, id: helper.id, identityAliases: [alias.id] }, overlap, conflicted, ambiguous]);
    expect(await roster('identity-excluded')).toEqual([{ name: undated.name }]);
    expect(await readMarks()).toEqual(originalMarks);
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'attendant_identity_backfilled', patientId, attendantId: helper.id }), expect.any(String));
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'attendant_identity_merged', patientId, fromId: alias.id, toId: helper.id }), expect.any(String));
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'overlapping_present_marks', identities: [overlap.id, conflicted.id] }), expect.any(String));
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'unresolved_roster_identity', index: 4 }), expect.any(String));
    await snapshot([identified, otherName]);
    expect(await repairAttendantIdentities(log)).toEqual({ repaired: 0, backfilled: 0, merged: 0, skipped: 1, failed: 0 });
    expect(await roster()).toEqual([identified, otherName]);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'different_names_for_same_aadhaar', identities: [helper.id, otherName.id] }), expect.any(String));
  });

  it('rejects a new backdate, accepts shrinking a legacy overlap, and repairs the transfer rate', async () => {
    for (const [roomId, roomNumber, roomType] of [['private-room', '1A', 'private'], ['general-room', '1B', 'general']]) {
      const response = await send('POST', '/rooms', { id: roomId, roomNumber, roomType,
        beds: [{ id: `${roomId}-bed`, bedLabel: '1' }] });
      expect(response.statusCode, response.body).toBe(201);
    }
    const earlier = at(15, 3, 30);
    const shift = at(16, 12, 41);
    await create(earlier, [helper], patientId, 'stamp-stay', {
      roomId: 'private-room', roomNumber: '1A', roomType: 'private', bedId: 'private-room-bed',
    });
    const transfer = await send('POST', `${patientPath}/transfer`, { requestId: 'general-stay', expectedStayIds: ['stamp-stay'],
      shiftedAt: shift, roomId: 'general-room', roomNumber: '1B', roomType: 'general', bedId: 'general-room-bed', exitDate: at(17) });
    expect(transfer.statusCode, transfer.body).toBe(200);
    await record('2026-11-16', 'attendance', { status: 'Present' });
    await record('2026-11-16', 'attendant_attendance', { [helper.id]: { status: 'Present' } });
    const billDay = async () => (await projectBilling({ query } as any, await patient(), { includeDayCharges: true, asOf: at(17) }))
      .balances[String(earlier)].dayCharges.find((charge: any) => charge.day === '2026-11-16');
    expect(await billDay()).toMatchObject({ stayId: 'general-stay', amount: 400 });
    const backdate = await send('PUT', '/stays/general-stay', { admissionDate: at(15, 4) });
    expect(backdate.statusCode, backdate.body).toBe(400);
    expect(backdate.json().message).toMatch(/1B.*1A.*2026-11-15/);

    await query('UPDATE stays SET admission_date=$2 WHERE id=$1', ['general-stay', new Date(at(15, 4))]);
    // Both segments are explicitly identified. A later private admission owns
    // the day until the destination is restored to the shift.
    await query("UPDATE stays SET notes='Room transfer',admission_date=$2 WHERE id=$1", ['stamp-stay', new Date(at(15, 5))]);
    expect(await billDay()).toMatchObject({ stayId: 'stamp-stay', amount: 700 });
    await query('UPDATE stays SET admission_date=$2 WHERE id=$1', ['stamp-stay', new Date(earlier)]);
    const shortened = await send('PUT', stayPath, { completedAt: shift - 60000 });
    expect(shortened.statusCode, shortened.body).toBe(200);
    const extended = await send('PUT', stayPath, { completedAt: shift });
    expect(extended.statusCode, extended.body).toBe(400);
    expect(extended.json().message).toMatch(/1A.*1B/);
    expect((await send('PUT', stayPath, { notes: 'Room transfer' })).statusCode).toBe(200);
    await query('UPDATE stays SET completed_at=$2 WHERE id=$1', ['stamp-stay', new Date(shift)]);
    const log = logger();
    const financialBefore = (await patient()).admission_balances;
    expect(await repairStayTimelines(log)).toEqual({ repaired: 1, skipped: 1, failed: 0 });
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'timeline_repaired', patientId, stayId: 'general-stay', newAdmission: new Date(shift) }), expect.any(String));
    expect((await stay('general-stay')).admission_date).toEqual(new Date(shift));
    expect((await patient()).admission_balances).toEqual(financialBefore);
    expect(await billDay()).toMatchObject({ stayId: 'general-stay', amount: 400 });
    expect(await repairStayTimelines(logger())).toEqual({ repaired: 0, skipped: 0, failed: 0 });

    const frozen = { [earlier]: { total: 1234, finalized: true,
      segmentCharges: { 'stamp-stay': 700, 'general-stay': 534 } } };
    await query('UPDATE patients SET admission_balances=$2 WHERE id=$1', [patientId, frozen]);
    await query("UPDATE stays SET completed_at=NULL WHERE id='stamp-stay'");
    await query("UPDATE stays SET admission_date=$1,created_at=$2 WHERE id='general-stay'", [new Date(at(15, 4)), new Date(shift)]);
    expect(await repairStayTimelines(logger())).toEqual({ repaired: 1, skipped: 0, failed: 0 });
    expect((await stay('general-stay')).admission_date).toEqual(new Date(shift));
    expect((await patient()).admission_balances).toEqual(frozen);
    expect((await projectBilling({ query } as any, await patient())).balances[String(earlier)]).toMatchObject(frozen[earlier]);
  });

  it('requires admissionDate in the insert helper and the stay POST endpoint', async () => {
    const client = await getClient();
    try {
      await expect(insertStayWithClient(client, { patientId }, 'test-uid-admin')).rejects.toMatchObject({ statusCode: 400 });
    } finally { client.release(); }
    const response = await send('POST', '/stays', { patientId, roomId: 'lobby:test' });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().message).toContain('admissionDate');
  });

  it('S3 preserves new-association defaults, entry-day echoes and deliberate dates', async () => {
    const today = dayKey(Date.now());
    const admission = new Date(Date.parse(today) - 6 * 86400000);
    const date = dayKey(admission);
    const deliberate = dayKey(admission.getTime() + 3 * 86400000);
    await create(admission.getTime(), []);
    const response = await send('PUT', patientPath, { attendants: [
      helper, { ...joiner, startDate: today }, { ...undated, startDate: deliberate },
    ] });
    expect(response.statusCode, response.body).toBe(200);
    expect((await roster()).map((person: any) => person.startDate)).toEqual([date, date, deliberate]);
  });

  const late = { ...helper, startDate: '2026-11-20', identityAliases: ['legacy-helper'] };
  async function stamped() {
    await create(at(9));
    await createdOn(helper.id, '2026-11-12');
    await snapshot([late]);
  }

  it('T1 re-anchors an entirely hidden attendant and logs the original and corrected days', async () => {
    await stamped();
    await record(late.startDate, 'attendant_attendance', {
      [helper.id]: { status: 'Unmarked' }, [joiner.id]: 'Present',
    });
    const log = logger();
    expect(await repairAttendantStamps(log)).toEqual({ repaired: 1, skipped: 0, failed: 0 });
    expect(await roster()).toEqual([{ ...late, startDate: '2026-11-09' }]);
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'attendant_repaired', patientId,
      changes: [expect.objectContaining({ attendantId: helper.id, from: late.startDate, to: '2026-11-09' })],
    }), expect.any(String));
  });

  it.each([
    [late.startDate, { [helper.id]: 'Absent' }],
    [late.startDate, { [helper.id]: { status: 'Present' } }],
    ['2026-11-22', { 'legacy-helper': { status: 'Present' } }],
    ['2026-11-21', { attendantId: 'legacy-helper', status: 'Present' }],
  ] as const)('T2 preserves a late joiner marked on %s by ID or alias (%j)', async (day, payload) => {
    await stamped();
    await record(day, 'attendant_attendance', payload);
    expect(await repairAttendantStamps(logger())).toEqual({ repaired: 0, skipped: 1, failed: 0 });
    expect(await roster()).toEqual([late]);
  });

  it('T3 earlier Present evidence still wins even with later marks', async () => {
    await stamped();
    for (const day of ['2026-11-10', '2026-11-21']) {
      await record(day, 'attendant_attendance', { [helper.id]: { status: 'Present' } });
    }
    expect((await repairAttendantStamps(logger())).repaired).toBe(1);
    expect((await roster())[0].startDate).toBe('2026-11-09');
  });

  it('T2 a pre-existing roster row alone cannot override a marked late arrival', async () => {
    await stamped();
    await createdOn(helper.id, '2026-11-01');
    await record(late.startDate, 'attendant_attendance', { 'legacy-helper': { status: 'Absent' } });
    expect((await repairAttendantStamps(logger())).repaired).toBe(0);
    expect(await roster()).toEqual([late]);
  });

  it('T4 excludes a denylisted patient with no marks', async () => {
    await create(at(9), [helper], '-Ozqd9YQ5zcYTreXw0A0');
    await snapshot([late]);
    const before = await stay();
    expect(await repairAttendantStamps(logger())).toEqual({ repaired: 0, skipped: 0, failed: 0 });
    expect(await stay()).toEqual(before);
  });

  it('T5 a second sweep repairs nothing', async () => {
    await stamped();
    expect((await repairAttendantStamps(logger())).repaired).toBe(1);
    expect(await repairAttendantStamps(logger())).toEqual({ repaired: 0, skipped: 0, failed: 0 });
  });

  it('T6 patient PUT cannot inherit a completed same-day window from another cycle', async () => {
    await create(at(9));
    await query(`INSERT INTO stays SELECT (jsonb_populate_record(s, $1::jsonb)).*
      FROM stays s WHERE id='stamp-stay'`, [JSON.stringify({
      id: 'other-cycle', cycle_id: String(at(20)), status: 'completed',
      admission_date: new Date(at(20)), completed_at: new Date(at(20, 8)),
      patient_snapshot: { admissionDate: at(20), attendants: [{ ...late, endDate: late.startDate }] },
    })]);
    const response = await send('PUT', patientPath, { attendants: [helper] });
    expect(response.statusCode, response.body).toBe(200);
    expect((await roster())[0].startDate).toBe('2026-11-09');
    expect((await roster())[0]).not.toHaveProperty('endDate');
    expect((await roster('other-cycle'))[0].startDate).toBe(late.startDate);
  });

  const july = Date.UTC(2026, 6, 22, 6);
  const december = Date.UTC(2026, 11, 19, 6);
  const julyWindow = { ...helper, startDate: '2026-07-22', endDate: '2026-07-25' };
  const decemberWindow = { ...helper, startDate: '2026-12-19', endDate: '2026-12-21' };

  async function twoEpisodes() {
    await create(july);
    await snapshot([julyWindow]);
    const discharged = await send('PUT', stayPath, { status: 'completed', completedAt: Date.UTC(2026, 6, 26, 6) });
    expect(discharged.statusCode, discharged.body).toBe(200);
    const original = await snapshotText();
    const rejoin = await send('POST', `${patientPath}/rejoin`, {
      requestId: 'december', registrationDate: december, roomId: 'lobby:december',
      roomNumber: 'december', roomType: 'lobby', exitDate: null, exitDateUnconfirmed: true,
    });
    expect(rejoin.statusCode, rejoin.body).toBe(201);
    expect((await roster('december'))[0].startDate).toBe(decemberWindow.startDate);
    expect(await snapshotText()).toBe(original);
    return original;
  }

  it('V1 rejoin, December stay PUT and patient PUT leave the July snapshot byte-identical', async () => {
    const original = await twoEpisodes();
    const edit = await send('PUT', '/stays/december', {
      cycleId: String(december), patientSnapshot: { admissionDate: december, attendants: [decemberWindow] },
    });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(await snapshotText()).toBe(original);
    const updated = await send('PUT', patientPath, { attendants: [decemberWindow] });
    expect(updated.statusCode, updated.body).toBe(200);
    expect((await roster('december'))[0]).toMatchObject(decemberWindow);
    expect(await snapshotText()).toBe(original);
  });

  it('V1 patient PUT respects snapshot ownership on a legacy active stay without cycle_id', async () => {
    const original = await twoEpisodes();
    // Reconstructed legacy placement: only the snapshot identifies its admission.
    await query("UPDATE stays SET cycle_id=NULL,status='active',completed_at=NULL WHERE id='stamp-stay'");
    const edit = await send('PUT', patientPath, { attendants: [decemberWindow] });
    expect(edit.statusCode, edit.body).toBe(200);
    expect((await roster('december'))[0]).toMatchObject(decemberWindow);
    expect(await snapshotText()).toBe(original);
  });

  it('V1 stay PUT with a foreign episode snapshot preserves the target window and saves local edits', async () => {
    const original = await twoEpisodes();
    const edit = await send('PUT', stayPath, { notes: 'Local note',
      patientSnapshot: { admissionDate: december, attendants: [decemberWindow] } });
    expect(edit.statusCode, edit.body).toBe(200);
    expect((await stay()).notes).toBe('Local note');
    expect(await snapshotText()).toBe(original);
  });

  it.each([true, false])('V1 registration backdate moves an entry-day default with its own anchor (roster submitted %s)', async submitRoster => {
    await create(december);
    await createdOn(helper.id, '2026-12-19T06:00:00Z');
    expect((await roster())[0].startDate).toBe('2026-12-19');
    const edit = await send('PUT', patientPath, { registrationDate: july, ...(submitRoster ? { attendants: [helper] } : {}) });
    expect(edit.statusCode, edit.body).toBe(200);
    expect((await stay()).cycle_id).toBe(String(july));
    expect((await roster())[0].startDate).toBe('2026-07-22');
  });

  it('V1 a registration correction preserves a separately chosen arrival and end', async () => {
    await create(at(9), []);
    const arrival = { ...helper, startDate: '2026-11-12', endDate: '2026-11-16' };
    expect((await send('PUT', patientPath, { attendants: [arrival] })).statusCode).toBe(200);
    const edit = await send('PUT', patientPath, { registrationDate: july, attendants: [helper] });
    expect(edit.statusCode, edit.body).toBe(200);
    expect((await roster())[0]).toMatchObject(arrival);
  });

  it('V3 deleting the last historical stay leaves an unreceipted invoice indistinguishable from import', async () => {
    await twoEpisodes();
    const invoice = { cycleId: String(july), total: 1200, finalized: true, segmentCharges: { 'stamp-stay': 1200 } };
    await query('UPDATE patients SET admission_balances=$2 WHERE id=$1', [patientId, { [july]: invoice }]);
    expect((await send('DELETE', stayPath)).statusCode).toBe(200);
    expect(await stay()).toBeUndefined();
    const row = await patient();
    expect(row.admission_balances[july]).toEqual(invoice);
    const projection = await projectBilling({ query } as any, row);
    expect(projection.receipts).toHaveLength(0);
    expect(projection.balances[july]).toMatchObject({ ...invoice, due: 1200 });
    await persistBilling({ query } as any, projection);
    expect((await patient()).admission_balances[july]).toEqual(projection.balances[july]);
  });

  it('V5 a carried end matching the new admission must not close its open window', async () => {
    await create(at(23));
    const open = await snapshotText();
    const edit = await send('PUT', stayPath, { patientSnapshot: {
      admissionDate: at(8), attendants: [{ ...helper, startDate: '2026-11-08', endDate: '2026-11-23' }],
    } });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(await snapshotText()).toBe(open);
    expect((await roster())[0]).not.toHaveProperty('endDate');
  });

  it('V5 later profile edit keeps November snapshot-only history and a live roster window open', async () => {
    await create(at(23));
    const history = { ...joiner, startDate: '2026-11-23', relation: 'Brother', identityAliases: ['prior-id'] };
    const closed = { ...undated, startDate: '2026-11-23', endDate: '2026-11-26' };
    await snapshot([{ ...helper, startDate: '2026-11-23' }, history, closed]);
    const result = await send('PUT', patientPath, { attendants: [{ ...helper, relation: 'Parent' }] });
    expect(result.statusCode, result.body).toBe(200);
    const people = await roster();
    expect(people[0]).not.toHaveProperty('endDate');
    expect(people.slice(1)).toEqual([history, closed]);
    expect((await send('PUT', patientPath, { attendants: [] })).statusCode).toBe(200);
    const after = await roster();
    expect(after[0]).toEqual({ ...people[0], endDate: dayKey(Date.now()) });
    expect(after.slice(1)).toEqual([history, closed]);
  });

  it('T7 preserves explicit same-episode arrival and end days through a name edit', async () => {
    await create(at(9), []);
    const dates = { startDate: '2026-11-12', endDate: '2026-11-14' };
    for (const person of [{ ...helper, ...dates }, { ...helper, name: 'Corrected' }]) {
      const response = await send('PUT', patientPath, { attendants: [person] });
      expect(response.statusCode, response.body).toBe(200);
      expect((await roster())[0]).toMatchObject({ ...dates, name: person.name });
    }
  });

  it('T8 rejoin and an ordinary edit keep the new window open and the old window closed', async () => {
    await create(at(8));
    const ended = { ...helper, startDate: '2026-11-08', endDate: '2026-11-09' };
    await snapshot([ended]);
    expect((await send('PUT', stayPath, { status: 'completed', completedAt: at(9) })).statusCode).toBe(200);
    const rejoin = await send('POST', `${patientPath}/rejoin`, {
      requestId: 'carried', registrationDate: at(20), roomId: 'lobby:carried', roomNumber: 'carried',
      roomType: 'lobby', exitDate: null, exitDateUnconfirmed: true,
    });
    expect(rejoin.statusCode, rejoin.body).toBe(201);
    const open = (await roster('carried'))[0];
    expect(open.startDate).toBe('2026-11-20');
    expect(open).not.toHaveProperty('endDate');
    // A snapshot-only association is absent from the live roster sent by the editor.
    await snapshot([open, { ...joiner, startDate: open.startDate }], 'carried');
    expect((await send('PUT', patientPath, { attendants: [helper] })).statusCode).toBe(200);
    const edited = await roster('carried');
    expect(edited).toHaveLength(2);
    for (const person of edited) expect(person).not.toHaveProperty('endDate');
    expect(await roster()).toEqual([ended]);
  });

  it('T9 removing a live roster member closes only their window on the day of removal', async () => {
    await create(at(9), [helper, joiner]);
    const response = await send('PUT', patientPath, { attendants: [joiner] });
    expect(response.statusCode, response.body).toBe(200);
    const people = await roster();
    expect(people.find((p: any) => p.id === helper.id)).toMatchObject({
      startDate: '2026-11-09', endDate: dayKey(Date.now()),
    });
    expect(people.find((p: any) => p.id === joiner.id)).not.toHaveProperty('endDate');
  });

  it.each(['id', 'name'])('S4 sweep accepts earlier Present marks keyed by %s and reports unsupported dates', async (key) => {
    await create(at(9), [helper, joiner, undated]);
    await createdOn(helper.id, '2026-11-12');
    await createdOn(joiner.id, '2026-11-12');
    const original = [{ ...helper, startDate: '2026-11-20', endDate: '2026-11-25' },
      { ...joiner, startDate: '2026-11-20' }, undated];
    await snapshot(original);
    await record('2026-11-10', 'attendant_attendance', {
      [key === 'id' ? helper.id : helper.name]: { status: 'Present' }, [joiner.id]: { status: 'Absent' },
    });
    await record('2026-11-20', 'attendant_attendance', { [joiner.id]: 'Present' });
    const log = logger();
    expect(await repairAttendantStamps(log)).toEqual({ repaired: 1, skipped: 1, failed: 0 });
    expect(await roster()).toEqual([{ ...original[0], startDate: '2026-11-09' }, original[1], undated]);
    expect(log.info.mock.calls.filter(([data]) => data.event === 'attendant_repaired')).toHaveLength(1);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ skipped: [expect.objectContaining({
      attendantId: joiner.id, reason: 'no_earlier_present_mark_or_admission_roster_row',
    })] }), expect.any(String));
    expect(await repairAttendantStamps(logger())).toEqual({ repaired: 0, skipped: 1, failed: 0 });
  });

  it('S5 sweep uses early roster evidence, preserves finalized billing, and excludes the denylisted patient', async () => {
    await create(at(9), [helper, joiner]);
    await createdOn(helper.id, '2026-11-09');
    await createdOn(joiner.id, '2026-11-12');
    await snapshot([{ ...helper, startDate: '2026-11-20' }, { ...joiner, startDate: '2026-11-20' }]);
    await record('2026-11-21', 'attendant_attendance', { [joiner.id]: 'Present' });
    const balance = { [at(9)]: { finalized: true, total: 1000 } };
    await query('UPDATE patients SET admission_balances=$2 WHERE id=$1', [patientId, balance]);
    const excluded = '-Ozqd9YQ5zcYTreXw0A0';
    const excludedHelper = { id: 'excluded-helper', name: 'Synthetic Excluded' };
    await create(at(9), [excludedHelper], excluded, 'excluded-stay');
    await createdOn(excludedHelper.id, '2026-11-01');
    await snapshot([{ ...excludedHelper, startDate: '2026-11-20' }], 'excluded-stay');
    await record('2026-11-10', 'attendant_attendance', { [excludedHelper.id]: { status: 'Present' } }, excluded);
    const excludedBefore = await stay('excluded-stay');
    const before = await stay();
    const log = logger();
    expect(await repairAttendantStamps(log)).toEqual({ repaired: 1, skipped: 1, failed: 0 });
    expect(await roster()).toEqual([{ ...helper, startDate: '2026-11-09' }, { ...joiner, startDate: '2026-11-20' }]);
    expect(await stay()).toEqual({ ...before, patient_snapshot: { ...before.patient_snapshot, attendants: await roster() } });
    expect(await stay('excluded-stay')).toEqual(excludedBefore);
    expect((await patient()).admission_balances).toEqual(balance);
    expect(JSON.stringify([...log.info.mock.calls, ...log.warn.mock.calls])).not.toContain(excluded);
  });

  it.each(['finalized cycle balance', 'attendance', 'attendant_attendance', 'payments', 'empty'])(
    'S6 admin stay deletion (%s)', async condition => {
      const finalized = condition === 'finalized cycle balance';
      const readBed = async () => (await query('SELECT status,current_patient_id,current_stay_id FROM room_beds WHERE id=$1',
        ['stamp-bed'])).rows[0];
      if (finalized) {
        const room = await send('POST', '/rooms', { id: 'stamp-room', roomNumber: 'stamp-room', roomType: 'general',
          beds: [{ id: 'stamp-bed', bedLabel: '1' }] });
        expect(room.statusCode, room.body).toBe(201);
        await create(at(9), [helper], patientId, 'stamp-stay', {
          roomId: 'stamp-room', roomNumber: 'stamp-room', roomType: 'general', bedId: 'stamp-bed',
        });
        expect(await readBed()).toEqual({ status: 'occupied', current_patient_id: patientId, current_stay_id: 'stamp-stay' });
      } else {
        await create(at(9));
      }
      const cycle = String(at(9));
      if (finalized) await query('UPDATE patients SET admission_balances=$2 WHERE id=$1',
        [patientId, { [cycle]: { finalized: true } }]);
      if (condition === 'attendance') await record('2026-11-10', condition, { status: 'Present' });
      if (condition === 'attendant_attendance') await record('2026-11-10', condition, { [helper.id]: { status: 'Present' } });
      if (condition === 'payments') await query(
        "INSERT INTO payments(id,patient_id,cycle_id,amount,payment_date) VALUES('stamp-payment',$1,$2,100,'2026-11-01')",
        [patientId, cycle]);
      if (condition === 'empty') await record('2026-11-08', 'attendance', { status: 'Present' });
      const response = await send('DELETE', stayPath);
      expect(response.statusCode, response.body).toBe(200);
      expect(await stay()).toBeUndefined();
      if (finalized) expect(await readBed()).toEqual({ status: 'available', current_patient_id: null, current_stay_id: null });
    },
  );

  it.each(['stay first', 'patient first'])('S9 discharge, rejoin and backdate through the editor (%s)', async order => {
    await create(at(8));
    await createdOn(helper.id, '2026-10-19');
    const discharge = await send('PUT', stayPath, { status: 'completed', completedAt: at(9, 3, 0) });
    expect(discharge.statusCode, discharge.body).toBe(200);
    expect((await patient()).admission_balances[String(at(8))].finalized).toBe(true);
    const rejoin = await send('POST', `${patientPath}/rejoin`, {
      requestId: 'stamp-rejoin', registrationDate: at(20),
      roomId: 'lobby:stamp-rejoin', roomNumber: 'stamp-rejoin', roomType: 'lobby', exitDate: null, exitDateUnconfirmed: true,
    });
    expect(rejoin.statusCode, rejoin.body).toBe(201);
    const carried = (await roster('stamp-rejoin'))[0];
    expect(carried.startDate).toBe('2026-11-20');
    const editStay = () => send('PUT', '/stays/stamp-rejoin', { admissionDate: at(9), patientSnapshot: { attendants: [carried] } });
    const editPatient = () => send('PUT', patientPath, { registrationDate: at(9), attendants: [carried] });
    for (const edit of order === 'stay first' ? [editStay, editPatient] : [editPatient, editStay]) {
      const response = await edit();
      expect(response.statusCode, response.body).toBe(200);
    }
    const rejoined = await stay('stamp-rejoin');
    expect(rejoined.admission_date).toEqual(new Date(at(9)));
    expect(rejoined.cycle_id).toBe(String(at(9)));
    expect((await roster('stamp-rejoin'))[0].startDate).toBe('2026-11-09');
    const mark = await send('POST', '/attendance', { patientId, date: '2026-11-09', kind: 'attendant_attendance',
      payload: { [helper.id]: { attendantId: helper.id, status: 'Present' } } });
    expect(mark.statusCode, mark.body).toBe(200);
    const removed = await send('DELETE', stayPath);
    expect(removed.statusCode, removed.body).toBe(200);
    expect(await stay()).toBeUndefined();
  });
});
