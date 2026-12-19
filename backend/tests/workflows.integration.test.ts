import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from 'vitest';
import * as dbModule from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { pool, query } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { installTestFirebaseKeys, signedTestToken } from './helpers/auth.js';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dayKey, nextDay } from '../src/services/billing.js';
import { repairAdmissions } from '../src/services/admission_repair.js';
import { cleanupPendingPhotos } from '../src/services/photo_staging.js';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const enabled = process.env.RUN_PG_INTEGRATION === '1';
describe.skipIf(!enabled)('real PostgreSQL API workflows', () => {
  const app = buildApp({ logger: false });
  const headers = () => ({ authorization: `Bearer ${signedTestToken()}` });
  const send = async (method: any, url: string, payload?: any) => app.inject({ method, url: `/api${url}`, headers: headers(), payload });
  const patient = (id = 'p1') => ({ id, fullName: `Synthetic ${id}`, dateOfBirth: '1990-01-01', gender: 'Other', contactNumber: '000', emergencyContact: '000', emergencyContactName: 'Synthetic', medicalCondition: 'Synthetic', admissionDate: '2026-01-01', registrationDate: '2026-01-01', registrationNumber: id, allergies: 'retain', address: 'synthetic address', attendants: [{ name: 'Synthetic helper', age: '32' }], currentDueAmount: '10.00', advanceBilledAmount: '10.00' });
  const room = (id = 'r1') => ({ id, roomNumber: id, roomType: 'general', beds: [{ id: `${id}b1`, bedLabel: '1' }, { id: `${id}b2`, bedLabel: '2' }] });
  const stay = (id = 's1', patientId = 'p1', roomId = 'r1') => ({ id, patientId, roomId, bedId: `${roomId}b1`, durationDays: 2, admissionDate: '2026-01-01' });
  beforeAll(async () => {
    if (process.env.POSTGRES_HOST !== '127.0.0.1' || process.env.POSTGRES_DB !== 'ngo_audit_workflows' || process.env.POSTGRES_PORT !== '55439' || process.env.NODE_ENV !== 'test') throw new Error('Refusing non-disposable test database');
    const identity = (await query('SELECT current_database() AS db, inet_server_port() AS port, current_setting(\'server_version_num\')::int AS version')).rows[0];
    expect(identity).toMatchObject({ db: 'ngo_audit_workflows', port: 55439 });
    expect(identity.version).toBeGreaterThanOrEqual(160000); expect(identity.version).toBeLessThan(170000);
    await runMigrations();
  }, 30000);
  beforeEach(async () => {
    installTestFirebaseKeys();
    // Allowed only after the exact disposable connection assertion above.
    await query('TRUNCATE users, rooms, room_beds, patients, stays, patient_attendants, payments, attendance_records, patient_photos, pending_photos, sponsorships CASCADE');
    await query("INSERT INTO users(id,email,name,role) VALUES('test-uid-admin','admin@ngo.test','Synthetic Admin','admin')");
  });
  afterAll(async () => { await app.close(); await pool.end(); });
  describe('patient admission date filter', () => {
    const from = Date.parse('2026-11-29T00:00:00+05:30');
    const to = Date.parse('2026-11-30T00:00:00+05:30');
    const range = `admissionFrom=${from}&admissionTo=${to}`;

    beforeEach(async () => {
      const cases = [
        ['before', 'Robin Before', from - 1, 'active'],
        ['at-start', 'Robin Start', from, 'active'],
        ['z-in-window', 'Jamie Inside', to - 1, 'active'],
        ['a-in-window', 'Robin Discharged', to - 1, 'discharged'],
        ['at-end', 'Robin End', to, 'active'],
      ] as const;
      for (const [id, name, date, status] of cases) {
        await query(
          `INSERT INTO patients(id, full_name, date_of_birth, gender, contact_number, emergency_contact,
            emergency_contact_name, medical_condition, admission_date, status, created_by)
           VALUES ($1, $2, '1990-01-01', 'Other', '000', '000', 'Synthetic', 'Synthetic', $3, $4, 'test-uid-admin')`,
          [id, name, new Date(date), status],
        );
      }
    });

    it('B1 includes the start, excludes the end, and follows cursor pages', async () => {
      const url = `/patients?${range}&limit=1`;
      let cursor: string | undefined;
      for (const [id, admissionDate] of [
        ['z-in-window', to - 1],
        ['a-in-window', to - 1],
        ['at-start', from],
      ]) {
        const response = await send('GET', cursor ? `${url}&cursor=${encodeURIComponent(cursor)}` : url);
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toMatchObject([{ id, admissionDate }]);
        const next = response.headers['x-next-cursor'];
        if (id === 'at-start') expect(next).toBeUndefined();
        else expect(next).toEqual(expect.any(String));
        cursor = next as string | undefined;
      }
    });

    it('B2 intersects the admission window with search and status', async () => {
      const response = await send('GET', `/patients?${range}&search=robin&status=active`);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().map((row: { id: string }) => row.id)).toEqual(['at-start']);
    });

    it('B3 rejects missing, non-integer, duplicate and unordered bounds', async () => {
      for (const query of [
        `admissionFrom=${from}`,
        `admissionTo=${to}`,
        `admissionFrom=invalid&admissionTo=${to}`,
        `admissionFrom=${from}.5&admissionTo=${to}`,
        `admissionFrom=${from}&${range}`,
        `admissionFrom=${from}&admissionTo=${from}`,
        `admissionFrom=${to}&admissionTo=${from}`,
      ]) {
        const response = await send('GET', `/patients?${query}`);
        expect(response.statusCode, response.body).toBe(400);
      }
    });

    it('B4 keeps the original unfiltered result and order', async () => {
      const response = await send('GET', '/patients');
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().map((row: { id: string }) => row.id)).toEqual([
        'at-end', 'z-in-window', 'a-in-window', 'at-start', 'before',
      ]);
    });
  });

  it('registers the repair job on actual server startup', async () => {
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: process.cwd(), env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', LOG_LEVEL: 'info' },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let output = '';
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Server startup timed out: ${output}`)), 12000);
        child.once('error', error => { clearTimeout(timeout); reject(error); });
        child.once('exit', code => { clearTimeout(timeout); reject(new Error(`Server exited ${code}: ${output}`)); });
        child.stderr.on('data', chunk => { output += chunk; });
        child.stdout.on('data', chunk => {
          output += chunk;
          if (output.includes('admission_repair_registered') && output.includes('admission_repair_summary')) {
            clearTimeout(timeout); resolve();
          }
        });
      });
      const line = output.split(/\r?\n/).find(line => line.includes('admission_repair_registered'))!;
      expect(JSON.parse(line)).toMatchObject({ event: 'admission_repair_registered', intervalMs: 3600000, runOnStartup: true });
      console.log(line);
    } finally {
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill();
      if (child.exitCode == null && child.signalCode == null) await exited;
    }
  }, 15000);
  it.each(['/patients', '/patients/register'])('requires a valid registration date on %s', async url => {
    for (const registrationDate of [undefined, null, 'invalid', '2026-02-30']) {
      expect((await send('POST', url, { ...patient(), registrationDate })).statusCode).toBe(400);
    }
    expect((await query('SELECT id FROM patients')).rows).toHaveLength(0);
  });
  it.each([false, true])('rejoin derives every admission identity from registration (update=%s)', async update => {
    await send('POST', '/rooms', room());
    await send('POST', '/patients', patient());
    await query("UPDATE patients SET status='discharged',discharge_date='2026-01-02',registration_date='2026-08-29T00:00:00Z' WHERE id='p1'");
    const registrationDate = update ? '2026-09-01' : '2026-08-29';
    const request = { requestId: 'rejoin-registration', admissionDate: '2099-01-01', ...(update ? { registrationDate } : {}),
      exitDate: null, exitDateUnconfirmed: true, roomId: 'r1', roomNumber: 'r1', roomType: 'general', bedId: 'r1b1' };
    const response = await send('POST', '/patients/p1/rejoin', request);
    expect(response.statusCode, response.body).toBe(201);
    const epoch = Date.parse(registrationDate);
    expect(response.json().patient).toMatchObject({ admissionDate: epoch, registrationDate: epoch });
    expect(response.json().stays[0]).toMatchObject({ admissionDate: epoch, cycleId: String(epoch), patientSnapshot: { admissionDate: epoch } });
    expect((await send('POST', '/patients/p1/rejoin', { ...request, admissionDate: 'ignored' })).statusCode).toBe(200);
  });
  describe('rejoin registration fallback', () => {
    const dischargeDate = '2026-01-10T12:00:00.000Z';
    const staleDate = '2026-01-01T00:00:00.000Z';
    const eligibleDate = '2026-01-11T12:34:56.789Z';
    const request = () => ({ requestId: 'rejoin-fallback', exitDate: null, exitDateUnconfirmed: true,
      roomId: 'r1', roomNumber: 'r1', roomType: 'general', bedId: 'r1b1' });
    const seed = async (registrationDate = staleDate) => {
      expect((await send('POST', '/rooms', room())).statusCode).toBe(201);
      expect((await send('POST', '/patients', patient())).statusCode).toBe(201);
      await query("UPDATE patients SET status='discharged',discharge_date=$1,registration_date=$2 WHERE id='p1'", [dischargeDate, registrationDate]);
    };
    it.each([
      { name: 'no dates', stored: staleDate, body: {}, effective: null },
      { name: 'echoed stale registration', stored: staleDate, body: { registrationDate: staleDate }, effective: null },
      { name: 'early registration', stored: staleDate, body: { registrationDate: '2026-01-05' }, effective: null },
      { name: 'explicit eligible registration', stored: staleDate, body: { registrationDate: eligibleDate }, effective: eligibleDate },
      { name: 'explicit discharge instant', stored: staleDate, body: { registrationDate: dischargeDate }, effective: dischargeDate },
      { name: 'eligible stored registration', stored: eligibleDate, body: {}, effective: eligibleDate },
      { name: 'early body with eligible stored registration', stored: eligibleDate, body: { registrationDate: staleDate }, effective: eligibleDate },
    ])('$name preserves one effective admission and retry identity', async ({ stored, body, effective }) => {
      await seed(stored);
      const info = vi.spyOn(app.log, 'info');
      try {
        const payload = { ...request(), ...body };
        const before = Date.now();
        const response = await send('POST', '/patients/p1/rejoin', payload);
        const after = Date.now();
        expect(response.statusCode, response.body).toBe(201);
        const current = (await query("SELECT * FROM patients WHERE id='p1'")).rows[0];
        const epoch = new Date(current.registration_date).getTime();
        if (effective) expect(epoch).toBe(Date.parse(effective));
        else { expect(epoch).toBeGreaterThanOrEqual(before); expect(epoch).toBeLessThanOrEqual(after); }
        expect(current.status).toBe('active');
        expect(new Date(current.admission_date).getTime()).toBe(epoch);
        expect(response.json().patient).toMatchObject({ registrationDate: epoch, admissionDate: epoch });
        const stays = (await query("SELECT * FROM stays WHERE patient_id='p1'")).rows;
        expect(stays).toHaveLength(1);
        const fingerprint = createHash('sha256').update(JSON.stringify(['p1', epoch, null, true, 'r1', 'r1b1', null])).digest('hex');
        expect(stays[0]).toMatchObject({ cycle_id: String(epoch), room_id: 'r1', bed_id: 'r1b1',
          patient_snapshot: { rejoinFingerprint: fingerprint, admissionDate: epoch, plannedExitConfirmed: false } });
        expect(new Date(stays[0].admission_date).getTime()).toBe(epoch);
        const retry = await send('POST', '/patients/p1/rejoin', payload);
        expect(retry.statusCode, retry.body).toBe(200);
        expect(retry.json()).toEqual({ ...response.json(), idempotentRetry: true });
        const repeat = await send('POST', '/patients/p1/rejoin', { ...payload, requestId: 'second-rejoin' });
        expect(repeat.statusCode, repeat.body).toBe(400);
        expect(repeat.json().message).toBe('Rejoin requires a discharged patient without an active stay; update the registration date to on or after the previous discharge');
        expect((await query("SELECT registration_date FROM patients WHERE id='p1'")).rows[0].registration_date).toEqual(current.registration_date);
        expect((await query("SELECT * FROM stays WHERE patient_id='p1'")).rows).toEqual(stays);
        const advances = info.mock.calls.map(([entry]) => entry as any).filter(entry => entry?.event === 'rejoin_registration_advanced');
        expect(advances).toHaveLength(effective ? 0 : 1);
        if (!effective) {
          expect(advances[0]).toMatchObject({ patientId: 'p1', previousRegistrationDate: new Date(stored),
            newRegistrationDate: new Date(epoch), dischargeDate: new Date(dischargeDate) });
        }
      } finally { info.mockRestore(); }
    });
    it.each(['not discharged', 'active stay'])('preserves the gate for %s without advancing registration', async gate => {
      await seed();
      if (gate === 'not discharged') await query("UPDATE patients SET status='active' WHERE id='p1'");
      else {
        await query("UPDATE patients SET status='active' WHERE id='p1'");
        expect((await send('POST', '/stays', stay())).statusCode).toBe(201);
        await query("UPDATE patients SET status='discharged' WHERE id='p1'");
      }
      const before = (await query("SELECT * FROM patients WHERE id='p1'")).rows;
      const staysBefore = (await query("SELECT * FROM stays WHERE patient_id='p1'")).rows;
      const info = vi.spyOn(app.log, 'info');
      try {
        const response = await send('POST', '/patients/p1/rejoin', { ...request(), registrationDate: eligibleDate });
        expect(response.statusCode, response.body).toBe(400);
        expect(response.json().message).toBe('Rejoin requires a discharged patient without an active stay; update the registration date to on or after the previous discharge');
        expect((await query("SELECT * FROM patients WHERE id='p1'")).rows).toEqual(before);
        expect((await query("SELECT * FROM stays WHERE patient_id='p1'")).rows).toEqual(staysBefore);
        expect(info.mock.calls.filter(([entry]) => (entry as any)?.event === 'rejoin_registration_advanced')).toHaveLength(0);
      } finally { info.mockRestore(); }
    });
  });
  it('rejects rejoin before discharge and rolls back a registration update', async () => {
    await send('POST', '/patients', patient());
    await query("UPDATE patients SET status='discharged',discharge_date='2026-01-10' WHERE id='p1'");
    const response = await send('POST', '/patients/p1/rejoin', { requestId: 'bad-rejoin', registrationDate: '2026-01-05',
      admissionDate: '2099-01-01', exitDate: null, exitDateUnconfirmed: true, roomId: 'r1', roomNumber: 'r1', roomType: 'general' });
    expect(response.statusCode).toBe(400);
    expect(response.json().message).toContain('update the registration date');
    expect(new Date((await query("SELECT registration_date FROM patients WHERE id='p1'")).rows[0].registration_date).getTime()).toBe(Date.parse('2026-01-01'));
  });
  it('derives PUT admission only for a changed registration and preserves it on unrelated edits', async () => {
    await send('POST', '/patients', patient());
    const response = await send('PUT', '/patients/p1', { admissionDate: '2099-01-01', registrationDate: '2026-08-29' });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ admissionDate: Date.parse('2026-08-29'), registrationDate: Date.parse('2026-08-29') });
    await query("UPDATE patients SET admission_date='2026-11-01T00:00:00Z' WHERE id='p1'");
    expect((await send('PUT', '/patients/p1', { notes: 'Unrelated edit' })).json().admissionDate).toBe(Date.parse('2026-11-01'));
    const stored = (await query("SELECT admission_date=registration_date AS aligned FROM patients WHERE id='p1'")).rows[0];
    expect(stored.aligned).toBe(false);
  });
  it('anchors a first stay to registration and preserves an established cycle segment date', async () => {
    await send('POST', '/rooms', room());
    await send('POST', '/patients', patient());
    const first = await send('POST', '/stays', { ...stay(), admissionDate: '2099-01-01' });
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json().admissionDate).toBe(Date.parse('2026-01-01'));
    const segment = await send('POST', '/stays', { ...stay('segment'), bedId: 'r1b2', admissionDate: '2026-01-03' });
    expect(segment.statusCode, segment.body).toBe(201);
    expect(segment.json()).toMatchObject({ admissionDate: Date.parse('2026-01-03'), cycleId: String(Date.parse('2026-01-01')) });
  });
  async function entryStampedFixture() {
    await send('POST', '/rooms', room());
    expect((await send('POST', '/patients/register', { ...patient(), attendants: [], stays: [stay()] })).statusCode).toBe(201);
    const old = Date.parse('2026-11-01T10:05:00Z'), reg = Date.parse('2026-08-29');
    const transfer = Date.parse('2026-11-02');
    await query('UPDATE patients SET admission_date=$1,registration_date=$2,admission_balances=$3::jsonb WHERE id=\'p1\'',
      [new Date(old), new Date(reg), JSON.stringify({ [old]: { cycleId: String(old), total: 100, segmentCharges: { s1: 100 } } })]);
    await query('UPDATE stays SET admission_date=$1,cycle_id=$2,patient_snapshot=$3::jsonb,billing_summary=$4::jsonb WHERE id=\'s1\'',
      [new Date(old), String(old), JSON.stringify({ admissionDate: old, billingSummary: { admissionId: String(old) }, retained: true }), JSON.stringify({ admissionId: String(old), cycleId: String(old), amount: 100 })]);
    await query(`INSERT INTO stays(id,patient_id,patient_name,room_id,room_number,room_type,admission_date,expected_discharge_date,expiry_date,cycle_id,patient_snapshot,duration_days,created_by)
      VALUES('transfer','p1','Synthetic','r1','r1','general',$1,$1,$1,$2,$3::jsonb,1,'test-uid-admin')`, [new Date(transfer), String(old), JSON.stringify({ admissionDate: old })]);
    await query("INSERT INTO payments(id,patient_id,cycle_id,amount,payment_date) VALUES('repair-receipt','p1',$1,100,'2026-11-01')", [String(old)]);
    return { old, reg, transfer };
  }
  it('repairs entry-stamped admission identities and receipts once, preserving transfer dates and amounts', async () => {
    const { old, reg, transfer } = await entryStampedFixture();
    await send('POST', '/patients', { ...patient('before'), registrationDate: '2026-09-01' });
    await query("UPDATE patients SET admission_date='2026-08-01' WHERE id='before'");
    const before = (await query("SELECT row_to_json(p) AS data FROM patients p WHERE id='before'")).rows[0];
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    expect(await repairAdmissions(log)).toEqual({ repaired: 1, skipped: 0, failed: 0 });
    const patientRow = (await query("SELECT * FROM patients WHERE id='p1'")).rows[0];
    expect(new Date(patientRow.admission_date).getTime()).toBe(reg);
    expect(patientRow.admission_balances).toEqual({ [reg]: { cycleId: String(reg), total: 100, segmentCharges: { s1: 100 } } });
    const stays = (await query("SELECT * FROM stays WHERE patient_id='p1' ORDER BY id")).rows;
    expect(stays.map(s => new Date(s.admission_date).getTime())).toEqual([reg, transfer]);
    for (const s of stays) {
      expect(s.cycle_id).toBe(String(reg));
      expect(s.patient_snapshot.admissionDate).toBe(reg);
      expect(s.billing_summary).toMatchObject({ admissionId: String(reg), cycleId: String(reg) });
    }
    expect(stays[0].patient_snapshot).toMatchObject({ retained: true, billingSummary: { admissionId: String(reg) } });
    expect(stays[0].billing_summary.amount).toBe(100);
    expect((await query("SELECT cycle_id,amount::text FROM payments WHERE id='repair-receipt'")).rows[0]).toEqual({ cycle_id: String(reg), amount: '100.00' });
    expect((await query("SELECT row_to_json(p) AS data FROM patients p WHERE id='before'")).rows[0]).toEqual(before);
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'admission_repaired', patientId: 'p1', oldAdmission: old, newAdmission: reg }), 'Admission repaired');
    expect(await repairAdmissions(log)).toEqual({ repaired: 0, skipped: 0, failed: 0 });
    expect((await query("SELECT * FROM stays WHERE patient_id='p1' ORDER BY id")).rows).toEqual(stays);
  });
  it.each(['target', 'unallocated', 'anchor'])('skips a repair with %s ambiguity without partial writes', async reason => {
    const { reg } = await entryStampedFixture();
    if (reason === 'target') await query('UPDATE patients SET admission_balances=admission_balances || $1::jsonb WHERE id=\'p1\'', [JSON.stringify({ [reg]: { total: 99 } })]);
    if (reason === 'unallocated') await query("UPDATE payments SET cycle_id=NULL WHERE id='repair-receipt'");
    if (reason === 'anchor') await query("UPDATE stays SET admission_date='2026-08-01' WHERE id='s1'");
    const before = (await query("SELECT row_to_json(p) AS data FROM patients p WHERE id='p1'")).rows[0];
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    expect(await repairAdmissions(log)).toEqual({ repaired: 0, skipped: 1, failed: 0 });
    expect((await query("SELECT row_to_json(p) AS data FROM patients p WHERE id='p1'")).rows[0]).toEqual(before);
    expect(log.warn).toHaveBeenCalledOnce();
  });
  it.each([0, 5])('post-admission attendee joining on offset %i persists attendance, charges and two-step collection', async offset => {
    const id = randomUUID(), rid = randomUUID().slice(0, 16), sid = randomUUID(), aid = randomUUID();
    // Ten inclusive dates require an exit after 09:00 IST. A date-only
    // timestamp is 05:30 IST and correctly excludes its checkout date.
    const start = '2026-10-01', exit = '2026-10-10';
    const days = Array.from({ length: 10 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`);
    const cid = String(Date.parse(start));
    expect((await send('POST', '/rooms', room(rid))).statusCode).toBe(201);
    const registered = await send('POST', '/patients/register', { ...patient(id), attendants: [], admissionDate: start,
      registrationDate: start, exitDate: exit + 'T14:30:00Z', currentDueAmount: 0, advanceBilledAmount: 0,
      stays: [{ ...stay(sid, id, rid), admissionDate: start, durationDays: 10 }] });
    expect(registered.statusCode).toBe(201);
    const financials = async () => (await send('GET', `/patients/${id}/financials`)).json().patient;
    expect(await financials()).toMatchObject({ advanceBilledAmount: 2000, currentDueAmount: 2000 });
    const receipt = (amount: number) => ({ id: randomUUID(), patientId: id, cycleId: cid, amount, method: 'ONLINE',
      date: Date.now(), transactionId: randomUUID(), totalAmount: 2000 + (10 - offset) * 200, collectOutstanding: true });
    expect((await send('POST', '/payments', receipt(2000))).statusCode).toBe(201);
    const helper = { id: aid, name: `Attendant ${aid}`, startDate: days[offset], relation: 'Family' };
    expect((await send('PUT', `/patients/${id}`, { attendants: [helper] })).statusCode).toBe(200);
    // Same Edit Details request, including an old arrival date, is idempotent.
    expect((await send('PUT', `/patients/${id}`, { attendants: [helper] })).statusCode).toBe(200);
    const stays = (await send('GET', `/stays?patientId=${id}`)).json();
    expect(stays).toHaveLength(1);
    expect(stays[0]).toMatchObject({ id: sid, patientId: id, attendantCount: 1,
      patientSnapshot: { attendants: [{ id: aid, startDate: days[offset] }] } });
    expect((await query('SELECT id FROM patient_attendants WHERE patient_id=$1', [id])).rows).toHaveLength(1);
    expect((await send('GET', `/attendance?patientId=${id}&kind=attendant_attendance&format=map`)).json()).toEqual({});
    if (offset) for (const payload of [
      { [aid]: { attendantId: aid, attendantName: helper.name, status: 'Present' } },
      { [helper.name]: { attendantName: helper.name, status: 'Present' } },
      { attendantName: helper.name, status: 'Present' },
    ]) expect((await send('POST', '/attendance', { patientId: id, date: days[0], kind: 'attendant_attendance', payload })).statusCode).toBe(400);
    for (const date of days) {
      expect((await send('POST', '/attendance', { patientId: id, date, payload: { status: 'Present' } })).statusCode).toBe(200);
      if (date < days[offset]) continue;
      const mark = { date, kind: 'attendant_attendance', records: { [id]: { [aid]: { attendantId: aid, attendantName: helper.name, status: 'Present' } } } };
      expect((await send('POST', '/attendance/bulk', mark)).statusCode).toBe(200);
      expect((await send('POST', '/attendance/bulk', mark)).statusCode).toBe(200);
    }
    const billed = 2000 + (10 - offset) * 200;
    const updated = await send('POST', `/patients/${id}/recalculate-billing`, {});
    expect(updated.statusCode).toBe(200);
    expect(updated.json().patient).toMatchObject({ advanceBilledAmount: billed, totalPaidAmount: 2000, currentDueAmount: billed - 2000 });
    expect(updated.json().stays[0]).toMatchObject({ baseCost: 2000, extraAttendantCost: billed - 2000, totalCost: billed });
    const due = billed - 2000;
    const partial = receipt(due / 2);
    expect((await send('POST', '/payments', partial)).statusCode).toBe(201);
    expect(await financials()).toMatchObject({ currentDueAmount: due / 2 });
    // Void the partial collection to exercise the same final two-receipt result.
    expect((await send('DELETE', `/payments/${partial.id}`)).statusCode).toBe(200);
    const final = receipt(due);
    expect((await send('POST', '/payments', final)).statusCode).toBe(201);
    expect((await send('POST', '/payments', final)).statusCode).toBe(200);
    const p = (await send('GET', `/patients/${id}`)).json();
    expect(p).toMatchObject({ advanceBilledAmount: billed, totalPaidAmount: billed, currentDueAmount: 0, paymentPending: false });
    expect(p.payments).toHaveLength(2);
    const ledger = (await send('GET', `/payments?patientId=${id}`)).json();
    expect(ledger).toHaveLength(2);
    expect(ledger.map((r: any) => r.amount).sort()).toEqual([2000, due].sort());
    expect(ledger.find((r: any) => r.id === final.id)).toMatchObject({ cycleId: cid, method: 'ONLINE', transactionId: final.transactionId, date: final.date });
    expect(await financials()).toMatchObject({ advanceBilledAmount: billed, totalPaidAmount: billed, currentDueAmount: 0 });
    const attendance = (await send('GET', `/attendance?patientId=${id}&kind=attendant_attendance&startDate=${start}&endDate=${exit}`)).json();
    expect(attendance).toHaveLength(10 - offset);
    expect(attendance.every((r: any) => r.date >= days[offset] && r.payload[aid].status === 'Present')).toBe(true);
  });

  it('admission-time attendant is snapshotted, and invalid/foreign attendee edits roll back', async () => {
    const id = randomUUID(), rid = randomUUID().slice(0, 16), aid = randomUUID(), sid = randomUUID();
    await send('POST', '/rooms', room(rid));
    expect((await send('POST', '/patients/register', { ...patient(id), admissionDate: '2026-10-01', registrationDate: '2026-10-01', exitDate: '2026-10-10',
      attendants: [{ id: aid, name: `Attendant ${aid}` }], stays: [{ ...stay(sid, id, rid), admissionDate: '2026-10-01', durationDays: 10 }] })).statusCode).toBe(201);
    expect((await send('GET', `/stays/${sid}`)).json().patientSnapshot.attendants).toMatchObject([{ id: aid }]);
    const before = (await send('GET', `/patients/${id}`)).json();
    for (const attendants of [
      [{ id: aid, name: 'One' }, { id: aid, name: 'Duplicate' }],
      [{ id: randomUUID(), name: 'Invalid date', startDate: '2026-02-30' }],
      [{ id: randomUUID(), name: 'Before admission', startDate: '2026-09-30' }],
    ]) expect((await send('PUT', `/patients/${id}`, { attendants })).statusCode).toBe(400);
    expect((await send('GET', `/patients/${id}`)).json()).toEqual(before);
    const other = randomUUID();
    await send('POST', '/patients', { ...patient(other), attendants: [] });
    expect((await send('PUT', `/patients/${other}`, { attendants: [{ id: aid, name: 'Foreign identity' }] })).statusCode).toBe(409);
  });

  it('simultaneous edits cannot assign one attendant identity to two different patients', async () => {
    const first = randomUUID(), second = randomUUID(), aid = randomUUID();
    for (const id of [first, second]) expect((await send('POST', '/patients', { ...patient(id), attendants: [] })).statusCode).toBe(201);
    const results = await Promise.all([first, second].map(id => send('PUT', `/patients/${id}`, { attendants: [{ id: aid, name: id }] })));
    expect(results.map(r => r.statusCode).sort()).toEqual([200, 409]);
    const rows = (await query('SELECT patient_id,name FROM patient_attendants WHERE id=$1', [aid])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe(rows[0].patient_id);
  });

  describe('patient attendant save in a room with maxAttendants set to two', () => {
    const existingAttendants = [
      { id: 'existing-helper', name: 'Existing helper' },
      { id: 'departing-helper', name: 'Departing helper' },
    ];
    const newAttendants = [
      { id: 'replacement-helper', name: 'Replacement helper' },
      { id: 'additional-helper', name: 'Additional helper' },
    ];

    beforeEach(async () => {
      const admissionDate = dayKey(Date.now());
      const createdRoom = await send('POST', '/rooms', { ...room(), maxAttendants: 2 });
      expect(createdRoom.statusCode, createdRoom.body).toBe(201);
      expect(createdRoom.json().maxAttendants).toBe(2);
      const registered = await send('POST', '/patients/register', {
        ...patient(), admissionDate, registrationDate: admissionDate, exitDate: nextDay(admissionDate, 9),
        attendants: existingAttendants,
        stays: [{ ...stay(), admissionDate, durationDays: 10 }],
      });
      expect(registered.statusCode, registered.body).toBe(201);
    });

    it('saves three attendants including one with a future end date', async () => {
      const endDate = nextDay(dayKey(Date.now()));
      const attendants = [existingAttendants[0], { ...existingAttendants[1], endDate }, newAttendants[0]];
      const response = await send('PUT', '/patients/p1', { attendants });
      expect(response.statusCode, response.body).toBe(200);

      const roster = await query('SELECT id FROM patient_attendants WHERE patient_id=$1 ORDER BY id', ['p1']);
      expect(roster.rows.map(row => row.id)).toEqual(attendants.map(person => person.id).sort());
      const savedStay = await send('GET', '/stays/s1');
      expect(savedStay.statusCode, savedStay.body).toBe(200);
      expect(savedStay.json()).toMatchObject({ status: 'active', patientSnapshot: { attendants } });
    });

    it('saves four attendants when two are added together', async () => {
      const attendants = [...existingAttendants, ...newAttendants];
      const response = await send('PUT', '/patients/p1', { attendants });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().attendants).toMatchObject(attendants);
      const savedRoom = await send('GET', '/rooms/r1');
      expect(savedRoom.json()).toMatchObject({ maxAttendants: 2, currentAttendants: 4 });
    });

    it('rejects duplicate attendant identities with 400', async () => {
      const attendants = [...existingAttendants, { ...existingAttendants[0], name: 'Duplicate helper' }];
      const response = await send('PUT', '/patients/p1', { attendants });
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().message).toBe('Duplicate attendant identity');
    });

    it('rejects an attendant owned by another patient with 409', async () => {
      const foreign = { id: 'foreign-helper', name: 'Foreign helper' };
      const other = await send('POST', '/patients', { ...patient('other-patient'), attendants: [foreign] });
      expect(other.statusCode, other.body).toBe(201);
      const response = await send('PUT', '/patients/p1', { attendants: [...existingAttendants, foreign] });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().message).toBe('Attendant belongs to another patient');
    });
  });

  it('attendant edits retain creation/arrival history, refresh occupancy and stop eligibility after removal', async () => {
    const id = randomUUID(), rid = randomUUID().slice(0,16), sid = randomUUID(), aid = randomUUID();
    const today = dayKey(Date.now());
    await send('POST', '/rooms', room(rid));
    expect((await send('POST', '/patients/register', { ...patient(id), attendants: [], admissionDate: today, registrationDate: today,
      exitDate: nextDay(today,9), stays: [{ ...stay(sid,id,rid), admissionDate: today, durationDays: 10 }] })).statusCode).toBe(201);
    const person = { id: aid, name: 'Synthetic helper', startDate: today };
    expect((await send('PUT', `/patients/${id}`, { attendants: [person] })).statusCode).toBe(200);
    const created = (await query('SELECT created_at FROM patient_attendants WHERE id=$1',[aid])).rows[0].created_at;
    expect((await send('GET', `/rooms/${rid}`)).json().currentAttendants).toBe(1);
    expect((await send('PUT', `/patients/${id}`, { attendants: [{...person, name:'Renamed helper',startDate:nextDay(today)}] })).statusCode).toBe(200);
    expect((await query('SELECT created_at FROM patient_attendants WHERE id=$1',[aid])).rows[0].created_at).toEqual(created);
    expect((await send('GET', `/stays/${sid}`)).json().patientSnapshot.attendants[0]).toMatchObject({id:aid,startDate:today});
    const record = { patientId:id,date:today,kind:'attendant_attendance',payload:{[aid]:{attendantId:aid,attendantName:'Renamed helper',status:'Present'}} };
    expect((await send('POST','/attendance',record)).statusCode).toBe(200);
    expect((await send('PUT', `/patients/${id}`, { attendants: [] })).statusCode).toBe(200);
    expect((await send('GET', `/rooms/${rid}`)).json().currentAttendants).toBe(0);
    expect((await send('GET', `/stays/${sid}`)).json().patientSnapshot.attendants[0]).toMatchObject({id:aid,startDate:today,endDate:today});
    expect((await send('POST','/attendance',{...record,date:nextDay(today)})).statusCode).toBe(400);
    expect((await send('GET',`/attendance?patientId=${id}&kind=attendant_attendance`)).json()).toHaveLength(1);
    expect((await send('GET',`/payments?patientId=${id}`)).json()).toEqual([]);
  });
  async function settleThrough(checkoutAt: string) {
    const attendants = (await send('GET', '/patients/p1')).json().attendants;
    for (let date = '2026-01-01'; date <= checkoutAt.slice(0, 10); date = new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10)) {
      await send('POST', '/attendance', {patientId:'p1', date, payload:{status:'Present'}});
      await send('POST', '/attendance', {patientId:'p1', date,kind:'attendant_attendance',payload:Object.fromEntries(attendants.map((a:any)=>[a.id,{attendantId:a.id,attendantName:a.name,status:'Present'}]))});
    }
    const preview = await send('POST', '/patients/p1/recalculate-billing', { checkoutAt: Date.parse(checkoutAt) });
    expect(preview.statusCode).toBe(200);
    const due = preview.json().patient.currentDueAmount;
    if (due) expect((await send('POST','/payments',{id:'settle-test',patientId:'p1',amount:due,method:'cash'})).statusCode).toBe(201);
  }

  it('planned October admission and extension never initialize attendance, including legacy registration payloads', async () => {
    await send('POST', '/rooms', room());
    const registration = { ...patient('oct19'), fullName: 'Same synthetic name',
      admissionDate: '2026-10-19', registrationDate: '2026-10-19', exitDate: '2026-10-31',
      stays: [{ ...stay('octstay', 'oct19'), admissionDate: '2026-10-19', durationDays: 13 }],
      initialAttendance: Array.from({ length: 13 }, (_, i) => ({ date: `2026-10-${19 + i}`,
        payload: { status: 'Present', source: 'automatic_registration_period' } })),
    };
    expect((await send('POST', '/patients/register', registration)).statusCode).toBe(201);
    expect((await query('SELECT * FROM attendance_records')).rows).toEqual([]);
    for (const [date, status] of [['2026-10-19', 'Present'], ['2026-10-20', 'Absent']]) {
      expect((await send('POST', '/attendance', { patientId: 'oct19', date, payload: { date, status, source: 'manual' } })).statusCode).toBe(200);
    }
    expect((await send('POST', '/patients/register', registration)).statusCode).toBe(200);
    expect((await send('POST', '/patients/register', { ...patient('octother'), fullName: registration.fullName,
      admissionDate: registration.admissionDate, exitDate: registration.exitDate })).statusCode).toBe(201);
    expect((await send('PUT', '/stays/octstay', { durationDays: 20, expectedDischargeDate: '2026-11-07', expiryDate: '2026-11-07' })).statusCode).toBe(200);
    expect((await send('PUT', '/patients/oct19', { exitDate: '2026-11-07' })).statusCode).toBe(200);
    const records = (await query('SELECT patient_id,attendance_date::text AS day,payload FROM attendance_records ORDER BY attendance_date')).rows;
    expect(records).toHaveLength(2);
    expect(records.map(r => [r.patient_id, r.day, r.payload.status])).toEqual([
      ['oct19', '2026-10-19', 'Present'], ['oct19', '2026-10-20', 'Absent'],
    ]);
    expect((await send('GET', '/attendance?kind=attendance&patientId=octother&format=map')).json()).toEqual({});
  });

  it('attendance invalidates a billing snapshot so old totals cannot overwrite a newer mark', async () => {
    await send('POST', '/patients', patient());
    const snapshot = (await send('GET', '/patients/p1')).json();
    await send('POST', '/attendance', { patientId: 'p1', date: '2026-01-01', payload: { status: 'Absent' } });
    expect((await send('PUT', '/patients/p1', { expectedVersion: snapshot.version,
      totalPaidAmount: 0, currentDueAmount: 10, totalPresentDays: 1 })).statusCode).toBe(409);
    const latest = (await send('GET', '/patients/p1')).json();
    const failed = await send('POST', '/attendance/bulk', { date: '2026-01-02', records: {
      p1: { status: 'Present' }, missing: { status: 'Present' },
    }});
    expect(failed.statusCode).toBe(409);
    expect((await send('GET', '/patients/p1')).json().version).toBe(latest.version);
    expect((await query("SELECT * FROM attendance_records WHERE attendance_date='2026-01-02'")).rows).toEqual([]);
  });

  it('stay changes invalidate financial snapshots and failed updates roll back the version', async () => {
    await send('POST', '/rooms', room()); await send('POST', '/patients', patient());
    await send('POST', '/stays', stay());
    const snapshot = (await send('GET', '/patients/p1')).json();
    expect((await send('PUT', '/stays/s1', { durationDays: 5 })).statusCode).toBe(200);
    expect((await send('PUT', '/patients/p1', { expectedVersion: snapshot.version, currentDueAmount: 1 })).statusCode).toBe(409);
  });

  it('registration retry cannot associate a different patient identity with an existing ID', async () => {
    const registration = { ...patient(), stays: [] };
    expect((await send('POST', '/patients/register', registration)).statusCode).toBe(201);
    expect((await send('POST', '/patients/register', { ...registration, fullName: 'Different synthetic person', dateOfBirth: '1980-01-01' })).statusCode).toBe(409);
  });

  it('patient deletion and concurrent admission use a consistent lock order without deadlock', async () => {
    await send('POST', '/rooms', room()); await send('POST', '/patients', patient());
    await send('POST', '/stays', stay());
    let unlock!: () => void;
    let locked!: () => void;
    const paused = new Promise<void>(resolve => { unlock = resolve; });
    const patientLocked = new Promise<void>(resolve => { locked = resolve; });
    const originalGetClient = dbModule.getClient;
    let requests = 0;
    let admissionPid = 0;
    const spy = vi.spyOn(dbModule, 'getClient').mockImplementation(async () => {
      const client = await originalGetClient();
      const request = ++requests;
      if (request === 2) admissionPid = (client as any).processID;
      return new Proxy(client, { get(target, prop) {
        if (prop === 'query') return async (...args: any[]) => {
          const result = await (target.query as any)(...args);
          if (request === 1 && String(args[0]).includes('SELECT id FROM patients WHERE id = $1 FOR UPDATE')) {
            locked(); await paused;
          }
          return result;
        };
        const value = (target as any)[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }});
    });
    try {
      const deletion = send('DELETE', '/patients/p1');
      await patientLocked;
      const admission = send('POST', '/stays', { ...stay('new-admission'), bedId: 'r1b2' });
      await vi.waitFor(async () => {
        expect(admissionPid).not.toBe(0);
        const row = (await query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [admissionPid])).rows[0];
        expect(row.wait_event_type).toBe('Lock');
      }, { timeout: 3000, interval: 10 });
      unlock();
      const results = await Promise.all([deletion, admission]);
      expect(results.map(r => r.statusCode)).toEqual([200, 409]);
      expect((await query('SELECT * FROM stays')).rows).toEqual([]);
      expect((await query("SELECT * FROM room_beds WHERE status='occupied'")).rows).toEqual([]);
    } finally { unlock(); spy.mockRestore(); }
  });

  it('atomic billing rejects another patient stay and rolls back the entire calculation', async () => {
    await send('POST', '/rooms', room());
    await send('POST', '/patients', patient()); await send('POST', '/patients', patient('p2'));
    await send('POST', '/stays', stay('s2', 'p2'));
    const before = (await send('GET', '/patients/p1')).json();
    const stayBefore = (await send('GET', '/stays/s2')).json();
    const result = await send('PUT', '/patients/p1', { expectedVersion: before.version,
      currentDueAmount: 0, stayBillingUpdates: { s2: { totalCost: 999 } } });
    expect(result.statusCode).toBe(409);
    expect((await send('GET', '/patients/p1')).json()).toEqual(before);
    expect((await send('GET', '/stays/s2')).json()).toEqual(stayBefore);
  });

  it('stay extension increments and patient metadata commit together with retry and rollback safety', async () => {
    await send('POST', '/rooms', room()); await send('POST', '/patients', patient());
    await send('POST', '/stays', stay());
    const extension = { additionalDays: 3, extensionRequestId: 'synthetic-extension', reason: 'Synthetic' };
    expect((await send('PUT', '/stays/s1', extension)).statusCode).toBe(200);
    const before = (await send('GET', '/stays/s1')).json();
    const patientBefore = (await send('GET', '/patients/p1')).json();
    expect(before).toMatchObject({ durationDays: 2, totalExtendedDays: 3 });
    expect(patientBefore.extensionDays).toBe(3);
    expect((await send('PUT', '/stays/s1', extension)).json()).toEqual(before);
    expect((await send('PUT', '/stays/s1', { ...extension, additionalDays: 4 })).statusCode).toBe(409);
    await query("CREATE FUNCTION race_fail_extension() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $$; CREATE TRIGGER race_fail_extension BEFORE UPDATE ON stays FOR EACH ROW EXECUTE FUNCTION race_fail_extension()");
    try {
      expect((await send('PUT', '/stays/s1', { ...extension, extensionRequestId: 'failed-extension' })).statusCode).toBe(500);
      expect((await send('GET', '/stays/s1')).json()).toEqual(before);
      expect((await send('GET', '/patients/p1')).json()).toEqual(patientBefore);
    } finally { await query('DROP TRIGGER race_fail_extension ON stays; DROP FUNCTION race_fail_extension()'); }
    expect((await query('SELECT * FROM attendance_records')).rows).toEqual([]);
  });

  it('quotes and stores only the projected attendance-based extension charge, with protected reads', async () => {
    // Include the planned final date under the established 09:00 IST rule.
    const at = (day: number) => new Date(Date.UTC(2026, 0, day, 4)).toISOString();
    await send('POST', '/rooms', room());
    await send('POST', '/patients', { ...patient(), exitDate: at(60) });
    await send('POST', '/stays', { ...stay(), durationDays: 60, expectedDischargeDate: at(61) });
    for (let day = 1; day <= 10; day++) {
      expect((await send('POST', '/attendance', { patientId: 'p1', date: at(day).slice(0, 10), payload: { status: 'Absent' } })).statusCode).toBe(200);
    }
    const url = '/stays/extension-quote?stayId=s1&additionalDays=10';
    expect((await app.inject({ method: 'GET', url: `/api${url}` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api${url}`, headers: { authorization: `Bearer ${signedTestToken('test-uid-volunteer')}` } })).statusCode).toBe(403);
    const before = (await query("SELECT * FROM stays WHERE id='s1'")).rows[0];
    expect((await send('GET', url)).json()).toMatchObject({ additionalCost: 2000, priorBillableDays: 50, pricingBasis: 'projected_billable_attendance' });
    expect((await query("SELECT * FROM stays WHERE id='s1'")).rows[0]).toEqual(before);
    const request = { additionalDays: 10, extensionRequestId: 'attendance-quote', reason: 'Approved' };
    const response = await send('PUT', '/stays/s1', request);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ durationDays: 60, totalExtendedDays: 10, totalCost: 12000,
      extensions: [expect.objectContaining({ additionalCost: 2000, priorBillableDays: 50 })] });
    expect((await send('GET', '/patients/p1')).json()).toMatchObject({ advanceBilledAmount: 12000, currentDueAmount: 12000, exitDate: Date.parse(at(70)) });
    expect((await send('PUT', '/stays/s1', request)).json()).toEqual(response.json());
  });

  it('concurrent bulk attendant edits preserve independent people and reject no manual marks', async () => {
    await send('POST', '/patients', patient()); await send('POST', '/patients', patient('p2'));
    const responses = await Promise.all([
      send('POST', '/attendance/bulk', { date: '2026-01-01', kind: 'attendant_attendance', records: { p1: { A: { status: 'Present' } }, p2: { A: { status: 'Absent' } } } }),
      send('POST', '/attendance/bulk', { date: '2026-01-01', kind: 'attendant_attendance', records: { p2: { B: { status: 'Present' } }, p1: { B: { status: 'Absent' } } } }),
    ]);
    expect(responses.map(r => r.statusCode)).toEqual([200, 200]);
    expect((await send('GET', '/attendance?kind=attendant_attendance&date=2026-01-01&format=map')).json()).toEqual({
      p1: { A: { status: 'Present' }, B: { status: 'Absent' } },
      p2: { A: { status: 'Absent' }, B: { status: 'Present' } },
    });
  });

  it('concurrent transfer and discharge cannot leave a discharged patient with an active stay', async () => {
    await send('POST', '/rooms', room()); await send('POST', '/rooms', room('r2'));
    await send('POST', '/patients', patient()); await send('POST', '/stays', stay());
    await settleThrough('2026-01-02');
    const priorAttendance = (await query('SELECT * FROM attendance_records ORDER BY id')).rows;
    const transfer = { requestId: 'race-transfer', expectedStayIds: ['s1'], roomId: 'r2',
      roomNumber: 'r2', roomType: 'general', bedId: 'r2b1', shiftedAt: '2026-01-02' };
    const results = await Promise.all([
      send('POST', '/patients/p1/transfer', transfer),
      send('PUT', '/stays/s1', { status: 'completed', completedAt: '2026-01-02' }),
    ]);
    expect([200, 409]).toContain(results[0].statusCode);
    expect(results[1].statusCode).toBe(200);
    const active = (await query("SELECT * FROM stays WHERE patient_id='p1' AND status='active'")).rows;
    const savedPatient = (await send('GET', '/patients/p1')).json();
    expect(savedPatient.status).toBe(active.length ? 'active' : 'discharged');
    expect((await query("SELECT * FROM room_beds WHERE current_patient_id='p1'")).rows).toHaveLength(active.length);
    if (results[0].statusCode === 200) {
      const before = (await send('GET', '/patients/p1')).json();
      expect((await send('POST', '/patients/p1/transfer', transfer)).statusCode).toBe(200);
      expect((await send('GET', '/patients/p1')).json()).toEqual(before);
    }
    expect((await query('SELECT * FROM attendance_records ORDER BY id')).rows).toEqual(priorAttendance);
  });

  it('fresh migration creates all 17 domain tables, is rerunnable and records status', async () => {
    await runMigrations();
    expect((await query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows).toHaveLength(21);
    expect((await query('SELECT name FROM pgmigrations ORDER BY id')).rows.map(x => x.name)).toContain('001_initial_schema');
    // Compare the expected initial catalog with the executed database, including
    // every original column/index/FK, rather than accepting table counts alone.
    const ddl = await readFile(new URL('../migrations/001_initial_schema.sql', import.meta.url), 'utf8');
    const columns = (await query("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public'")).rows;
    const expectedTables = [...ddl.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g)];
    expect(expectedTables).toHaveLength(17);
    for (const [, table, definition] of expectedTables) {
      const expected = [...definition.matchAll(/^\s+([a-z_]\w*)\s+(?:VARCHAR|INTEGER|TEXT|TIMESTAMPTZ|DATE|BOOLEAN|JSONB|NUMERIC|DOUBLE|BIGINT)/gm)].map(match => match[1]);
      const actual = columns.filter(column => column.table_name === table).map(column => column.column_name);
      expect(actual).toEqual(expect.arrayContaining(expected));
    }
    const indexes = (await query("SELECT indexname FROM pg_indexes WHERE schemaname='public'")).rows.map(row => row.indexname);
    expect(indexes).toEqual(expect.arrayContaining([...ddl.matchAll(/CREATE INDEX IF NOT EXISTS (\w+)/g)].map(match => match[1])));
    const constraints = (await query("SELECT conname FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'")).rows.map(row => row.conname);
    for (const [, table, definition] of expectedTables) {
      for (const match of definition.matchAll(/^\s+(\w+).*?REFERENCES\s+(\w+)\(/gm)) expect(constraints).toContain(`${table}_${match[1]}_fkey`);
    }
  });
  it('creates and updates rooms, adds beds, rejects duplicate labels and cross-room bed mutation', async () => {
    expect((await send('POST', '/rooms', room())).statusCode).toBe(201);
    expect((await send('POST', '/rooms/r1/beds', { id: 'extra', bedLabel: '3' })).statusCode).toBe(201);
    expect((await send('POST', '/rooms/r1/beds', { id: 'duplicate', bedLabel: '3' })).statusCode).toBe(409);
    expect((await send('PUT', '/rooms/r1/beds/extra', { bedLabel: 'four', status: 'maintenance' })).statusCode).toBe(200);
    expect((await send('PUT', '/rooms/missing/beds/extra', { status: 'available' })).statusCode).toBe(404);
    const current = (await send('GET', '/rooms/r1')).json();
    expect(current.totalBeds).toBe(3); expect(current.beds.find((b: any) => b.id === 'extra').bedLabel).toBe('four');
  });
  it('only one concurrent update with the same room version succeeds', async () => {
    const created = (await send('POST', '/rooms', room())).json();
    const results = await Promise.all([send('PUT', '/rooms/r1', { expectedVersion: created.version, notes: 'a' }), send('PUT', '/rooms/r1', { expectedVersion: created.version, notes: 'b' })]);
    expect(results.map(x => x.statusCode).sort()).toEqual([200, 409]);
  });
  it('patient partial updates preserve fields and attendants; searches, pagination and duplicate registration work', async () => {
    expect((await send('POST', '/patients', patient())).statusCode).toBe(201);
    const updated = await send('PUT', '/patients/p1', { fullName: 'Updated Synthetic' });
    expect(updated.json()).toMatchObject({ fullName: 'Updated Synthetic', allergies: 'retain', address: 'synthetic address', attendants: [{ name: 'Synthetic helper' }] });
    expect((await send('GET', '/patients?search=Updated&limit=1&offset=0')).json()).toHaveLength(1);
    expect((await send('GET', '/patients?limit=-1')).statusCode).toBe(400);
    expect((await send('POST', '/patients', { ...patient('p2'), registrationNumber: 'p1' })).statusCode).toBe(409);
    expect((await query('SELECT count(*)::int AS count FROM patient_attendants')).rows[0].count).toBe(1);
  });
  it('rejects missing patient fields and invalid dates without inserting anything', async () => {
    expect((await send('POST', '/patients', {})).statusCode).toBe(400);
    expect((await send('POST', '/patients', { ...patient(), dateOfBirth: 'bad' })).statusCode).toBe(400);
    expect((await query('SELECT count(*)::int AS count FROM patients')).rows[0].count).toBe(0);
  });
  it('supports maximum-length patient identifiers and safe repeated registration requests', async () => {
    const id = 'p'.repeat(64);
    expect((await send('POST', '/patients', patient(id))).statusCode).toBe(201);
    expect((await send('POST', '/patients', patient(id))).statusCode).toBe(409);
    const profile = (await send('GET', `/patients/${id}`)).json();
    expect(profile.attendants).toHaveLength(1); expect(profile.attendants[0].id.length).toBeLessThanOrEqual(64);
    expect((await query('SELECT count(*)::int AS count FROM patients')).rows[0].count).toBe(1);
  });
  it('preserves epoch-zero birth and admission dates without substituting defaults', async () => {
    const response = await send('POST', '/patients', { ...patient(), dateOfBirth: 0, admissionDate: 0, registrationDate: 0 });
    expect(response.statusCode).toBe(201); expect(response.json()).toMatchObject({ dateOfBirth: 0, admissionDate: 0 });
  });
  it('admission and discharge synchronize patient, stay, bed and room; repeat discharge is safe', async () => {
    await send('POST', '/rooms', room()); await send('POST', '/patients', patient());
    expect((await send('POST', '/stays', stay())).statusCode).toBe(201);
    expect((await send('GET', '/rooms/r1')).json()).toMatchObject({ occupiedBeds: 1, status: 'partially_occupied', beds: [{ currentPatientId: 'p1', currentStayId: 's1', status: 'occupied' }, {}] });
    expect((await send('GET', '/patients/p1')).json()).toMatchObject({ roomId: 'r1', bedIds: ['r1b1'] });
    expect((await send('PUT', '/stays/s1', { durationDays: 3, notes: 'extension' })).json()).toMatchObject({ bedId: 'r1b1', durationDays: 3 });
    await settleThrough('2026-01-04');
    expect((await send('PUT', '/stays/s1', { status: 'completed', completedAt: '2026-01-04' })).statusCode).toBe(200);
    const bed = (await query("SELECT * FROM room_beds WHERE id='r1b1'")).rows[0];
    expect(bed).toMatchObject({ status: 'available', current_patient_id: null, current_stay_id: null });
    expect((await send('GET', '/rooms/r1')).json()).toMatchObject({ occupiedBeds: 0, status: 'available' });
    expect((await send('GET', '/patients/p1')).json()).toMatchObject({ status: 'discharged', roomId: null, bedIds: [] });
    expect((await send('GET', '/stays/s1')).json()).toMatchObject({ status: 'completed', bedId: 'r1b1' });
    expect((await send('PUT', '/stays/s1', { status: 'completed' })).statusCode).toBe(200);
  });
  it('concurrent admissions cannot claim the same bed', async () => {
    await send('POST', '/rooms', room()); await send('POST', '/patients', patient()); await send('POST', '/patients', patient('p2'));
    const results = await Promise.all([send('POST', '/stays', stay()), send('POST', '/stays', stay('s2', 'p2'))]);
    expect(results.map(x => x.statusCode).sort()).toEqual([201, 409]);
    expect((await query('SELECT count(*)::int AS count FROM stays')).rows[0].count).toBe(1);
  });
  it('supports existing multi-bed admissions and discharges the patient only after the final placement ends', async () => {
    await send('POST', '/rooms', room()); await send('POST', '/patients', patient());
    expect((await send('POST', '/stays', stay())).statusCode).toBe(201);
    expect((await send('POST', '/stays', { ...stay('s2'), bedId: 'r1b2' })).statusCode).toBe(201);
    expect((await send('GET', '/patients/p1')).json()).toMatchObject({ bedIds: ['r1b1', 'r1b2'], status: 'active' });
    expect((await send('GET', '/rooms/r1')).json()).toMatchObject({ occupiedBeds: 2, status: 'occupied' });
    await send('PUT', '/stays/s1', { status: 'completed', completedAt: '2026-01-02' });
    expect((await send('GET', '/patients/p1')).json()).toMatchObject({ bedIds: ['r1b2'], status: 'active', roomId: 'r1' });
    expect((await send('GET', '/rooms/r1')).json()).toMatchObject({ occupiedBeds: 1, status: 'partially_occupied' });
    await settleThrough('2026-01-02');
    expect((await send('PUT', '/stays/s2', { status: 'completed', completedAt: '2026-01-02' })).statusCode).toBe(200);
    expect((await send('GET', '/patients/p1')).json()).toMatchObject({ bedIds: [], status: 'discharged', roomId: null });
    expect((await send('GET', '/rooms/r1')).json()).toMatchObject({ occupiedBeds: 0, status: 'available' });
  });
  it('active assignments cannot be detached through patient or room updates; stay rate updates persist', async () => {
    await send('POST', '/rooms', room()); await send('POST', '/patients', patient()); await send('POST', '/stays', stay());
    expect((await send('PUT', '/patients/p1', { roomId: null, bedIds: [] })).statusCode).toBe(409);
    expect((await send('PUT', '/patients/p1', { status: 'discharged' })).statusCode).toBe(409);
    expect((await send('PUT', '/rooms/r1', { beds: [{ id: 'rogue', bedLabel: 'bad', status: 'occupied', currentPatientId: 'p1' }] })).statusCode).toBe(409);
    expect((await send('PUT', '/rooms/r1/beds/r1b1', { status: 'available' })).statusCode).toBe(409);
    const response = await send('PUT', '/stays/s1', { longStayDailyRate: '12.34' });
    expect(response.json().longStayDailyRate).toBe(12.34);
    expect((await query("SELECT long_stay_daily_rate FROM stays WHERE id='s1'")).rows[0].long_stay_daily_rate).toBe('12.34');
  });
  it('stale full patient snapshots cannot overwrite a newer payment balance', async () => {
    await send('POST', '/patients', patient());
    const old = (await send('GET', '/patients/p1')).json();
    await send('POST', '/payments', { id: 'version-payment', patientId: 'p1', amount: '1.00' });
    expect((await send('PUT', '/patients/p1', old)).statusCode).toBe(409);
    expect((await send('PUT', '/patients/p1', { totalPaidAmount: '0.00' })).statusCode).toBe(409);
    const current = (await send('GET', '/patients/p1')).json();
    expect(current).toMatchObject({ totalPaidAmount: 1, currentDueAmount: 9, payments: [{ id: 'version-payment' }] });
  });
  it('invalid admission rolls back stay and assignment; discharge failure rolls back all related writes', async () => {
    await send('POST', '/rooms', room()); await send('POST', '/patients', patient());
    expect((await send('POST', '/stays', { ...stay(), bedId: 'missing' })).statusCode).toBe(409);
    expect((await query('SELECT count(*)::int AS count FROM stays')).rows[0].count).toBe(0);
    await send('POST', '/stays', stay());
    await settleThrough('2026-01-02');
    await query("CREATE FUNCTION audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $$; CREATE TRIGGER audit_fail BEFORE UPDATE ON patients FOR EACH ROW EXECUTE FUNCTION audit_fail()");
    try {
      expect((await send('PUT', '/stays/s1', { status: 'completed', completedAt: '2026-01-02' })).statusCode).toBe(500);
      expect((await query("SELECT status FROM stays WHERE id='s1'")).rows[0].status).toBe('active');
      expect((await query("SELECT current_stay_id FROM room_beds WHERE id='r1b1'")).rows[0].current_stay_id).toBe('s1');
    } finally { await query('DROP TRIGGER audit_fail ON patients; DROP FUNCTION audit_fail()'); }
  });
  it('authorized admin deletion removes the patient and dependent financial records atomically', async () => {
    await send('POST', '/patients', patient()); await send('POST', '/payments', { id: 'pay1', patientId: 'p1', amount: '1.00' });
    expect((await send('DELETE', '/patients/p1')).statusCode).toBe(200);
    expect((await query('SELECT count(*)::int AS count FROM payments')).rows[0].count).toBe(0);
  });
  it('concurrent duplicate payments and retry apply balances exactly once, conflicting reuse is rejected', async () => {
    await send('POST', '/patients', patient());
    const payload = { patientId: 'p1', amount: '0.10', transactionId: 'synthetic-tx', method: 'cash' };
    const results = await Promise.all([send('POST', '/payments', payload), send('POST', '/payments', payload)]);
    expect(results.map(x => x.statusCode).sort()).toEqual([200, 201]);
    expect((await send('POST', '/payments', payload)).statusCode).toBe(200);
    expect((await send('POST', '/payments', { ...payload, amount: '0.20' })).statusCode).toBe(409);
    expect((await query('SELECT count(*)::int AS count FROM payments')).rows[0].count).toBe(1);
    expect((await query("SELECT total_paid_amount,current_due_amount FROM patients WHERE id='p1'")).rows[0]).toEqual({ total_paid_amount: '0.10', current_due_amount: '9.90' });
  });
  it('payment requires a stable retry key, rejects invalid amounts and over-refunds, rolls back balances on failure', async () => {
    await send('POST', '/patients', patient());
    for (const payload of [{ amount: '1' }, { id: 'bad', amount: '1.001' }, { id: 'negative-payment', amount: '-1', type: 'payment' }]) expect((await send('POST', '/payments', { patientId: 'p1', ...payload })).statusCode).toBe(400);
    expect((await send('POST', '/payments', { patientId: 'p1', id: 'refund', amount: '-1', type: 'refund' })).statusCode).toBe(409);
    await query("CREATE FUNCTION audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $$; CREATE TRIGGER audit_fail BEFORE UPDATE ON patients FOR EACH ROW EXECUTE FUNCTION audit_fail()");
    try { expect((await send('POST', '/payments', { id: 'pay1', patientId: 'p1', amount: '1.00' })).statusCode).toBe(500); expect((await query('SELECT count(*)::int AS count FROM payments')).rows[0].count).toBe(0); }
    finally { await query('DROP TRIGGER audit_fail ON patients; DROP FUNCTION audit_fail()'); }
  });
  it('concurrent distinct decimal payments add exactly in PostgreSQL', async () => {
    await send('POST', '/patients', patient());
    const results = await Promise.all([send('POST', '/payments', { id: 'cents1', patientId: 'p1', amount: '0.10' }), send('POST', '/payments', { id: 'cents2', patientId: 'p1', amount: '0.20' })]);
    expect(results.map(r => r.statusCode)).toEqual([201, 201]);
    expect((await query("SELECT total_paid_amount,current_due_amount FROM patients WHERE id='p1'")).rows[0]).toEqual({ total_paid_amount: '0.30', current_due_amount: '9.70' });
    expect((await query("SELECT sum(amount)::text AS total FROM payments WHERE patient_id='p1'")).rows[0].total).toBe('0.30');
  });
  it('lost database connection is replaced and a saturated pool times out without leaks', async () => {
    const victim = await pool.connect(); victim.on('error', () => {}); const pid = (await victim.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await query('SELECT pg_terminate_backend($1)', [pid]); victim.release(true);
    expect((await query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
    const pg = await import('pg'); const small = new pg.default.Pool({ connectionString: undefined, host: '127.0.0.1', port: 55439, database: 'ngo_audit_workflows', user: 'ngo_audit', password: process.env.POSTGRES_PASSWORD, max: 1, connectionTimeoutMillis: 5000 });
    // The 100ms assertion tests pool saturation, not Windows startup/SCRAM
    // handshake latency. Establish the held connection before that short limit.
    const held = await small.connect();
    try {
      small.options.connectionTimeoutMillis = 100;
      await expect(small.connect()).rejects.toThrow(/timeout/);
    } finally { held.release(); }
    try { expect((await small.query('SELECT 1 AS ok')).rows[0].ok).toBe(1); }
    finally { await small.end(); }
  });
  it('supports atomic multi-bed batch admission with rollback on conflict, room deletion guards, and attendant attendance JSONB merge', async () => {
    await send('POST', '/rooms', room('r_batch'));
    await send('POST', '/patients', patient('p_batch'));
    const conflictBatch = await send('POST', '/stays/batch', {
      stays: [
        { id: 'sb1', patientId: 'p_batch', roomId: 'r_batch', bedId: 'r_batchb1', durationDays: 3, admissionDate: '2026-01-01' },
        { id: 'sb2', patientId: 'p_batch', roomId: 'r_batch', bedId: 'r_batchb1', durationDays: 3, admissionDate: '2026-01-01' },
      ],
    });
    expect(conflictBatch.statusCode).toBe(409);
    expect((await query('SELECT count(*)::int AS count FROM stays')).rows[0].count).toBe(0);
    expect((await query("SELECT status FROM room_beds WHERE id='r_batchb1'")).rows[0].status).toBe('available');

    const okBatch = await send('POST', '/stays/batch', {
      stays: [
        { id: 'sb1', patientId: 'p_batch', roomId: 'r_batch', bedId: 'r_batchb1', durationDays: 3, admissionDate: '2026-01-01', attendantCount: 1 },
        { id: 'sb2', patientId: 'p_batch', roomId: 'r_batch', bedId: 'r_batchb2', durationDays: 3, admissionDate: '2026-01-01', attendantCount: 0 },
      ],
    });
    expect(okBatch.statusCode).toBe(201);
    expect(okBatch.json().stays).toHaveLength(2);
    expect((await send('GET', '/patients/p_batch')).json().bedIds.sort()).toEqual(['r_batchb1', 'r_batchb2']);
    expect((await send('DELETE', '/rooms/r_batch')).statusCode).toBe(409);

    await send('POST', '/rooms', room('r_empty'));
    expect((await send('DELETE', '/rooms/r_empty')).statusCode).toBe(200);

    await send('POST', '/attendance/bulk', {
      kind: 'attendant_attendance',
      date: '2026-01-01',
      records: { p_batch: { att_1: { status: 'Present', name: 'Helper 1' } } },
    });
    await send('POST', '/attendance/bulk', {
      kind: 'attendant_attendance',
      date: '2026-01-01',
      records: { p_batch: { att_2: { status: 'Absent', name: 'Helper 2' } } },
    });
    const attRow = (await query("SELECT payload FROM attendance_records WHERE kind='attendant_attendance' AND attendance_date='2026-01-01' AND patient_id='p_batch'")).rows[0];
    expect(attRow.payload).toMatchObject({
      att_1: { status: 'Present', name: 'Helper 1' },
      att_2: { status: 'Absent', name: 'Helper 2' },
    });
  });

  it('returns authoritative registration state on an identical retry without duplicating or resetting financial records', async () => {
    await send('POST', '/rooms', room());
    const registration = {
      ...patient(),
      stays: [stay()],
      initialAttendance: [{ date: '2026-01-01', kind: 'attendance', payload: { status: 'Present' } }],
    };
    expect((await send('POST', '/patients/register', registration)).statusCode).toBe(201);
    expect((await send('POST', '/payments', { id: 'registration-payment', patientId: 'p1', amount: '1.00' })).statusCode).toBe(201);
    const before = (await send('GET', '/patients/p1')).json();

    const retry = await send('POST', '/patients/register', registration);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ ...before, idempotentRetry: true, stayIds: ['s1'] });
    expect((await send('GET', '/patients/p1')).json()).toEqual(before);
    for (const table of ['patients', 'patient_attendants', 'stays', 'attendance_records', 'payments']) {
      expect((await query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count).toBe(table === 'attendance_records' ? 0 : 1);
    }
  });

  it.each([
    ['bed', { bedId: 'r1b2' }],
    ['stay ID', { id: 'different-stay' }],
    ['room', { roomId: 'r_other', bedId: 'r_otherb1' }],
    ['admission date', { admissionDate: '2026-01-02' }],
    ['duration', { durationDays: 3 }],
  ])('rejects a same-count registration retry with a different %s before changing patient or financial history', async (_field, changedStay) => {
    await send('POST', '/rooms', room());
    await send('POST', '/rooms', room('r_other'));
    const registration = {
      ...patient(),
      stays: [stay()],
      initialAttendance: [{ date: '2026-01-01', kind: 'attendance', payload: { status: 'Present' } }],
    };
    expect((await send('POST', '/patients/register', registration)).statusCode).toBe(201);
    await send('POST', '/payments', { id: 'preserved-payment', patientId: 'p1', amount: '1.00' });
    const before = (await send('GET', '/patients/p1')).json();
    const staysBefore = (await query('SELECT * FROM stays ORDER BY id')).rows;
    const bedsBefore = (await query('SELECT * FROM room_beds ORDER BY id')).rows;
    const attendanceBefore = (await query('SELECT * FROM attendance_records ORDER BY id')).rows;

    const retry = await send('POST', '/patients/register', {
      ...registration,
      fullName: 'Must not replace the patient',
      currentDueAmount: '999.00',
      totalPaidAmount: '0.00',
      attendants: [{ name: 'Must not replace the attendant' }],
      stays: [{ ...stay(), ...changedStay }],
    });
    expect(retry.statusCode).toBe(409);
    expect(retry.json().message).toMatch(/different.*registration|registration.*different/i);
    expect((await send('GET', '/patients/p1')).json()).toEqual(before);
    expect((await query('SELECT * FROM stays ORDER BY id')).rows).toEqual(staysBefore);
    expect((await query('SELECT * FROM room_beds ORDER BY id')).rows).toEqual(bedsBefore);
    expect((await query('SELECT * FROM attendance_records ORDER BY id')).rows).toEqual(attendanceBefore);
    expect((await query('SELECT count(*)::int AS count FROM payments')).rows[0].count).toBe(1);
  });

  it('rejects an added-stay retry instead of replacing existing patient fields or attendants', async () => {
    await send('POST', '/rooms', room());
    const registration = { ...patient(), stays: [stay()] };
    expect((await send('POST', '/patients/register', registration)).statusCode).toBe(201);
    await send('POST', '/payments', { id: 'preserved-payment', patientId: 'p1', amount: '1.00' });
    const before = (await send('GET', '/patients/p1')).json();

    const retry = await send('POST', '/patients/register', {
      ...registration,
      fullName: 'Must not replace the patient',
      totalPaidAmount: '0.00',
      currentDueAmount: '999.00',
      attendants: [{ name: 'Must not replace the attendant' }],
      stays: [stay(), { ...stay('s2'), bedId: 'r1b2' }],
    });
    expect(retry.statusCode).toBe(409);
    expect((await send('GET', '/patients/p1')).json()).toEqual(before);
    expect((await query('SELECT count(*)::int AS count FROM stays')).rows[0].count).toBe(1);
    expect((await query("SELECT status,current_stay_id FROM room_beds WHERE id='r1b2'")).rows[0]).toEqual({ status: 'available', current_stay_id: null });
  });

  it('serializes simultaneous identical patient registrations, creating one complete admission', async () => {
    await send('POST', '/rooms', room());
    const registration = {
      ...patient(),
      stays: [stay()],
      initialAttendance: [{ date: '2026-01-01', kind: 'attendance', payload: { status: 'Present' } }],
    };
    const responses = await Promise.all([
      send('POST', '/patients/register', registration),
      send('POST', '/patients/register', registration),
    ]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 201]);
    for (const response of responses) expect(response.json()).toMatchObject({ id: 'p1', bedIds: ['r1b1'], stayIds: ['s1'], attendants: [{ name: 'Synthetic helper' }] });
    for (const table of ['patients', 'patient_attendants', 'stays', 'attendance_records']) {
      expect((await query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count).toBe(table === 'attendance_records' ? 0 : 1);
    }
    expect((await query("SELECT current_patient_id,current_stay_id FROM room_beds WHERE id='r1b1'")).rows[0]).toEqual({ current_patient_id: 'p1', current_stay_id: 's1' });
    expect((await query("SELECT occupied_beds FROM rooms WHERE id='r1'")).rows[0].occupied_beds).toBe(1);
  });

  it('rejects one simultaneous same-patient registration with a different bed without overwriting the winner', async () => {
    await send('POST', '/rooms', room());
    const responses = await Promise.all([
      send('POST', '/patients/register', { ...patient(), fullName: 'First synthetic claimant', currentDueAmount: '11.00', stays: [stay()] }),
      send('POST', '/patients/register', { ...patient(), fullName: 'Second synthetic claimant', currentDueAmount: '22.00', stays: [{ ...stay('s2'), bedId: 'r1b2' }] }),
    ]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([201, 409]);
    const winner = responses.find(response => response.statusCode === 201)!.json();
    const current = (await send('GET', '/patients/p1')).json();
    expect(current).toMatchObject({ fullName: winner.fullName, currentDueAmount: winner.currentDueAmount, bedIds: winner.bedIds, version: winner.version });
    expect((await query('SELECT count(*)::int AS count FROM stays')).rows[0].count).toBe(1);
    expect((await query('SELECT count(*)::int AS count FROM patient_attendants')).rows[0].count).toBe(1);
    expect((await query("SELECT occupied_beds FROM rooms WHERE id='r1'")).rows[0].occupied_beds).toBe(1);
    const available = (await query("SELECT id FROM room_beds WHERE status='available'")).rows;
    expect(available).toHaveLength(1);
    expect(available[0].id).not.toBe(winner.bedIds[0]);
  });

  it('preserves no-stay registration retry behavior without rewriting the patient', async () => {
    const registration = { ...patient(), stays: [] };
    const created = await send('POST', '/patients/register', registration);
    expect(created.statusCode).toBe(201);
    const retry = await send('POST', '/patients/register', registration);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ idempotentRetry: true, stays: [], patient: created.json().patient });
    expect((await query('SELECT count(*)::int AS count FROM patients')).rows[0].count).toBe(1);
    expect((await query('SELECT count(*)::int AS count FROM patient_attendants')).rows[0].count).toBe(1);
  });

  it('rolls back a registration when its second bed is occupied, preserving the other patient and assignment', async () => {
    await send('POST', '/rooms', room());
    await send('POST', '/patients', patient('other-patient'));
    expect((await send('POST', '/stays', { ...stay('other-stay', 'other-patient'), bedId: 'r1b2' })).statusCode).toBe(201);
    const otherPatientBefore = (await send('GET', '/patients/other-patient')).json();
    const otherStayBefore = (await query("SELECT * FROM stays WHERE id='other-stay'")).rows[0];
    const occupiedBedBefore = (await query("SELECT * FROM room_beds WHERE id='r1b2'")).rows[0];

    const rejected = await send('POST', '/patients/register', {
      ...patient(),
      stays: [stay(), { ...stay('s2'), bedId: 'r1b2' }],
      initialAttendance: [{ date: '2026-01-01', kind: 'attendance', payload: { status: 'Present' } }],
    });
    expect(rejected.statusCode).toBe(409);
    for (const [table, key] of [['patients', 'id'], ['patient_attendants', 'patient_id'], ['stays', 'patient_id'], ['attendance_records', 'patient_id']]) {
      expect((await query(`SELECT count(*)::int AS count FROM ${table} WHERE ${key}=$1`, ['p1'])).rows[0].count).toBe(0);
    }
    expect((await query("SELECT status,current_patient_id,current_stay_id FROM room_beds WHERE id='r1b1'")).rows[0]).toEqual({ status: 'available', current_patient_id: null, current_stay_id: null });
    expect((await query("SELECT * FROM room_beds WHERE id='r1b2'")).rows[0]).toEqual(occupiedBedBefore);
    expect((await query("SELECT * FROM stays WHERE id='other-stay'")).rows[0]).toEqual(otherStayBefore);
    expect((await send('GET', '/patients/other-patient')).json()).toEqual(otherPatientBefore);
    expect((await query("SELECT occupied_beds FROM rooms WHERE id='r1'")).rows[0].occupied_beds).toBe(1);
  });

  it('accepts 71-character composite stay IDs in /stays/batch and completes atomic single-bed, multi-bed, and lobby registrations with rollback and retry safety', async () => {
    // 1. Reproduce exact 71-char deterministic stay ID from live desktop failure
    const longRoomId = 'r_1792316250516360';
    const longBed1 = 'r_1792316250516360_1/2';
    const longBed2 = 'r_1792316250516360_2/2';
    await send('POST', '/rooms', {
      id: longRoomId,
      roomNumber: '1A',
      roomType: 'general',
      floor: 1,
      beds: [
        { id: longBed1, bedLabel: '1/2' },
        { id: longBed2, bedLabel: '2/2' },
      ],
    });

    const longPatientId = 'p_1792317035249089_7491219db8037bcf66f1cc8b';
    const longStayId = `stay_${longPatientId}_${longBed1}`;
    expect(longStayId.length).toBe(71);

    // 2. Test atomic rollback: if bed 2 does not exist or is unavailable, patient + stays + attendants must NOT be persisted
    const rollbackRes = await send('POST', '/patients/register', {
      ...patient(longPatientId),
      attendants: [{ name: 'Attendant Rollback' }],
      stays: [
        { id: longStayId, roomId: longRoomId, bedId: longBed1, durationDays: 7, admissionDate: '2026-01-01' },
        { id: `stay_${longPatientId}_missing_bed`, roomId: longRoomId, bedId: 'non_existent_bed', durationDays: 7, admissionDate: '2026-01-01' },
      ],
      initialAttendance: [
        { date: '2026-01-01', kind: 'attendance', payload: { status: 'present' } },
      ],
    });
    expect(rollbackRes.statusCode).toBe(409);
    expect((await query('SELECT count(*)::int AS count FROM patients WHERE id = $1', [longPatientId])).rows[0].count).toBe(0);
    expect((await query('SELECT count(*)::int AS count FROM stays WHERE patient_id = $1', [longPatientId])).rows[0].count).toBe(0);
    expect((await query('SELECT count(*)::int AS count FROM patient_attendants WHERE patient_id = $1', [longPatientId])).rows[0].count).toBe(0);
    expect((await query('SELECT count(*)::int AS count FROM attendance_records WHERE patient_id = $1', [longPatientId])).rows[0].count).toBe(0);
    expect((await query('SELECT occupied_beds FROM rooms WHERE id = $1', [longRoomId])).rows[0].occupied_beds).toBe(0);
    expect((await query('SELECT status, current_stay_id FROM room_beds WHERE id = $1', [longBed1])).rows[0]).toEqual({
      status: 'available',
      current_stay_id: null,
    });

    // 3. Test atomic single-bed registration with 71-character stay ID + initial attendance
    const singleRegRes = await send('POST', '/patients/register', {
      ...patient(longPatientId),
      registrationNumber: null,
      attendants: [{ name: 'Primary Attendant', relation: 'Spouse' }],
      stays: [
        {
          id: longStayId,
          roomId: longRoomId,
          bedId: longBed1,
          durationDays: 7,
          admissionDate: '2026-01-01',
          attendantCount: 1,
          totalCost: 350,
          baseCost: 350,
        },
      ],
      initialAttendance: [
        { date: '2026-01-01', kind: 'attendance', payload: { status: 'present', isAdvance: true } },
        { date: '2026-01-01', kind: 'attendant_attendance', payload: { 'Primary Attendant': { status: 'Present', isAdvance: true } } },
      ],
    });
    expect(singleRegRes.statusCode).toBe(201);
    const singleRegBody = singleRegRes.json();
    expect(singleRegBody.id).toBe(longPatientId);
    expect(singleRegBody.registrationNumber).toBeTruthy();
    expect(singleRegBody.bedIds).toEqual([longBed1]);
    expect(singleRegBody.stays).toHaveLength(1);
    expect(singleRegBody.stays[0].id).toBe(longStayId);

    // 4. Test idempotent retry of the same registration request
    const retryRegRes = await send('POST', '/patients/register', {
      ...patient(longPatientId),
      registrationNumber: null,
      attendants: [{ name: 'Primary Attendant', relation: 'Spouse' }],
      stays: [
        {
          id: longStayId,
          roomId: longRoomId,
          bedId: longBed1,
          durationDays: 7,
          admissionDate: '2026-01-01',
        },
      ],
    });
    expect(retryRegRes.statusCode).toBe(200);
    expect(retryRegRes.json().idempotentRetry).toBe(true);
    expect((await query('SELECT count(*)::int AS count FROM patients WHERE id = $1', [longPatientId])).rows[0].count).toBe(1);
    expect((await query('SELECT count(*)::int AS count FROM stays WHERE patient_id = $1', [longPatientId])).rows[0].count).toBe(1);

    // 5. Test atomic multi-bed registration in a new room
    await send('POST', '/rooms', room('r_multi'));
    const multiPatientId = 'p_1792318000000000_multibedtest000000000000';
    const multiRegRes = await send('POST', '/patients/register', {
      ...patient(multiPatientId),
      registrationNumber: 'REG-MULTI-1',
      attendants: [{ name: 'Att 1' }, { name: 'Att 2' }],
      stays: [
        { id: `stay_${multiPatientId}_r_multib1`, roomId: 'r_multi', bedId: 'r_multib1', durationDays: 5, admissionDate: '2026-01-01', attendantCount: 2 },
        { id: `stay_${multiPatientId}_r_multib2`, roomId: 'r_multi', bedId: 'r_multib2', durationDays: 5, admissionDate: '2026-01-01', attendantCount: 0 },
      ],
    });
    expect(multiRegRes.statusCode).toBe(201);
    expect(multiRegRes.json().bedIds.sort()).toEqual(['r_multib1', 'r_multib2']);
    expect((await query("SELECT occupied_beds FROM rooms WHERE id = 'r_multi'")).rows[0].occupied_beds).toBe(2);

    // 6. Test lobby registration & virtual room filtering
    const lobbyPatientId = 'p_1792319000000000_lobbytest000000000000000';
    const lobbyStayId = `stay_${lobbyPatientId}_lobby_Main_Lobby`;
    const lobbyRegRes = await send('POST', '/patients/register', {
      ...patient(lobbyPatientId),
      registrationNumber: 'REG-LOBBY-1',
      stays: [
        {
          id: lobbyStayId,
          roomId: 'lobby:Main Lobby',
          roomNumber: 'Main Lobby',
          roomType: 'lobby',
          durationDays: 3,
          admissionDate: '2026-01-01',
        },
      ],
    });
    expect(lobbyRegRes.statusCode).toBe(201);
    expect(lobbyRegRes.json().lobby).toBe('Main Lobby');
    // Virtual lobby room must not appear in standard GET /api/rooms
    const standardRooms = (await send('GET', '/rooms')).json() as Array<{ id: string }>;
    expect(standardRooms.some(r => r.id.startsWith('lobby:'))).toBe(false);

    // 7. Test attendance startDate/endDate range filter and payment PATCH/DELETE
    await send('POST', '/attendance/bulk', {
      date: '2026-01-01',
      kind: 'attendance',
      records: { [longPatientId]: { status: 'Present', date: '2026-01-01' } },
    });
    await send('POST', '/attendance/bulk', {
      date: '2026-01-05',
      kind: 'attendance',
      records: { [longPatientId]: { status: 'Present', date: '2026-01-05' } },
    });
    const rangeRes = await send('GET', '/attendance?kind=attendance&startDate=2026-01-01&endDate=2026-01-02&format=map');
    expect(rangeRes.statusCode).toBe(200);
    expect(Object.keys(rangeRes.json())).toEqual(['2026-01-01']);

    const payRes = await send('POST', '/payments', {
      id: 'pay_test_edit',
      patientId: longPatientId,
      amount: 200,
      method: 'Cash',
    });
    expect(payRes.statusCode).toBe(201);
    const patchPayRes = await send('PATCH', '/payments/pay_test_edit', {
      amount: 250,
      receiptNumber: 'REC-250',
    });
    expect(patchPayRes.statusCode).toBe(200);
    expect(patchPayRes.json().amount).toBe(250);
    expect(patchPayRes.json().receiptNumber).toBe('REC-250');

    const delPayRes = await send('DELETE', '/payments/pay_test_edit');
    expect(delPayRes.statusCode).toBe(200);
    expect((await send('GET', '/payments/pay_test_edit')).statusCode).toBe(404);
  });

  it('measures before/after workflow latency against real PostgreSQL 16', async () => {
    const nowMs = () => performance.now();
    await send('POST', '/rooms', {
      id: 'r_bench',
      roomNumber: 'B101',
      roomType: 'general',
      floor: 1,
      beds: [
        { id: 'r_bench_b1', bedLabel: '1/2' },
        { id: 'r_bench_b2', bedLabel: '2/2' },
      ],
    });

    // Seed 30 days of historical attendance records across 10 patients to measure full scan vs bounded date range
    for (let d = 1; d <= 30; d++) {
      const dayStr = `2026-01-${String(d).padStart(2, '0')}`;
      const records: Record<string, any> = {};
      for (let p = 1; p <= 10; p++) {
        records[`p_hist_${p}`] = { status: 'Present', date: dayStr, source: 'automatic_registration_period' };
      }
      await send('POST', '/attendance/bulk', { date: dayStr, kind: 'attendance', records });
    }

    // 1. Before vs After Registration (5-day stay)
    const tRegBefore0 = nowMs();
    await send('POST', '/patients', { ...patient('p_bench_before'), registrationNumber: '9001' });
    await send('POST', '/stays/batch', {
      stays: [{ id: 'stay_p_bench_before_r_bench_b1', patientId: 'p_bench_before', roomId: 'r_bench', bedId: 'r_bench_b1', durationDays: 5, admissionDate: '2026-02-01' }],
    });
    for (let d = 1; d <= 5; d++) {
      const dayStr = `2026-02-${String(d).padStart(2, '0')}`;
      await send('POST', '/attendance/bulk', {
        date: dayStr,
        kind: 'attendance',
        records: { p_bench_before: { status: 'Present', date: dayStr, source: 'automatic_registration_period', cycleId: 'c1' } },
      });
    }
    const regBeforeMs = nowMs() - tRegBefore0;

    const tRegAfter0 = nowMs();
    const initialAttendance = [];
    for (let d = 1; d <= 5; d++) {
      const dayStr = `2026-02-${String(d).padStart(2, '0')}`;
      initialAttendance.push({
        date: dayStr,
        kind: 'attendance',
        payload: { status: 'Present', date: dayStr, source: 'automatic_registration_period', cycleId: 'c2' },
      });
    }
    const afterRegRes = await send('POST', '/patients/register', {
      ...patient('p_bench_after'),
      registrationNumber: '9002',
      stays: [{ id: 'stay_p_bench_after_r_bench_b2', roomId: 'r_bench', bedId: 'r_bench_b2', durationDays: 5, admissionDate: '2026-02-01' }],
      initialAttendance,
    });
    const regAfterMs = nowMs() - tRegAfter0;
    expect(afterRegRes.statusCode).toBe(201);

    // 2. Patient List & Room Retrieval
    const tPatients0 = nowMs();
    const patientsRes = await send('GET', '/patients?format=map');
    const patientsGetMs = nowMs() - tPatients0;
    expect(patientsRes.statusCode).toBe(200);

    const tRooms0 = nowMs();
    const roomsRes = await send('GET', '/rooms?format=map');
    const roomsGetMs = nowMs() - tRooms0;
    expect(roomsRes.statusCode).toBe(200);

    // 3. Before vs After Attendance Retrieval & Sync (5-day window out of 35 total days)
    const tAttBefore0 = nowMs();
    await send('GET', '/attendance?kind=attendance&format=map');
    for (let d = 1; d <= 5; d++) {
      const dayStr = `2026-02-${String(d).padStart(2, '0')}`;
      await send('POST', '/attendance/bulk', {
        date: dayStr,
        kind: 'attendance',
        records: { p_bench_after: { status: 'Present', date: dayStr, source: 'automatic_registration_period', cycleId: 'c2' } },
      });
    }
    const attBeforeMs = nowMs() - tAttBefore0;

    const tAttAfter0 = nowMs();
    const boundedAttRes = await send('GET', '/attendance?kind=attendance&startDate=2026-02-01&endDate=2026-02-05&format=map');
    const attAfterMs = nowMs() - tAttAfter0;
    expect(boundedAttRes.statusCode).toBe(200);

    // 4. Payment Recording & Balance Refresh
    const tPay0 = nowMs();
    await send('POST', '/payments', {
      id: 'pay_bench_1',
      patientId: 'p_bench_after',
      amount: 1000,
      method: 'Cash',
    });
    await send('PATCH', '/patients/p_bench_after', {
      totalPaidAmount: 1000,
      currentDueAmount: 0,
      paymentPending: false,
      paymentStatus: 'Paid',
    });
    const payMs = nowMs() - tPay0;

    // 5. Before vs After Discharge
    const tDisBefore0 = nowMs();
    await send('GET', '/stays?format=map');
    for (let d = 1; d <= 5; d++) {
      const dayStr = `2026-02-${String(d).padStart(2, '0')}`;
      await send('POST', '/attendance/bulk', {
        date: dayStr,
        kind: 'attendance',
        records: { p_bench_before: { status: 'Present', date: dayStr, source: 'automatic_registration_period', cycleId: 'c1' } },
      });
    }
    await send('PUT', '/stays/stay_p_bench_before_r_bench_b1', { status: 'completed', completedAt: '2026-02-05T10:00:00.000Z' });
    await send('PATCH', '/patients/p_bench_before', { status: 'discharged', dischargeDate: '2026-02-05T10:00:00.000Z' });
    await send('PATCH', '/patients/p_bench_before', { status: 'discharged', dischargeDate: '2026-02-05T10:00:00.000Z' });
    const disBeforeMs = nowMs() - tDisBefore0;

    const tDisAfter0 = nowMs();
    await send('GET', '/stays?patientId=p_bench_after&format=map');
    await send('GET', '/attendance?kind=attendance&startDate=2026-02-01&endDate=2026-02-05&format=map');
    await send('PUT', '/stays/stay_p_bench_after_r_bench_b2', { status: 'completed', completedAt: '2026-02-05T10:00:00.000Z' });
    await send('PATCH', '/patients/p_bench_after', { status: 'discharged', dischargeDate: '2026-02-05T10:00:00.000Z' });
    const disAfterMs = nowMs() - tDisAfter0;

    console.log(JSON.stringify({
      benchmark: 'PG16_FASTIFY_WORKFLOWS_MS',
      regBeforeMs: Number(regBeforeMs.toFixed(2)),
      regAfterMs: Number(regAfterMs.toFixed(2)),
      patientsGetMs: Number(patientsGetMs.toFixed(2)),
      roomsGetMs: Number(roomsGetMs.toFixed(2)),
      attBeforeMs: Number(attBeforeMs.toFixed(2)),
      attAfterMs: Number(attAfterMs.toFixed(2)),
      payMs: Number(payMs.toFixed(2)),
      disBeforeMs: Number(disBeforeMs.toFixed(2)),
      disAfterMs: Number(disAfterMs.toFixed(2)),
    }));
  });

  describe('Photo Staging & Adoption (Real PostgreSQL)', () => {
    it.each(['patient', 'attendants/att_verify'])('reads staged %s bytes and metadata before patient creation', async path => {
      const patientId = 'p_real_verify';
      const photoRef = `patientPhotos/${patientId}/${path}`;
      const url = `/photos/${photoRef}`;
      const data = 'data:image/png;base64,AAECA/8=';
      const put = await send('PUT', url, { data, contentType: 'image/png', version: 17 });
      expect(put.statusCode).toBe(200);
      const staged = (await query('SELECT * FROM pending_photos WHERE photo_ref=$1', [photoRef])).rows[0];
      const get = await send('GET', url);
      expect(get.statusCode).toBe(200);
      expect(get.json()).toEqual({ photoRef, patientId, photoType: path === 'patient' ? 'patient' : 'attendant',
        contentType: 'image/png', data, version: 17, updatedAt: new Date(staged.created_at).getTime() });
      expect((await query('SELECT id FROM patients WHERE id=$1', [patientId])).rows).toHaveLength(0);
      expect((await query('SELECT photo_ref FROM patient_photos WHERE photo_ref=$1', [photoRef])).rows).toHaveLength(0);
    });

    it('keeps the existing 404 response for a never-uploaded photo', async () => {
      const photoRef = 'patientPhotos/p_never_uploaded/patient';
      const response = await send('GET', `/photos/${photoRef}`);
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'NotFound', message: `Photo '${photoRef}' not found` });
    });

    it.each(['patient', 'attendants/att_removed'])('deletes staged %s attachments before registration and never adopts them', async path => {
      const patientId = 'p_real_deleted';
      const photoRef = `patientPhotos/${patientId}/${path}`;
      const url = `/photos/${photoRef}`;
      expect((await send('PUT', url, { data: 'aGVsbG8=' })).statusCode).toBe(200);
      const removed = await send('DELETE', url);
      expect(removed.statusCode).toBe(200);
      expect(removed.json()).toEqual({ success: true });
      expect((await query('SELECT photo_ref FROM pending_photos WHERE photo_ref=$1', [photoRef])).rows).toHaveLength(0);
      expect((await send('GET', url)).statusCode).toBe(404);
      expect((await send('POST', '/patients/register', patient(patientId))).statusCode).toBe(201);
      expect((await query('SELECT photo_ref FROM patient_photos WHERE photo_ref=$1', [photoRef])).rows).toHaveLength(0);
      expect((await send('GET', url)).statusCode).toBe(404);
    });

    it('prefers the saved photo and deletes both copies when a reference exists in both tables', async () => {
      const patientId = 'p_real_both';
      const photoRef = `patientPhotos/${patientId}/patient`;
      const url = `/photos/${photoRef}`;
      expect((await send('POST', '/patients/register', patient(patientId))).statusCode).toBe(201);
      expect((await send('PUT', url, { data: 'c2F2ZWQ=' })).statusCode).toBe(200);
      await query(`INSERT INTO pending_photos(photo_ref,patient_id,kind,content_type,data,version)
        VALUES($1,$2,'patient','image/jpeg','c3RhZ2Vk',2)`, [photoRef, patientId]);
      expect((await send('GET', url)).json().data).toBe('c2F2ZWQ=');
      expect((await send('DELETE', url)).json()).toEqual({ success: true });
      expect((await send('GET', url)).statusCode).toBe(404);
      expect((await query('SELECT photo_ref FROM pending_photos WHERE photo_ref=$1', [photoRef])).rows).toHaveLength(0);
      expect((await query('SELECT photo_ref FROM patient_photos WHERE photo_ref=$1', [photoRef])).rows).toHaveLength(0);
    });

    it('(a) PUT photo, unknown patient -> success, no patient_photos row, one staged row', async () => {
      const unknownPatientId = 'p_real_stage_a';
      const putRes = await send('PUT', `/photos/patientPhotos/${unknownPatientId}/patient`, {
        data: 'aGVsbG8=',
        contentType: 'image/jpeg',
        version: 1,
      });
      expect(putRes.statusCode).toBe(200);
      expect(putRes.json()).toMatchObject({
        photoRef: `patientPhotos/${unknownPatientId}/patient`,
        patientId: unknownPatientId,
        photoType: 'patient',
        contentType: 'image/jpeg',
        version: 1,
      });

      // no patient_photos row
      const ppRows = (await query('SELECT * FROM patient_photos WHERE patient_id=$1', [unknownPatientId])).rows;
      expect(ppRows.length).toBe(0);

      // exactly one staged row in pending_photos
      const stagedRows = (await query('SELECT * FROM pending_photos WHERE patient_id=$1', [unknownPatientId])).rows;
      expect(stagedRows.length).toBe(1);
      expect(stagedRows[0].photo_ref).toBe(`patientPhotos/${unknownPatientId}/patient`);
      expect(stagedRows[0].kind).toBe('patient');
      expect(stagedRows[0].data).toBe('aGVsbG8=');
    });

    it('(b) register that id -> photo in patient_photos, staged row gone, GET serves it', async () => {
      const patientId = 'p_real_stage_b';
      // PUT before patient exists
      const putRes = await send('PUT', `/photos/patientPhotos/${patientId}/patient`, {
        data: 'aGVsbG8=',
        contentType: 'image/jpeg',
        version: 1,
      });
      expect(putRes.statusCode).toBe(200);
      expect((await query('SELECT * FROM pending_photos WHERE patient_id=$1', [patientId])).rows.length).toBe(1);

      // Register patient
      const regRes = await send('POST', '/patients/register', patient(patientId));
      expect(regRes.statusCode).toBe(201);

      // Photo adopted into patient_photos
      const adopted = (await query('SELECT * FROM patient_photos WHERE patient_id=$1', [patientId])).rows;
      expect(adopted.length).toBe(1);
      expect(adopted[0].photo_ref).toBe(`patientPhotos/${patientId}/patient`);
      expect(adopted[0].photo_type).toBe('patient');
      expect(adopted[0].data).toBe('aGVsbG8=');

      // Staged row gone
      const remainingStaged = (await query('SELECT * FROM pending_photos WHERE patient_id=$1', [patientId])).rows;
      expect(remainingStaged.length).toBe(0);

      // GET serves it
      const getRes = await send('GET', `/photos/patientPhotos/${patientId}/patient`);
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json()).toMatchObject({
        photoRef: `patientPhotos/${patientId}/patient`,
        patientId,
        photoType: 'patient',
        data: 'aGVsbG8=',
      });
    });

    it('(c) PUT for an existing patient -> unchanged, nothing staged', async () => {
      const existingId = 'p_real_stage_c';
      const regRes = await send('POST', '/patients/register', patient(existingId));
      expect(regRes.statusCode).toBe(201);

      const putRes = await send('PUT', `/photos/patientPhotos/${existingId}/patient`, {
        data: 'd29ybGQ=',
        contentType: 'image/jpeg',
        version: 1,
      });
      expect(putRes.statusCode).toBe(200);

      // in patient_photos
      const ppRows = (await query('SELECT * FROM patient_photos WHERE patient_id=$1', [existingId])).rows;
      expect(ppRows.length).toBe(1);
      expect(ppRows[0].data).toBe('d29ybGQ=');

      // nothing staged
      const stagedRows = (await query('SELECT * FROM pending_photos WHERE patient_id=$1', [existingId])).rows;
      expect(stagedRows.length).toBe(0);
    });

    it('(d) attendant-kind staged photo adopted identically', async () => {
      const patientId = 'p_real_stage_d';
      const putAttRes = await send('PUT', `/photos/patientPhotos/${patientId}/attendants/att_1`, {
        data: 'YXR0ZW5kYW50',
        contentType: 'image/jpeg',
        version: 1,
      });
      expect(putAttRes.statusCode).toBe(200);
      expect(putAttRes.json()).toMatchObject({
        photoRef: `patientPhotos/${patientId}/attendants/att_1`,
        patientId,
        photoType: 'attendant',
      });

      // staged with kind = 'attendant'
      const stagedAtt = (await query('SELECT * FROM pending_photos WHERE patient_id=$1', [patientId])).rows;
      expect(stagedAtt.length).toBe(1);
      expect(stagedAtt[0].kind).toBe('attendant');

      // register via POST /patients
      const createRes = await send('POST', '/patients', patient(patientId));
      expect(createRes.statusCode).toBe(201);

      // adopted into patient_photos with photo_type = 'attendant'
      const adoptedAtt = (await query('SELECT * FROM patient_photos WHERE patient_id=$1', [patientId])).rows;
      expect(adoptedAtt.length).toBe(1);
      expect(adoptedAtt[0].photo_ref).toBe(`patientPhotos/${patientId}/attendants/att_1`);
      expect(adoptedAtt[0].photo_type).toBe('attendant');
      expect(adoptedAtt[0].data).toBe('YXR0ZW5kYW50');

      // staged row gone
      expect((await query('SELECT * FROM pending_photos WHERE patient_id=$1', [patientId])).rows.length).toBe(0);

      // GET serves it
      const getAttRes = await send('GET', `/photos/patientPhotos/${patientId}/attendants/att_1`);
      expect(getAttRes.statusCode).toBe(200);
      expect(getAttRes.json()).toMatchObject({
        photoRef: `patientPhotos/${patientId}/attendants/att_1`,
        patientId,
        photoType: 'attendant',
        data: 'YXR0ZW5kYW50',
      });
    });

    it('(e) cleanup deletes staged items older than 24 h, keeps newer', async () => {
      await query(`
        INSERT INTO pending_photos (photo_ref, patient_id, kind, content_type, data, version, created_at)
        VALUES
          ('patientPhotos/p_real_old/patient', 'p_real_old', 'patient', 'image/jpeg', 'b2xk', 1, NOW() - INTERVAL '25 hours'),
          ('patientPhotos/p_real_new/patient', 'p_real_new', 'patient', 'image/jpeg', 'bmV3', 1, NOW() - INTERVAL '1 hour')
      `);

      const deletedCount = await cleanupPendingPhotos();
      expect(deletedCount).toBeGreaterThanOrEqual(1);

      const oldRows = (await query("SELECT * FROM pending_photos WHERE photo_ref='patientPhotos/p_real_old/patient'")).rows;
      expect(oldRows.length).toBe(0);

      const newRows = (await query("SELECT * FROM pending_photos WHERE photo_ref='patientPhotos/p_real_new/patient'")).rows;
      expect(newRows.length).toBe(1);
    });

    it('(f) a second identical PUT replaces the staged copy (still one row)', async () => {
      const patientId = 'p_real_stage_f';
      const put1 = await send('PUT', `/photos/patientPhotos/${patientId}/patient`, {
        data: 'Zmlyc3Q=',
        contentType: 'image/jpeg',
        version: 1,
      });
      expect(put1.statusCode).toBe(200);

      const put2 = await send('PUT', `/photos/patientPhotos/${patientId}/patient`, {
        data: 'c2Vjb25k',
        contentType: 'image/jpeg',
        version: 1,
      });
      expect(put2.statusCode).toBe(200);

      const stagedRows = (await query('SELECT * FROM pending_photos WHERE patient_id=$1', [patientId])).rows;
      expect(stagedRows.length).toBe(1);
      expect(stagedRows[0].data).toBe('c2Vjb25k');
    });
  });
});


