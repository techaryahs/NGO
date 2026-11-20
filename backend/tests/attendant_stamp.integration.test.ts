import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { pool, query } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { dayKey } from '../src/services/billing.js';
import { repairAttendantStamps } from '../src/services/attendant_repair.js';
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
    const discharge = await send('PUT', stayPath, { status: 'completed', completedAt: at(13, 3, 0) });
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
