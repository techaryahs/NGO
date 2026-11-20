import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { pool, query } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { installTestFirebaseKeys, signedTestToken } from './helpers/auth.js';

describe.skipIf(process.env.RUN_PG_INTEGRATION !== '1')('private room capacity on disposable PostgreSQL', () => {
  const app = buildApp({ logger: false });
  const day = '2026-11-08';
  const cycle = String(Date.parse(day));
  const checkoutAt = Date.parse(`${day}T12:00:00+05:30`);
  const privateRoom = 'private-test';
  const generalRoom = 'general-test';

  const send = (method: 'POST' | 'PUT', url: string, payload?: Record<string, unknown>) => app.inject({
    method, url: `/api${url}`, headers: { authorization: `Bearer ${signedTestToken()}` }, payload,
  });
  const bed = (roomId: string, number: number) => `${roomId}-bed-${number}`;
  const primaryAttendant = (patientId: string) => ({ id: `${patientId}-helper`, name: `Helper for ${patientId}` });
  const place = (patientId: string, roomId: string, bedId?: string, id = `${patientId}-stay`) =>
    send('POST', '/stays', { id, patientId, roomId, bedId, admissionDate: day, durationDays: 2 });

  async function createPatient(id: string, attendants: { id: string; name: string }[] = []) {
    const response = await send('POST', '/patients', {
      id, fullName: `Synthetic ${id}`, dateOfBirth: '1990-01-01', gender: 'Other',
      contactNumber: '000', emergencyContact: '000', emergencyContactName: 'Synthetic',
      medicalCondition: 'Synthetic', registrationDate: day, attendants,
    });
    expect(response.statusCode, response.body).toBe(201);
  }

  async function createRoom(id: string, roomType: string, count: number) {
    const response = await send('POST', '/rooms', {
      id, roomNumber: id, roomType,
      beds: Array.from({ length: count }, (_, index) => ({ id: bed(id, index + 1), bedLabel: String(index + 1) })),
    });
    expect(response.statusCode, response.body).toBe(201);
  }

  async function createOccupiedPrivateRoom() {
    await createRoom(privateRoom, 'private', 2);
    await createPatient('first');
    const response = await place('first', privateRoom, bed(privateRoom, 1));
    expect(response.statusCode, response.body).toBe(201);
  }

  const roomBeds = () => query('SELECT * FROM room_beds WHERE room_id=$1 ORDER BY id', [privateRoom]).then(result => result.rows);
  const roomStays = () => query('SELECT id,patient_id,bed_id FROM stays WHERE room_id=$1 ORDER BY id', [privateRoom]).then(result => result.rows);

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test' || process.env.POSTGRES_HOST !== '127.0.0.1' ||
        process.env.POSTGRES_PORT !== '55439' || process.env.POSTGRES_DB !== 'ngo_audit_workflows') {
      throw new Error('Refusing non-disposable private room capacity database');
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

  it.each(['POST /stays', 'rejoin', 'transfer'] as const)('P1 second patient succeeds through %s', async (path) => {
    await createOccupiedPrivateRoom();
    await createPatient('second');
    const destination = { roomId: privateRoom, roomNumber: privateRoom, roomType: 'private', bedId: bed(privateRoom, 2) };
    let response;
    if (path === 'POST /stays') {
      response = await place('second', privateRoom, destination.bedId, 'second-private');
    } else {
      await createRoom(generalRoom, 'general', 1);
      const firstStay = await place('second', generalRoom, bed(generalRoom, 1));
      expect(firstStay.statusCode, firstStay.body).toBe(201);
      if (path === 'rejoin') {
        const discharge = await send('POST', '/patients/second/discharge', { checkoutAt });
        expect(discharge.statusCode, discharge.body).toBe(200);
        response = await send('POST', '/patients/second/rejoin', {
          ...destination, requestId: 'second-private', registrationDate: '2026-11-09',
          exitDate: null, exitDateUnconfirmed: true,
        });
      } else {
        response = await send('POST', '/patients/second/transfer', {
          ...destination, requestId: 'second-private', expectedStayIds: ['second-stay'], shiftedAt: '2026-11-09',
        });
      }
    }
    expect(response.statusCode, response.body).toBe(path === 'transfer' ? 200 : 201);
    expect(await roomStays()).toEqual([
      { id: 'first-stay', patient_id: 'first', bed_id: bed(privateRoom, 1) },
      { id: 'second-private', patient_id: 'second', bed_id: bed(privateRoom, 2) },
    ]);
    expect(await roomBeds()).toMatchObject([
      { status: 'occupied', current_stay_id: 'first-stay' },
      { status: 'occupied', current_stay_id: 'second-private' },
    ]);
  });

  it('P2 refuses a third patient and leaves the stays and beds intact', async () => {
    await createOccupiedPrivateRoom();
    await createPatient('second');
    const second = await place('second', privateRoom, bed(privateRoom, 2));
    expect(second.statusCode, second.body).toBe(201);
    await createPatient('third');
    const before = { beds: await roomBeds(), stays: await roomStays() };
    const response = await place('third', privateRoom, bed(privateRoom, 2));
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toBe('Private room is full');
    expect({ beds: await roomBeds(), stays: await roomStays() }).toEqual(before);
  });

  it('P2 keeps bed validation when a private room has capacity left', async () => {
    await createOccupiedPrivateRoom();
    await createPatient('second');
    const withoutBed = await place('second', privateRoom);
    expect(withoutBed.statusCode, withoutBed.body).toBe(400);
    expect(withoutBed.json().message).toBe('bedId is required for rooms with beds');
    const occupiedBed = await place('second', privateRoom, bed(privateRoom, 1));
    expect(occupiedBed.statusCode, occupiedBed.body).toBe(409);
    expect(occupiedBed.json().message).toBe('Bed is unavailable or does not belong to this room');
    expect(await roomStays()).toHaveLength(1);
  });

  it('P2 uses a capacity of one for a private room with no bed rows', async () => {
    await createRoom(privateRoom, 'private', 0);
    await createPatient('first');
    await createPatient('second');
    const first = await place('first', privateRoom);
    expect(first.statusCode, first.body).toBe(201);
    const second = await place('second', privateRoom);
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json().message).toBe('Private room is full');
    expect(await roomStays()).toHaveLength(1);
  });

  it('P3 preserves one active patient per lobby slot and the existing message', async () => {
    const lobby = 'lobby:capacity-test';
    await createRoom(lobby, 'lobby', 0);
    await createPatient('first');
    await createPatient('second');
    const first = await place('first', lobby);
    expect(first.statusCode, first.body).toBe(201);
    const second = await place('second', lobby);
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json().message).toBe('Lobby slot is occupied');
  });

  async function mark(patientId: string, helperId?: string) {
    const response = await send('POST', '/attendance', {
      patientId, date: day, kind: helperId ? 'attendant_attendance' : 'attendance',
      payload: helperId ? { [helperId]: { attendantId: helperId, status: 'Present' } } : { status: 'Present' },
    });
    expect(response.statusCode, response.body).toBe(200);
  }

  async function expectCharges(patientId: string, patientCharge: number, attendantCharge: number) {
    const response = await send('POST', `/patients/${patientId}/recalculate-billing`, { checkoutAt });
    expect(response.statusCode, response.body).toBe(200);
    const stayId = `${patientId}-stay`;
    expect(response.json().patient.admissionBalances[cycle]).toMatchObject({
      total: patientCharge + attendantCharge,
      segmentDays: { [stayId]: 1 },
      segmentPatientCharges: { [stayId]: patientCharge },
      segmentAttendantCharges: { [stayId]: attendantCharge },
    });
  }

  it('P4 bills sharing patients independently and preserves the general-room tariff', async () => {
    await createRoom(privateRoom, 'private', 2);
    await createRoom(generalRoom, 'general', 1);
    for (const [patientId, roomId, number] of [
      ['first', privateRoom, 1], ['second', privateRoom, 2], ['general', generalRoom, 1],
    ] as const) {
      const helper = primaryAttendant(patientId);
      await createPatient(patientId, [helper]);
      const placed = await place(patientId, roomId, bed(roomId, number));
      expect(placed.statusCode, placed.body).toBe(201);
      await mark(patientId);
      await mark(patientId, helper.id);
    }
    await expectCharges('first', 700, 0);
    await expectCharges('second', 700, 0);
    await expectCharges('general', 200, 200);

    const extra = { id: 'first-extra', name: 'Extra helper for first' };
    const changed = await send('PUT', '/patients/first', { attendants: [primaryAttendant('first'), extra] });
    expect(changed.statusCode, changed.body).toBe(200);
    await mark('first', extra.id);
    await expectCharges('first', 700, 200);
    await expectCharges('second', 700, 0);
    await expectCharges('general', 200, 200);
  });
});
