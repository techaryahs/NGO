import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { getClient, query } from '../db/index.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { httpError } from '../validation.js';
import { formatPayment } from './payments.js';
import { attendantId } from '../db/identifiers.js';
import { formatStay, insertStayWithClient, RawStayRow } from './stays.js';
import { refreshRoomOccupancy } from '../db/occupancy.js';
import { collectionPage, cursorDateSql, parseCollectionCursor } from '../pagination.js';
import { createHash } from 'node:crypto';
import { persistBilling, projectBilling, dayKey, nextDay, checkoutEnd, stayCycle } from '../services/billing.js';
import { ambiguousRosterRows, attendantAliasMap, matchingRosterRow, newAttendantRosterId, prepareStaySnapshot, provisionalAttendantId } from '../services/attendant_roster.js';
import { adoptPendingPhotos } from '../services/photo_staging.js';
import { lobbyFloor } from '../services/placement.js';
import { convergeAdmissionCycle } from '../services/admission_repair.js';

function registrationAdmission(value: any): Date {
  const result = value == null ? new Date(NaN) : new Date(value);
  if (!Number.isFinite(result.getTime())) throw httpError(400, 'Update the registration date: a valid registrationDate is required');
  return result;
}

async function financialRead<T>(work: (read: typeof query) => Promise<T>): Promise<T> {
  const client = await getClient();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await work(client.query.bind(client) as typeof query);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

function registrationFingerprint(body: Record<string, any>): string {
  return createHash('sha256').update(JSON.stringify({
    fullName: String(body.fullName).trim(), dateOfBirth: toEpochMs(body.dateOfBirth),
    gender: body.gender, contactNumber: body.contactNumber,
    admissionDate: toEpochMs(body.admissionDate),
  })).digest('hex');
}

interface RawPatientRow {
  registration_fingerprint?: string | null;
  cursor_date?: string;
  version: number;
  edit_version?: number;
  id: string;
  full_name: string;
  search_key: string | null;
  date_of_birth: Date | string;
  age: number | null;
  gender: string;
  contact_number: string;
  emergency_contact: string;
  emergency_contact_name: string;
  medical_condition: string;
  allergies: string | null;
  blood_type: string | null;
  admission_date: Date | string;
  status: string;
  discharge_date: Date | string | null;
  exit_date: Date | string | null;
  room_id: string | null;
  room_number: string | null;
  floor: number | null;
  bed_ids: any;
  bed_labels: any;
  lobby: string | null;
  address: string | null;
  registration_number: string | null;
  registration_date: Date | string | null;
  pan_card_number: string | null;
  aadhaar_card_number: string | null;
  receipt_number: string | null;
  mode_of_payment: string | null;
  uti_number: string | null;
  payment_pending: boolean | null;
  payment_status: string | null;
  total_paid_amount: string | number;
  current_due_amount: string | number;
  refund_due_amount: string | number;
  total_refund_due_amount: string | number;
  total_refunded_amount: string | number;
  admission_balances: any;
  payment_due_date: Date | string | null;
  is_advance_period: boolean;
  advance_billed_amount: string | number;
  billing_amount_override: string | number | null;
  attendance_charges: string | number;
  total_present_days: number;
  total_absent_days: number;
  max_stay_days: number;
  extension_approved: boolean;
  extension_days: number;
  extension_reason: string | null;
  approved_by: string | null;
  approved_date: Date | string | null;
  photo_data_url: string | null;
  photo_ref: string | null;
  photo_file_name: string | null;
  notes: string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
  active_stays?: ActivePlacementStay[] | null;
  activeStays?: ActivePlacementStay[] | null;
}

export interface ActivePlacementStay {
  id?: string;
  room_id: string;
  room_number?: string | null;
  room_type?: string | null;
  bed_id?: string | null;
  bed_label?: string | null;
  status?: string;
  created_at?: Date | string;
  admission_date?: Date | string;
  floor?: number | null;
  room_floor?: number | null;
}

export function derivePlacement(
  row: RawPatientRow,
  activeStays?: ActivePlacementStay[] | null
): {
  roomId: string | null;
  roomNumber: string | null;
  floor: number | null;
  bedIds: string[];
  bedLabels: string[];
  lobby: string | null;
} {
  const candidateStays = activeStays ?? (row as any).activeStays ?? (row as any).active_stays;
  const active = Array.isArray(candidateStays)
    ? candidateStays.filter(s => s && s.status === 'active')
    : [];

  if (active.length === 0) {
    return {
      roomId: row.room_id,
      roomNumber: row.room_number,
      floor: row.floor,
      bedIds: Array.isArray(row.bed_ids) ? row.bed_ids : [],
      bedLabels: Array.isArray(row.bed_labels) ? row.bed_labels : [],
      lobby: row.lobby,
    };
  }

  const primaryStay = active[0];

  if (primaryStay.room_id && primaryStay.room_id.startsWith('lobby:')) {
    const lobbyName = primaryStay.room_id.slice(6);
    const floor = lobbyFloor(lobbyName);
    return {
      lobby: lobbyName,
      floor,
      roomId: null,
      roomNumber: null,
      bedIds: [],
      bedLabels: [],
    };
  }

  const roomStays = active.filter(s => s.room_id === primaryStay.room_id);
  const floorVal = primaryStay.floor ?? primaryStay.room_floor ?? null;
  const floor = floorVal != null ? parseInt(String(floorVal), 10) : null;

  return {
    roomId: primaryStay.room_id,
    roomNumber: primaryStay.room_number ?? null,
    floor,
    bedIds: roomStays.map(s => s.bed_id).filter((id): id is string => Boolean(id)),
    bedLabels: roomStays.map(s => s.bed_label).filter((l): l is string => Boolean(l)),
    lobby: null,
  };
}

interface RawAttendantRow {
  id: string;
  patient_id: string;
  name: string;
  age: string | null;
  relation: string | null;
  aadhaar_number: string | null;
  mobile_number: string | null;
  is_emergency_contact: boolean;
  photo_ref: string | null;
  photo_data_url: string | null;
}

function toEpochMs(d: Date | string | number | null | undefined): number | null {
  if (d == null) return null;
  if (typeof d === 'number') return d;
  const parsed = new Date(d).getTime();
  return isNaN(parsed) ? null : parsed;
}

export function formatPatient(
  row: RawPatientRow,
  attendants: RawAttendantRow[] = [],
  payments: ReturnType<typeof formatPayment>[] = [],
  activeStays?: ActivePlacementStay[] | null
) {
  const placement = derivePlacement(row, activeStays);
  return {
    id: row.id,
    version: row.version ?? 0,
    editVersion: row.edit_version ?? 0,
    payments,
    financialReconciliation: (row as any).financial_reconciliation ?? null,
    fullName: row.full_name,
    searchKey: row.search_key || '',
    dateOfBirth: toEpochMs(row.date_of_birth) ?? 0,
    age: row.age ?? 0,
    gender: row.gender,
    contactNumber: row.contact_number,
    emergencyContact: row.emergency_contact,
    emergencyContactName: row.emergency_contact_name,
    medicalCondition: row.medical_condition,
    allergies: row.allergies,
    bloodType: row.blood_type,
    admissionDate: toEpochMs(row.admission_date) ?? 0,
    status: row.status,
    dischargeDate: toEpochMs(row.discharge_date),
    exitDate: toEpochMs(row.exit_date),
    roomId: placement.roomId,
    roomNumber: placement.roomNumber,
    floor: placement.floor,
    bedIds: placement.bedIds,
    bedLabels: placement.bedLabels,
    lobby: placement.lobby,
    address: row.address,
    registrationNumber: row.registration_number,
    registrationDate: toEpochMs(row.registration_date),
    panCardNumber: row.pan_card_number,
    aadhaarCardNumber: row.aadhaar_card_number,
    receiptNumber: row.receipt_number,
    modeOfPayment: row.mode_of_payment,
    utiNumber: row.uti_number,
    paymentPending: Boolean(row.payment_pending),
    paymentStatus: row.payment_status || 'Paid',
    totalPaidAmount: parseFloat(String(row.total_paid_amount || 0)),
    currentDueAmount: parseFloat(String(row.current_due_amount || 0)),
    refundDueAmount: parseFloat(String(row.refund_due_amount || 0)),
    totalRefundDueAmount: parseFloat(String(row.total_refund_due_amount || 0)),
    totalRefundedAmount: parseFloat(String(row.total_refunded_amount || 0)),
    admissionBalances: typeof row.admission_balances === 'object' && row.admission_balances !== null ? row.admission_balances : {},
    paymentDueDate: toEpochMs(row.payment_due_date),
    isAdvancePeriod: Boolean(row.is_advance_period),
    advanceBilledAmount: parseFloat(String(row.advance_billed_amount || 0)),
    billingAmountOverride: row.billing_amount_override != null ? parseFloat(String(row.billing_amount_override)) : null,
    attendanceCharges: parseFloat(String(row.attendance_charges || 0)),
    totalPresentDays: row.total_present_days || 0,
    totalAbsentDays: row.total_absent_days || 0,
    maxStayDays: row.max_stay_days || 60,
    extensionApproved: Boolean(row.extension_approved),
    extensionDays: row.extension_days || 0,
    extensionReason: row.extension_reason,
    approvedBy: row.approved_by,
    approvedDate: toEpochMs(row.approved_date),
    photoDataUrl: row.photo_data_url,
    photoRef: row.photo_ref,
    photoFileName: row.photo_file_name,
    notes: row.notes,
    createdBy: row.created_by,
    createdAt: toEpochMs(row.created_at) ?? Date.now(),
    updatedAt: toEpochMs(row.updated_at) ?? Date.now(),
    attendants: attendants.map((att) => ({
      id: att.id,
      name: att.name,
      age: att.age,
      relation: att.relation,
      aadhaarNumber: att.aadhaar_number,
      mobileNumber: att.mobile_number,
      isEmergencyContact: Boolean(att.is_emergency_contact),
      photoRef: att.photo_ref,
      photoDataUrl: att.photo_data_url,
    })),
  };
}

export async function patientRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions): Promise<void> {
  fastify.addHook('preHandler', authenticate);

  // ── GET /api/patients ───────────────────────────────────────────────────────
  fastify.get('/patients', async (request, reply) => financialRead(async query => {
    const q = request.query as {
      status?: string;
      roomId?: string;
      floor?: string;
      search?: string;
      admissionFrom?: string;
      admissionTo?: string;
      limit?: string;
      offset?: string;
      cursor?: string;
      format?: 'map' | 'array';
    };

    const conditions: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (q.status) {
      conditions.push(`p.status = $${idx++}`);
      params.push(q.status);
    }
    if (q.roomId) {
      conditions.push(`p.room_id = $${idx++}`);
      params.push(q.roomId);
    }
    if (q.floor) {
      conditions.push(`p.floor = $${idx++}`);
      params.push(parseInt(q.floor, 10));
    }
    if (q.search) {
      conditions.push(`(p.full_name ILIKE $${idx} OR p.search_key ILIKE $${idx} OR p.registration_number ILIKE $${idx})`);
      params.push(`%${q.search}%`);
      idx++;
    }
    if (q.admissionFrom !== undefined || q.admissionTo !== undefined) {
      const [from, to] = [q.admissionFrom, q.admissionTo].map(value =>
        typeof value === 'string' && /^-?\d+$/.test(value) ? new Date(Number(value)) : new Date(NaN)
      );
      if (!(from < to)) {
        throw httpError(400, 'admissionFrom and admissionTo must be integer epoch milliseconds with admissionFrom < admissionTo');
      }
      conditions.push(`p.admission_date >= $${idx++}::timestamptz AND p.admission_date < $${idx++}::timestamptz`);
      params.push(from, to);
    }

    const limit = q.limit ? parseInt(q.limit, 10) : 500;
    const offset = q.offset ? parseInt(q.offset, 10) : 0;
    const cursor = parseCollectionCursor(q.cursor, 'patients', offset);
    if (cursor) {
      conditions.push(`(p.admission_date, p.id) < ($${idx++}::timestamptz, $${idx++}::varchar)`);
      params.push(cursor.date, cursor.id);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const patientSql = `
      SELECT p.*, ${cursorDateSql('p.admission_date')}
      FROM patients p
      ${whereClause}
      ORDER BY p.admission_date DESC, p.id DESC
      LIMIT ${limit + 1} OFFSET ${offset}
    `;

    const patientsRes = await query<RawPatientRow>(patientSql, params);
    const patients = collectionPage(reply, patientsRes.rows, limit, 'patients');
    if (patients.length === 0) {
      return reply.send(q.format === 'map' ? {} : []);
    }

    const patientIds = patients.map((p) => p.id);
    const attendantsRes = await query<RawAttendantRow>(
      `SELECT * FROM patient_attendants WHERE patient_id = ANY($1)`,
      [patientIds]
    );
    const paymentsRes = await query('SELECT * FROM payments WHERE patient_id = ANY($1) ORDER BY payment_date DESC', [patientIds]);

    const attendantsByPatient = new Map<string, RawAttendantRow[]>();
    for (const att of attendantsRes.rows) {
      const list = attendantsByPatient.get(att.patient_id) || [];
      list.push(att);
      attendantsByPatient.set(att.patient_id, list);
    }

    const paymentsByPatient = new Map<string, ReturnType<typeof formatPayment>[]>();
    for (const payment of paymentsRes.rows) {
      const list = paymentsByPatient.get(payment.patient_id) || [];
      list.push(formatPayment(payment as any));
      paymentsByPatient.set(payment.patient_id, list);
    }

    const stayRows = await query<RawStayRow & { room_floor?: number | null }>(
      `SELECT s.*, r.floor AS room_floor
       FROM stays s
       LEFT JOIN rooms r ON r.id = s.room_id
       WHERE s.patient_id = ANY($1)
       ORDER BY s.admission_date, s.id`,
      [patientIds]
    );
    const recordRows = await query('SELECT patient_id,kind,attendance_date::text AS day,payload FROM attendance_records WHERE patient_id = ANY($1)', [patientIds]);
    const pricingRows = await query("SELECT settings_key,settings_value FROM system_settings WHERE category='pricing'");
    const correctionRows = await query('SELECT *,billable_date::text AS billable_day FROM billing_corrections WHERE patient_id = ANY($1) AND reverted_at IS NULL', [patientIds]);
    // Partition each batch once. Authoritative projection must not rescan all
    // patients' attendance/receipts for every patient on a large list page.
    const byPatient = (rows: any[]) => {
      const groups = new Map<string, any[]>();
      for (const row of rows) {
        const group = groups.get(row.patient_id) ?? [];
        group.push(row); groups.set(row.patient_id, group);
      }
      return groups;
    };
    const staysByPatient = byPatient(stayRows.rows), recordsByPatient = byPatient(recordRows.rows), receiptsByPatient = byPatient(paymentsRes.rows);
    const correctionsByPatient = byPatient(correctionRows.rows);
    const pricing = Object.fromEntries(pricingRows.rows.map(r => [r.settings_key, r.settings_value]));
    const formattedList = await Promise.all(patients.map(async row => {
      const projection = await projectBilling({} as any, row, { source: {
        stays: staysByPatient.get(row.id) ?? [],
        records: recordsByPatient.get(row.id) ?? [],
        receipts: receiptsByPatient.get(row.id) ?? [], corrections: correctionsByPatient.get(row.id) ?? [], pricing,
        roster: attendantsByPatient.get(row.id) || [],
      }});
      const patientStays = staysByPatient.get(row.id) ?? [];
      return formatPatient(
        projection.patient,
        attendantsByPatient.get(row.id) || [],
        paymentsByPatient.get(row.id) || [],
        patientStays
      );
    }));

    if (q.format === 'map') {
      const mapResult: Record<string, ReturnType<typeof formatPatient>> = {};
      for (const item of formattedList) {
        mapResult[item.id] = item;
      }
      return reply.send(mapResult);
    }

    return reply.send(formattedList);
  }));

  // ── GET /api/patients/:id ───────────────────────────────────────────────────
  fastify.get('/patients/:id', async (request, reply) => financialRead(async query => {
    const { id } = request.params as { id: string };

    const patientRes = await query<RawPatientRow>('SELECT * FROM patients WHERE id = $1', [id]);
    if (patientRes.rows.length === 0) {
      return reply.status(404).send({ error: 'NotFound', message: `Patient '${id}' not found` });
    }

    const attendantsRes = await query<RawAttendantRow>(
      'SELECT * FROM patient_attendants WHERE patient_id = $1',
      [id]
    );

    const paymentsRes = await query('SELECT * FROM payments WHERE patient_id=$1 ORDER BY payment_date DESC', [id]);
    const activeStaysRes = await query<ActivePlacementStay>(
      `SELECT s.id, s.room_id, s.room_number, s.room_type, s.bed_id, s.bed_label, s.status, s.created_at,
              r.floor AS room_floor
       FROM stays s
       LEFT JOIN rooms r ON r.id = s.room_id
       WHERE s.patient_id = $1 AND s.status = 'active'
       ORDER BY s.created_at, s.id`,
      [id]
    );
    const projection = await projectBilling({ query } as any, patientRes.rows[0]);
    return reply.send(formatPatient(
      projection.patient,
      attendantsRes.rows,
      paymentsRes.rows.map(payment => formatPayment(payment as any)),
      activeStaysRes.rows
    ));
  }));

  // ── POST /api/patients ──────────────────────────────────────────────────────
  fastify.post('/patients', async (request, reply) => {
    const body = request.body as Record<string, any>;
    const admissionDate = registrationAdmission(body.registrationDate);
    const patientId = body.id || `p_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const user = request.user!;
    if (Array.isArray(body.payments) && body.payments.length) throw httpError(400, 'Record payments using the payments endpoint');

    const client = await getClient();
    try {
      await client.query('BEGIN');

      if (body.registrationNumber) {
        const regNumber = String(body.registrationNumber).trim();
        if (regNumber.length > 0) {
          const dupReg = await client.query(
            'SELECT id FROM patients WHERE LOWER(registration_number) = LOWER($1) AND id <> $2',
            [regNumber, patientId]
          );
          if (dupReg.rowCount) {
            throw httpError(409, `Registration number "${regNumber}" is already assigned to another patient.`);
          }
        }
      }

      const insertPatientSql = `
        INSERT INTO patients (
          id, full_name, search_key, date_of_birth, age, gender,
          contact_number, emergency_contact, emergency_contact_name, medical_condition,
          allergies, blood_type, admission_date, status, discharge_date, exit_date,
          room_id, room_number, floor, bed_ids, bed_labels, lobby, address,
          registration_number, registration_date, pan_card_number, aadhaar_card_number,
          receipt_number, mode_of_payment, uti_number, payment_pending, payment_status,
          total_paid_amount, current_due_amount, refund_due_amount, total_refund_due_amount,
          total_refunded_amount, admission_balances, payment_due_date, is_advance_period,
          advance_billed_amount, billing_amount_override, attendance_charges, total_present_days,
          total_absent_days, max_stay_days, extension_approved, extension_days,
          extension_reason, approved_by, approved_date, photo_data_url, photo_ref,
          photo_file_name, notes, created_by, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
          $21, $22, $23, $24, $25, $26, $27, $28, $29, $30,
          $31, $32, $33, $34, $35, $36, $37, $38, $39, $40,
          $41, $42, $43, $44, $45, $46, $47, $48, $49, $50,
          $51, $52, $53, $54, $55, $56, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        ) RETURNING *;
      `;

      const dob = new Date(body.dateOfBirth);

      if (body.exitDate != null && new Date(body.exitDate) < admissionDate) {
        throw httpError(400, 'Planned exit cannot precede admission');
      }

      const patientValues = [
        patientId,
        body.fullName || 'Unnamed Patient',
        body.searchKey || (body.fullName ? String(body.fullName).toLowerCase() : null),
        dob,
        body.age != null ? parseInt(body.age, 10) : null,
        body.gender || 'Unknown',
        body.contactNumber || '',
        body.emergencyContact || '',
        body.emergencyContactName || '',
        body.medicalCondition || 'None stated',
        body.allergies || null,
        body.bloodType || null,
        admissionDate,
        body.status || 'active',
        body.dischargeDate != null ? new Date(body.dischargeDate) : null,
        body.exitDate != null ? new Date(body.exitDate) : null,
        body.roomId || null,
        body.roomNumber || null,
        body.floor != null ? parseInt(body.floor, 10) : null,
        JSON.stringify(body.bedIds || []),
        JSON.stringify(body.bedLabels || []),
        body.lobby || null,
        body.address || null,
        body.registrationNumber || null,
        admissionDate,
        body.panCardNumber || null,
        body.aadhaarCardNumber || null,
        body.receiptNumber || null,
        body.modeOfPayment || null,
        body.utiNumber || null,
        body.paymentPending != null ? Boolean(body.paymentPending) : false,
        body.paymentStatus || 'Paid',
        body.totalPaidAmount || 0,
        body.currentDueAmount || 0,
        body.refundDueAmount || 0,
        body.totalRefundDueAmount || 0,
        body.totalRefundedAmount || 0,
        JSON.stringify(body.admissionBalances || {}),
        body.paymentDueDate != null ? new Date(body.paymentDueDate) : null,
        body.isAdvancePeriod != null ? Boolean(body.isAdvancePeriod) : true,
        body.advanceBilledAmount || 0,
        body.billingAmountOverride != null ? body.billingAmountOverride : null,
        body.attendanceCharges || 0,
        body.totalPresentDays || 0,
        body.totalAbsentDays || 0,
        body.maxStayDays || 60,
        body.extensionApproved != null ? Boolean(body.extensionApproved) : false,
        body.extensionDays || 0,
        body.extensionReason || null,
        body.approvedBy || null,
        body.approvedDate != null ? new Date(body.approvedDate) : null,
        body.photoDataUrl || null,
        body.photoRef || null,
        body.photoFileName || null,
        body.notes || null,
        user.id,
      ];

      const insertedPatient = await client.query<RawPatientRow>(insertPatientSql, patientValues);

      // Insert attendants if provided
      const attendants: RawAttendantRow[] = [];
      if (Array.isArray(body.attendants)) {
        for (let i = 0; i < body.attendants.length; i++) {
          const att = body.attendants[i];
          const attId = att.id && !provisionalAttendantId(att.id) ? att.id : attendantId(patientId, i);
          const attRes = await client.query<RawAttendantRow>(
            `INSERT INTO patient_attendants (
              id, patient_id, name, age, relation, aadhaar_number,
              mobile_number, is_emergency_contact, photo_ref, photo_data_url
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
            [
              attId,
              patientId,
              att.name || 'Unnamed Attendant',
              att.age ? String(att.age) : null,
              att.relation || null,
              att.aadhaarNumber || null,
              att.mobileNumber || null,
              Boolean(att.isEmergencyContact),
              att.photoRef || null,
              att.photoDataUrl || null,
            ]
          );
          attendants.push(attRes.rows[0]);
        }
      }

      // Create stays & allocate beds if requested
      const createdStayRows: RawStayRow[] = [];
      if (Array.isArray(body.stays)) {
        for (const stayItem of body.stays) {
          const stayRow = await insertStayWithClient(
            client,
            { ...stayItem, patientId, admissionDate: admissionDate.getTime() },
            user.id,
            body.attendants?.map((att: any, i: number) => ({ ...att, id: attendants[i].id }))
          );
          createdStayRows.push(stayRow);
        }
      }

      await adoptPendingPhotos(client, patientId);
      await client.query('COMMIT');
      const formattedPatient = formatPatient(insertedPatient.rows[0], attendants);
      if (createdStayRows.length > 0) {
        const formattedStays = createdStayRows.map(formatStay);
        return reply.status(201).send({
          ...formattedPatient,
          patient: formattedPatient,
          stays: formattedStays,
          stayIds: formattedStays.map(s => s.id),
        });
      }
      return reply.status(201).send(formattedPatient);
    } catch (err: unknown) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // ── POST /api/patients/register ─────────────────────────────────────────────
  // Atomic registration endpoint: inserts patient + attendants + initial
  // stays + bed allocations inside a single PostgreSQL
  // transaction. Handles retries idempotently without creating duplicate records.
  fastify.post('/patients/register', async (request, reply) => {
    const body = request.body as Record<string, any>;
    const admissionDate = registrationAdmission(body.registrationDate);
    const patientId = body.id || `p_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const user = request.user!;
    if (Array.isArray(body.payments) && body.payments.length) throw httpError(400, 'Record payments using the payments endpoint');

    const requestedStays: Record<string, any>[] = Array.isArray(body.stays) ? body.stays : [];
    const client = await getClient();
    try {
      await client.query('BEGIN');
      // A row lock cannot serialize two initial requests when the patient row
      // does not exist yet. Keep the same patient ID exclusive until commit.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`patient-registration:${patientId}`]);

      const existingPatientRes = await client.query<RawPatientRow>(
        'SELECT * FROM patients WHERE id = $1 FOR UPDATE',
        [patientId]
      );
      const existingStaysRes = await client.query<RawStayRow & { room_floor?: number | null }>(
        `SELECT s.*, r.floor AS room_floor
         FROM stays s
         LEFT JOIN rooms r ON r.id = s.room_id
         WHERE s.patient_id = $1 AND s.status = 'active'
         ORDER BY s.created_at, s.id
         FOR UPDATE OF s`,
        [patientId]
      );

      if (existingPatientRes.rows.length > 0) {
        const existing = existingPatientRes.rows[0];
        const fingerprint = existing.registration_fingerprint ?? registrationFingerprint(formatPatient(existing));
        if (registrationFingerprint(body) !== fingerprint) throw httpError(409, 'Patient ID already belongs to a different registration identity');
        // Compare the requested assignments as a multiset, consuming each
        // persisted stay once. Equal counts alone can hide a different bed or
        // stay, and a retry must never become an update of the patient's data.
        const unmatchedStays = [...existingStaysRes.rows];
        const matchesRegistration = requestedStays.length === unmatchedStays.length && requestedStays.every(requested => {
          const index = unmatchedStays.findIndex(existing =>
            (!requested.id || requested.id === existing.id) &&
            requested.roomId === existing.room_id &&
            (requested.bedId || null) === (existing.bed_id || null) &&
            (requested.admissionDate == null || toEpochMs(requested.admissionDate) === toEpochMs(existing.admission_date)) &&
            (requested.durationDays == null || requested.durationDays === existing.duration_days) &&
            (requested.cycleId == null || requested.cycleId === existing.cycle_id) &&
            (requested.status == null || requested.status === existing.status)
          );
          if (index < 0) return false;
          unmatchedStays.splice(index, 1);
          return true;
        });
        if (!matchesRegistration) throw httpError(409, 'Patient ID already exists with a different registration. Update admissions through the stay lifecycle.');

        const attRes = await client.query<RawAttendantRow>(
          'SELECT * FROM patient_attendants WHERE patient_id = $1',
          [patientId]
        );
        const paymentsRes = await client.query(
          'SELECT * FROM payments WHERE patient_id = $1 ORDER BY payment_date DESC',
          [patientId]
        );
        const existingProjection = await projectBilling(client, existingPatientRes.rows[0]);
        await adoptPendingPhotos(client, patientId);
        await client.query('COMMIT');
        const formattedPatient = formatPatient(
          existingProjection.patient,
          attRes.rows,
          paymentsRes.rows.map(p => formatPayment(p as any)),
          existingStaysRes.rows
        );
        const formattedStays = existingStaysRes.rows.map(formatStay);
        return reply.status(200).send({
          ...formattedPatient,
          patient: formattedPatient,
          stays: formattedStays,
          stayIds: formattedStays.map(s => s.id),
          idempotentRetry: true,
        });
      }

      // Resolve or allocate registration number inside the transaction
      let regNumber: string | null = body.registrationNumber ? String(body.registrationNumber).trim() : null;
      if (regNumber) {
        const dupReg = await client.query(
          'SELECT id FROM patients WHERE LOWER(registration_number) = LOWER($1) AND id <> $2',
          [regNumber, patientId]
        );
        if (dupReg.rowCount) {
          throw httpError(409, `Registration number "${regNumber}" is already assigned to another patient.`);
        }
      } else if (existingPatientRes.rows[0]?.registration_number) {
        regNumber = existingPatientRes.rows[0].registration_number;
      } else {
        const counterRes = await client.query<{ current_value: string }>(
          `WITH max_reg AS (
             SELECT COALESCE(MAX(CASE WHEN registration_number ~ '^[0-9]+$' THEN registration_number::bigint ELSE 0 END), 0) AS max_val
             FROM patients
           )
           INSERT INTO system_counters (counter_name, current_value, updated_at)
           SELECT 'registrationNumber', GREATEST(1, max_val + 1), CURRENT_TIMESTAMP FROM max_reg
           ON CONFLICT (counter_name) DO UPDATE SET
             current_value = GREATEST(system_counters.current_value, (SELECT max_val FROM max_reg)) + 1,
             updated_at = CURRENT_TIMESTAMP
           RETURNING current_value`
        );
        regNumber = String(counterRes.rows[0].current_value);
      }

      const dob = new Date(body.dateOfBirth);
      if (body.exitDate != null && new Date(body.exitDate) < admissionDate) {
        throw httpError(400, 'Planned exit cannot precede admission');
      }
      const hasStaysToCreate = requestedStays.length > 0;

      // When stays are provided, room/bed placement will be set authoritatively by insertStayWithClient.
      const initialRoomId = hasStaysToCreate ? null : (body.roomId || null);
      const initialRoomNumber = hasStaysToCreate ? null : (body.roomNumber || null);
      const initialFloor = hasStaysToCreate ? null : (body.floor != null ? parseInt(body.floor, 10) : null);
      const initialBedIds = hasStaysToCreate ? [] : (body.bedIds || []);
      const initialBedLabels = hasStaysToCreate ? [] : (body.bedLabels || []);
      const initialLobby = hasStaysToCreate ? null : (body.lobby || null);

      const insertPatientSql = `
        INSERT INTO patients (
          id, full_name, search_key, date_of_birth, age, gender,
          contact_number, emergency_contact, emergency_contact_name, medical_condition,
          allergies, blood_type, admission_date, status, discharge_date, exit_date,
          room_id, room_number, floor, bed_ids, bed_labels, lobby, address,
          registration_number, registration_date, pan_card_number, aadhaar_card_number,
          receipt_number, mode_of_payment, uti_number, payment_pending, payment_status,
          total_paid_amount, current_due_amount, refund_due_amount, total_refund_due_amount,
          total_refunded_amount, admission_balances, payment_due_date, is_advance_period,
          advance_billed_amount, billing_amount_override, attendance_charges, total_present_days,
          total_absent_days, max_stay_days, extension_approved, extension_days,
          extension_reason, approved_by, approved_date, photo_data_url, photo_ref,
          photo_file_name, notes, created_by, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
          $21, $22, $23, $24, $25, $26, $27, $28, $29, $30,
          $31, $32, $33, $34, $35, $36, $37, $38, $39, $40,
          $41, $42, $43, $44, $45, $46, $47, $48, $49, $50,
          $51, $52, $53, $54, $55, $56, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        ) RETURNING *;
      `;

      const patientValues = [
        patientId,
        body.fullName || 'Unnamed Patient',
        body.searchKey || (body.fullName ? String(body.fullName).toLowerCase() : null),
        dob,
        body.age != null ? parseInt(body.age, 10) : null,
        body.gender || 'Unknown',
        body.contactNumber || '',
        body.emergencyContact || '',
        body.emergencyContactName || '',
        body.medicalCondition || 'None stated',
        body.allergies || null,
        body.bloodType || null,
        admissionDate,
        body.status || 'active',
        body.dischargeDate != null ? new Date(body.dischargeDate) : null,
        body.exitDate != null ? new Date(body.exitDate) : null,
        initialRoomId,
        initialRoomNumber,
        initialFloor,
        JSON.stringify(initialBedIds),
        JSON.stringify(initialBedLabels),
        initialLobby,
        body.address || null,
        regNumber,
        admissionDate,
        body.panCardNumber || null,
        body.aadhaarCardNumber || null,
        body.receiptNumber || null,
        body.modeOfPayment || null,
        body.utiNumber || null,
        body.paymentPending != null ? Boolean(body.paymentPending) : false,
        body.paymentStatus || 'Paid',
        body.totalPaidAmount || 0,
        body.currentDueAmount || 0,
        body.refundDueAmount || 0,
        body.totalRefundDueAmount || 0,
        body.totalRefundedAmount || 0,
        JSON.stringify(body.admissionBalances || {}),
        body.paymentDueDate != null ? new Date(body.paymentDueDate) : null,
        body.isAdvancePeriod != null ? Boolean(body.isAdvancePeriod) : true,
        body.advanceBilledAmount || 0,
        body.billingAmountOverride != null ? body.billingAmountOverride : null,
        body.attendanceCharges || 0,
        body.totalPresentDays || 0,
        body.totalAbsentDays || 0,
        body.maxStayDays || 60,
        body.extensionApproved != null ? Boolean(body.extensionApproved) : false,
        body.extensionDays || 0,
        body.extensionReason || null,
        body.approvedBy || null,
        body.approvedDate != null ? new Date(body.approvedDate) : null,
        body.photoDataUrl || null,
        body.photoRef || null,
        body.photoFileName || null,
        body.notes || null,
        user.id,
      ];

      await client.query<RawPatientRow>(insertPatientSql, patientValues);

      // Insert attendants only for this new registration in the same transaction.
      const attendants: RawAttendantRow[] = [];
      if (Array.isArray(body.attendants)) {
        for (let i = 0; i < body.attendants.length; i++) {
          const att = body.attendants[i];
          const attId = att.id && !provisionalAttendantId(att.id) ? att.id : attendantId(patientId, i);
          const attRes = await client.query<RawAttendantRow>(
            `INSERT INTO patient_attendants (
              id, patient_id, name, age, relation, aadhaar_number,
              mobile_number, is_emergency_contact, photo_ref, photo_data_url
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
            [
              attId,
              patientId,
              att.name || 'Unnamed Attendant',
              att.age ? String(att.age) : null,
              att.relation || null,
              att.aadhaarNumber || null,
              att.mobileNumber || null,
              Boolean(att.isEmergencyContact),
              att.photoRef || null,
              att.photoDataUrl || null,
            ]
          );
          attendants.push(attRes.rows[0]);
        }
      }

      await client.query('UPDATE patients SET registration_fingerprint=$2 WHERE id=$1', [patientId, registrationFingerprint(body)]);
      await client.query('SELECT id FROM rooms WHERE id=ANY($1::varchar[]) ORDER BY id FOR UPDATE', [requestedStays.map(s => s.roomId)]);
      // Create stays & allocate beds atomically in the same transaction
      const createdStayRows: RawStayRow[] = [];
      for (const stayItem of requestedStays) {
        const stayRow = await insertStayWithClient(
          client,
          { ...stayItem, patientId, admissionDate: admissionDate.getTime() },
          user.id,
          body.attendants?.map((att: any, i: number) => ({ ...att, id: attendants[i].id }))
        );
        createdStayRows.push(stayRow);
      }

      // Legacy clients may still send initialAttendance. Deliberately ignore it:
      // registration and planned stay dates are never actual attendance.

      const finalPatientRes = await client.query<RawPatientRow>(
        'SELECT * FROM patients WHERE id = $1',
        [patientId]
      );

      const projection = await projectBilling(client, finalPatientRes.rows[0]);
      if (createdStayRows.length) await persistBilling(client, projection);
      await adoptPendingPhotos(client, patientId);
      await client.query('COMMIT');
      const activePlacementStays = (await client.query<ActivePlacementStay>(
        `SELECT s.id, s.room_id, s.room_number, s.room_type, s.bed_id, s.bed_label, s.status, s.created_at,
                r.floor AS room_floor
         FROM stays s
         LEFT JOIN rooms r ON r.id = s.room_id
         WHERE s.patient_id = $1 AND s.status = 'active'
         ORDER BY s.created_at, s.id`,
        [patientId]
      )).rows;
      const formattedPatient = formatPatient(projection?.patient ?? finalPatientRes.rows[0], attendants, [], activePlacementStays);
      const formattedStays = (projection?.stays ?? createdStayRows).map(formatStay);
      return reply.status(201).send({
        ...formattedPatient,
        patient: formattedPatient,
        stays: formattedStays,
        stayIds: formattedStays.map(s => s.id),
      });
    } catch (err: unknown) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // A transfer is one admission mutation: destination conflicts roll back the
  // old stay closures, bed release and patient placement together.
  fastify.post('/patients/:id/transfer', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as Record<string, any>;
    const fingerprint = createHash('sha256').update(JSON.stringify([
      id, [...body.expectedStayIds].sort(), body.roomId, body.bedId ?? null,
      toEpochMs(body.shiftedAt), toEpochMs(body.exitDate),
    ])).digest('hex');
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const patient = (await client.query<RawPatientRow>('SELECT * FROM patients WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!patient) throw httpError(409, 'Patient no longer exists');
      const previous = (await client.query<RawStayRow>('SELECT * FROM stays WHERE id=$1', [body.requestId])).rows[0];
      if (previous && (previous.patient_id !== id || previous.patient_snapshot?.transferFingerprint !== fingerprint)) {
        throw httpError(409, 'Transfer request ID already used differently');
      }
      if (!previous) {
        const active = (await client.query<RawStayRow>("SELECT * FROM stays WHERE patient_id=$1 AND status='active' ORDER BY id", [id])).rows;
        if (patient.status === 'discharged' || JSON.stringify(active.map(s => s.id)) !== JSON.stringify([...body.expectedStayIds].sort())) {
          throw httpError(409, 'Patient placement changed; refresh before transferring');
        }
        if (new Date(body.shiftedAt) < new Date(patient.admission_date) || active.some(s => new Date(body.shiftedAt) < new Date(s.admission_date))) throw httpError(400, 'Transfer cannot precede the current placement');
        const roomIds = [...new Set([...active.map(s => s.room_id), body.roomId])].sort();
        await client.query('SELECT id FROM rooms WHERE id=ANY($1::varchar[]) ORDER BY id FOR UPDATE', [roomIds]);
        await client.query("UPDATE stays SET status='completed',completed_at=$2,updated_at=CURRENT_TIMESTAMP WHERE patient_id=$1 AND status='active'", [id, new Date(body.shiftedAt)]);
        await client.query("UPDATE room_beds SET status='available',current_patient_id=NULL,current_stay_id=NULL,updated_at=CURRENT_TIMESTAMP WHERE current_stay_id=ANY($1::varchar[])", [body.expectedStayIds]);
        const attendants = (await client.query<RawAttendantRow>('SELECT * FROM patient_attendants WHERE patient_id=$1 ORDER BY id', [id])).rows;
        await insertStayWithClient(client, {
          id: body.requestId, patientId: id, roomId: body.roomId, roomType: body.roomType,
          roomNumber: body.roomNumber, bedId: body.bedId, admissionDate: body.shiftedAt,
          durationDays: 7, cycleId: String(toEpochMs(patient.admission_date)),
          attendantCount: attendants.length,
          attendantLabels: attendants.map(a => a.relation ? `${a.name} (${a.relation})` : a.name),
          patientSnapshot: { transferFingerprint: fingerprint, registrationNumber: patient.registration_number,
            admissionDate: toEpochMs(patient.admission_date), photoRef: patient.photo_ref,
            attendants: attendants.map(a => ({ id: a.id, name: a.name, relation: a.relation })) },
          notes: 'Room transfer',
        }, request.user!.id);
        await client.query('UPDATE patients SET exit_date=$2,billing_amount_override=NULL WHERE id=$1', [id, body.exitDate === undefined ? patient.exit_date : body.exitDate == null ? null : new Date(body.exitDate)]);
        for (const roomId of roomIds) await refreshRoomOccupancy(client, roomId);
      }
      const finalPatient = (await client.query<RawPatientRow>('SELECT * FROM patients WHERE id=$1', [id])).rows[0];
      const calculated = await projectBilling(client, finalPatient, { ignoreCheckout: true });
      const projection = previous ? calculated : await persistBilling(client, calculated);
      const attendants = (await client.query<RawAttendantRow>('SELECT * FROM patient_attendants WHERE patient_id=$1', [id])).rows;
      const payments = (await client.query('SELECT * FROM payments WHERE patient_id=$1 ORDER BY payment_date DESC', [id])).rows;
      await client.query('COMMIT');
      const activePlacementStays = (await client.query<ActivePlacementStay>(
        `SELECT s.id, s.room_id, s.room_number, s.room_type, s.bed_id, s.bed_label, s.status, s.created_at,
                r.floor AS room_floor
         FROM stays s
         LEFT JOIN rooms r ON r.id = s.room_id
         WHERE s.patient_id = $1 AND s.status = 'active'
         ORDER BY s.created_at, s.id`,
        [id]
      )).rows;
      return reply.send({ patient: formatPatient(projection.patient, attendants, payments.map(p => formatPayment(p as any)), activePlacementStays), stays: projection.stays.map(formatStay) });
    } catch (err) { await client.query('ROLLBACK'); throw err; }
    finally { client.release(); }
  });

  // One request owns the admission cycle, placement and initial projection.
  // Its stay ID and immutable fingerprint remain the retry identity even after
  // this admission is subsequently discharged or transferred.
  fastify.post('/patients/:id/rejoin', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as Record<string, any>;
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const patient = (await client.query<RawPatientRow>('SELECT * FROM patients WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!patient) throw httpError(404, 'Patient not found');
      const previous = (await client.query<RawStayRow>('SELECT * FROM stays WHERE id=$1', [body.requestId])).rows[0];
      if (!previous && (patient.status !== 'discharged' || (await client.query("SELECT id FROM stays WHERE patient_id=$1 AND status='active'", [id])).rowCount)) {
        throw httpError(400, 'Rejoin requires a discharged patient without an active stay; update the registration date to on or after the previous discharge');
      }
      let registration = previous?.admission_date ?? patient.registration_date;
      const requestedRegistration = body.registrationDate == null ? new Date(NaN) : new Date(body.registrationDate);
      if (!previous) {
        const discharge = patient.discharge_date == null ? -Infinity : new Date(patient.discharge_date).getTime();
        const previousRegistrationDate = patient.registration_date;
        let advanced = false;
        if (Number.isFinite(requestedRegistration.getTime()) && requestedRegistration.getTime() >= discharge) {
          registration = requestedRegistration;
        } else if (!((toEpochMs(patient.registration_date) ?? NaN) >= discharge)) {
          registration = new Date();
          advanced = true;
        }
        if (toEpochMs(registration) !== toEpochMs(patient.registration_date)) {
          await client.query('UPDATE patients SET registration_date=$2 WHERE id=$1', [id, registration]);
          patient.registration_date = registration;
        }
        if (advanced) {
          fastify.log.info({ event: 'rejoin_registration_advanced', patientId: id, previousRegistrationDate,
            newRegistrationDate: registration, dischargeDate: patient.discharge_date });
        }
      } else if (Number.isFinite(requestedRegistration.getTime()) && requestedRegistration >= new Date(previous.admission_date)) {
        registration = requestedRegistration;
      }
      const fingerprint = createHash('sha256').update(JSON.stringify([id, toEpochMs(registration), toEpochMs(body.exitDate), body.exitDateUnconfirmed, body.roomId, body.bedId ?? null, body.durationDays ?? null])).digest('hex');
      if (previous && (previous.patient_id !== id || previous.patient_snapshot?.rejoinFingerprint !== fingerprint)) throw httpError(409, 'Rejoin request ID already used differently');
      if (!previous) {
        const admission = registrationAdmission(registration);
        if (body.exitDate != null && new Date(body.exitDate) < admission) throw httpError(400, 'Planned exit cannot precede admission');
        const duration = body.exitDate == null ? 7 : Math.max(1, Math.round((Date.parse(nextDay(dayKey(body.exitDate))) - Date.parse(dayKey(admission))) / 86400000));
        // Preserve old balances/receipts. Clear only the new cycle's summaries.
        await client.query("UPDATE patients SET admission_date=$2,status='active',discharge_date=NULL,exit_date=$3,room_id=NULL,room_number=NULL,floor=NULL,lobby=NULL,bed_ids='[]',bed_labels='[]',billing_amount_override=NULL,advance_billed_amount=0,attendance_charges=0,total_present_days=0,total_absent_days=0,extension_days=0,extension_approved=false,extension_reason=NULL,approved_by=NULL,approved_date=NULL WHERE id=$1", [id, admission, body.exitDate == null ? null : new Date(body.exitDate)]);
        const attendants = (await client.query<RawAttendantRow>('SELECT * FROM patient_attendants WHERE patient_id=$1 ORDER BY id', [id])).rows;
        await insertStayWithClient(client, { id: body.requestId, patientId: id, roomId: body.roomId, roomNumber: body.roomNumber, roomType: body.roomType, bedId: body.bedId,
          admissionDate: admission.getTime(), durationDays: duration, expectedDischargeDate: admission.getTime() + duration * 86400000, cycleId: String(admission.getTime()), attendantCount: attendants.length,
          attendantLabels: attendants.map(a => a.name), patientSnapshot: { rejoinFingerprint: fingerprint, admissionDate: admission.getTime(), plannedExitConfirmed: !body.exitDateUnconfirmed, registrationNumber: patient.registration_number, attendants: attendants.map(a => ({id:a.id,name:a.name,relation:a.relation})) }, notes: body.exitDateUnconfirmed ? 'Rejoined; planned exit unconfirmed' : 'Rejoined; planned exit confirmed' }, request.user!.id);
        const current = (await client.query('SELECT * FROM patients WHERE id=$1', [id])).rows[0];
        await persistBilling(client, await projectBilling(client, current));
      }
      const current = (await client.query('SELECT * FROM patients WHERE id=$1', [id])).rows[0];
      const attendants = (await client.query<RawAttendantRow>('SELECT * FROM patient_attendants WHERE patient_id=$1', [id])).rows;
      const receipts = (await client.query('SELECT * FROM payments WHERE patient_id=$1 ORDER BY payment_date,id', [id])).rows;
      const stays = (await client.query<RawStayRow & { room_floor?: number | null }>(
        `SELECT s.*, r.floor AS room_floor
         FROM stays s
         LEFT JOIN rooms r ON r.id = s.room_id
         WHERE s.patient_id = $1
         ORDER BY s.admission_date, s.id`,
        [id]
      )).rows;
      await client.query('COMMIT');
      return reply.status(previous ? 200 : 201).send({ patient: formatPatient(current, attendants, receipts.map(formatPayment), stays), stays: stays.map(formatStay), idempotentRetry: Boolean(previous) });
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  });

  // ── PUT /api/patients/:id ───────────────────────────────────────────────────
  fastify.put('/patients/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    let body = request.body as Record<string, any>;

    const client = await getClient();
    try {
      await client.query('BEGIN');

      const existing = await client.query<RawPatientRow>('SELECT * FROM patients WHERE id = $1 FOR UPDATE', [id]);
      if (existing.rows.length === 0) {
        await client.query('ROLLBACK');
        return reply.status(404).send({ error: 'NotFound', message: `Patient '${id}' not found` });
      }

      const expectedEditVersion = body.expectedEditVersion ?? body.editVersion;
      if (expectedEditVersion != null && expectedEditVersion !== existing.rows[0].edit_version) throw httpError(409, 'Patient version mismatch');
      const financialFields = ['totalPaidAmount', 'currentDueAmount', 'refundDueAmount', 'totalRefundDueAmount', 'totalRefundedAmount', 'admissionBalances', 'stayBillingUpdates', 'advanceBilledAmount', 'attendanceCharges', 'billingAmountOverride', 'totalPresentDays', 'totalAbsentDays'];
      for (const key of financialFields) delete body[key];
      const activeStays = await client.query<ActivePlacementStay>(
        `SELECT s.id, s.room_id, s.room_number, s.room_type, s.bed_id, s.bed_label, s.status, s.created_at,
                r.floor AS room_floor
         FROM stays s
         LEFT JOIN rooms r ON r.id = s.room_id
         WHERE s.patient_id = $1 AND s.status = 'active'
         ORDER BY s.created_at, s.id`,
        [id]
      );
      const before = formatPatient(existing.rows[0], [], [], activeStays.rows);
      if (body.status != null && body.status !== before.status && (body.status === 'discharged' || before.status === 'discharged')) throw httpError(409, 'Use the discharge or rejoin workflow for lifecycle changes');
      if (activeStays.rowCount && ['roomId', 'roomNumber', 'floor', 'bedIds', 'bedLabels'].some(key => Object.hasOwn(body, key) && JSON.stringify(body[key]) !== JSON.stringify(before[key as keyof typeof before]))) throw httpError(409, 'Change active assignments through the stay lifecycle');
      if (body.status === 'discharged' && activeStays.rowCount) {
        throw httpError(409, 'Complete active stays before discharging the patient');
      }

      if (body.registrationNumber != null) {
        const regNumber = String(body.registrationNumber).trim();
        if (regNumber.length > 0 && regNumber.toLowerCase() !== (existing.rows[0].registration_number || '').toLowerCase()) {
          const dupReg = await client.query(
            'SELECT id FROM patients WHERE LOWER(registration_number) = LOWER($1) AND id <> $2',
            [regNumber, id]
          );
          if (dupReg.rowCount) {
            throw httpError(409, `Registration number "${regNumber}" is already assigned to another patient.`);
          }
        }
      }

      // PUT historically acts as a partial update. Preserve omitted optional fields.
      const rawRegistrationEpoch = toEpochMs(body.registrationDate);
      const registrationChanged = Object.hasOwn(body, 'registrationDate') && Number.isFinite(rawRegistrationEpoch) &&
        rawRegistrationEpoch !== toEpochMs(existing.rows[0].registration_date);
      body = { ...formatPatient(existing.rows[0], [], [], activeStays.rows), ...body };
      body.admissionDate = registrationChanged ? registrationAdmission(body.registrationDate).getTime() : existing.rows[0].admission_date;
      if ((request.body as Record<string, unknown>).fullName && !Object.hasOwn(request.body as object, 'searchKey')) body.searchKey = String(body.fullName).toLowerCase();

      const updateSql = `
        UPDATE patients SET
          full_name = COALESCE($2, full_name),
          search_key = COALESCE($3, search_key),
          age = COALESCE($4, age),
          gender = COALESCE($5, gender),
          contact_number = COALESCE($6, contact_number),
          emergency_contact = COALESCE($7, emergency_contact),
          emergency_contact_name = COALESCE($8, emergency_contact_name),
          medical_condition = COALESCE($9, medical_condition),
          allergies = $10,
          blood_type = $11,
          status = COALESCE($12, status),
          discharge_date = $13,
          exit_date = $14,
          room_id = $15,
          room_number = $16,
          floor = $17,
          bed_ids = COALESCE($18, bed_ids),
          bed_labels = COALESCE($19, bed_labels),
          lobby = $20,
          address = $21,
          registration_number = COALESCE($22, registration_number),
          registration_date = $23,
          pan_card_number = $24,
          aadhaar_card_number = $25,
          receipt_number = $26,
          mode_of_payment = $27,
          uti_number = $28,
          payment_pending = COALESCE($29, payment_pending),
          payment_status = COALESCE($30, payment_status),
          total_paid_amount = COALESCE($31, total_paid_amount),
          current_due_amount = COALESCE($32, current_due_amount),
          refund_due_amount = COALESCE($33, refund_due_amount),
          total_refund_due_amount = COALESCE($34, total_refund_due_amount),
          total_refunded_amount = COALESCE($35, total_refunded_amount),
          admission_balances = COALESCE($36, admission_balances),
          payment_due_date = $37,
          is_advance_period = COALESCE($38, is_advance_period),
          advance_billed_amount = COALESCE($39, advance_billed_amount),
          billing_amount_override = $40,
          attendance_charges = COALESCE($41, attendance_charges),
          total_present_days = COALESCE($42, total_present_days),
          total_absent_days = COALESCE($43, total_absent_days),
          max_stay_days = COALESCE($44, max_stay_days),
          extension_approved = COALESCE($45, extension_approved),
          extension_days = COALESCE($46, extension_days),
          extension_reason = $47,
          approved_by = $48,
          approved_date = $49,
          photo_data_url = $50,
          photo_ref = $51,
          photo_file_name = $52,
          notes = $53,
          date_of_birth = COALESCE($54, date_of_birth),
          admission_date = COALESCE($55, admission_date),
          version = version + 1,
          edit_version = edit_version + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING *;
      `;

      const updateValues = [
        id,
        body.fullName || null,
        body.searchKey || (body.fullName ? String(body.fullName).toLowerCase() : null),
        body.age != null ? parseInt(body.age, 10) : null,
        body.gender || null,
        body.contactNumber || null,
        body.emergencyContact || null,
        body.emergencyContactName || null,
        body.medicalCondition || null,
        body.allergies || null,
        body.bloodType || null,
        body.status || null,
        body.dischargeDate != null ? new Date(body.dischargeDate) : null,
        body.exitDate != null ? new Date(body.exitDate) : null,
        body.roomId || null,
        body.roomNumber || null,
        body.floor != null ? parseInt(body.floor, 10) : null,
        body.bedIds ? JSON.stringify(body.bedIds) : null,
        body.bedLabels ? JSON.stringify(body.bedLabels) : null,
        body.lobby || null,
        body.address || null,
        body.registrationNumber || null,
        body.registrationDate != null ? new Date(body.registrationDate) : null,
        body.panCardNumber || null,
        body.aadhaarCardNumber || null,
        body.receiptNumber || null,
        body.modeOfPayment || null,
        body.utiNumber || null,
        body.paymentPending != null ? Boolean(body.paymentPending) : null,
        body.paymentStatus || null,
        body.totalPaidAmount != null ? body.totalPaidAmount : null,
        body.currentDueAmount != null ? body.currentDueAmount : null,
        body.refundDueAmount != null ? body.refundDueAmount : null,
        body.totalRefundDueAmount != null ? body.totalRefundDueAmount : null,
        body.totalRefundedAmount != null ? body.totalRefundedAmount : null,
        body.admissionBalances ? JSON.stringify(body.admissionBalances) : null,
        body.paymentDueDate != null ? new Date(body.paymentDueDate) : null,
        body.isAdvancePeriod != null ? Boolean(body.isAdvancePeriod) : null,
        body.advanceBilledAmount != null ? body.advanceBilledAmount : null,
        body.billingAmountOverride != null ? body.billingAmountOverride : null,
        body.attendanceCharges != null ? body.attendanceCharges : null,
        body.totalPresentDays != null ? parseInt(body.totalPresentDays, 10) : null,
        body.totalAbsentDays != null ? parseInt(body.totalAbsentDays, 10) : null,
        body.maxStayDays != null ? parseInt(body.maxStayDays, 10) : null,
        body.extensionApproved != null ? Boolean(body.extensionApproved) : null,
        body.extensionDays != null ? parseInt(body.extensionDays, 10) : null,
        body.extensionReason || null,
        body.approvedBy || null,
        body.approvedDate != null ? new Date(body.approvedDate) : null,
        body.photoDataUrl || null,
        body.photoRef || null,
        body.photoFileName || null,
        body.notes || null,
        body.dateOfBirth != null ? new Date(body.dateOfBirth) : null,
        registrationChanged ? new Date(body.admissionDate) : existing.rows[0].admission_date,
      ];

      const updatedPatient = await client.query<RawPatientRow>(updateSql, updateValues);

      // Preserve identities/creation dates and synchronize the active admission
      // in this transaction, rather than relying on a later Firebase-style patch.
      let attendants: RawAttendantRow[] = [];
      if (Array.isArray((request.body as Record<string, unknown>).attendants)) {
        const rooms = (await client.query('SELECT * FROM rooms WHERE id=ANY($1::varchar[]) ORDER BY id FOR UPDATE',
          [[...new Set(activeStays.rows.map(s => s.room_id))]])).rows;
        const previous = (await client.query<RawAttendantRow>('SELECT * FROM patient_attendants WHERE patient_id=$1', [id])).rows;
        // Before a registration correction, the locked patient's original
        // cycle still owns its placements. A NULL cycle_id is not a wildcard.
        const currentCycle = String(new Date(existing.rows[0].admission_date).getTime());
        const currentStays = (await client.query("SELECT * FROM stays WHERE patient_id=$1 AND status='active' ORDER BY id FOR UPDATE", [id])).rows
          .filter(stay => stayCycle(stay, existing.rows[0]) === currentCycle);
        const aliases = attendantAliasMap(previous, currentStays.flatMap(stay => stay.patient_snapshot?.attendants ?? []));
        const explicitIds = body.attendants.flatMap((att: any) => att.id == null ? [] : [att.id]);
        if (new Set(explicitIds).size !== explicitIds.length) throw httpError(400, 'Duplicate attendant identity');
        const retained = new Map<string, RawAttendantRow>();
        const resolvedAttendants = body.attendants.flatMap((att: any) => {
          const alias = aliases.get(att.id);
          if (alias && previous.some(row => row.id === alias)) return [{...att, id: alias}];
          if (att.id && !provisionalAttendantId(att.id)) return [att];
          const matched = matchingRosterRow(att, previous);
          if (matched) return [{...att, id: matched.id}];
          const ambiguous = ambiguousRosterRows(att, previous);
          if (!ambiguous.length) return [{...att, id: newAttendantRosterId()}];
          for (const row of ambiguous) retained.set(row.id, row);
          request.log.warn({ event: 'attendant_roster_identity_unresolved', patientId: id,
            rosterIds: ambiguous.map(row => row.id) }, 'Attendant roster association left for review');
          return [];
        });
        const submittedById = new Map<string, any>();
        for (const att of resolvedAttendants) submittedById.set(att.id, { ...submittedById.get(att.id), ...att });
        const submitted = [...submittedById.values()];
        const ids = new Set(submittedById.keys());
        for (const attendantId of ids) retained.delete(attendantId);
        for (const attendantId of retained.keys()) ids.add(attendantId);
        const foreign = await client.query('SELECT id FROM patient_attendants WHERE id=ANY($1::varchar[]) AND patient_id<>$2', [[...ids], id]);
        if (foreign.rowCount) throw httpError(409, 'Attendant belongs to another patient');
        const removed = await client.query<{ id: string }>(
          'DELETE FROM patient_attendants WHERE patient_id=$1 AND NOT (id=ANY($2::varchar[])) RETURNING id', [id, [...ids]]);
        const endRemoved = new Set(removed.rows.map(row => row.id));
        attendants.push(...retained.values());
        for (const att of submitted) {
          const attRes = await client.query<RawAttendantRow>(
            `INSERT INTO patient_attendants (
              id, patient_id, name, age, relation, aadhaar_number,
              mobile_number, is_emergency_contact, photo_ref, photo_data_url
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,age=EXCLUDED.age,relation=EXCLUDED.relation,
              aadhaar_number=EXCLUDED.aadhaar_number,mobile_number=EXCLUDED.mobile_number,
              is_emergency_contact=EXCLUDED.is_emergency_contact,photo_ref=EXCLUDED.photo_ref,photo_data_url=EXCLUDED.photo_data_url
            WHERE patient_attendants.patient_id=EXCLUDED.patient_id
            RETURNING *`,
            [
              att.id,
              id,
              att.name || 'Unnamed Attendant',
              att.age ? String(att.age) : null,
              att.relation || null,
              att.aadhaarNumber || null,
              att.mobileNumber || null,
              Boolean(att.isEmergencyContact),
              att.photoRef || null,
              att.photoDataUrl || null,
            ]
          );
          if (!attRes.rowCount) throw httpError(409, 'Attendant belongs to another patient');
          attendants.push(attRes.rows[0]);
        }
        const countedRooms = new Set<string>();
        for (const stay of currentStays) {
          const saved = stay.patient_snapshot?.attendants;
          const prior = Array.isArray(saved) ? saved : previous;
          const resolved = prior.map((person: any) => {
            const row = matchingRosterRow(person, previous);
            return person.id == null && row ? { ...person, id: row.id } : person;
          });
          const snapshot = await prepareStaySnapshot(client, {
            ...stay.patient_snapshot, attendants: [...submitted, ...retained.values()].map((att: any) =>
              retained.has(att.id) ? { id: att.id, name: att.name } : att),
          }, {
            patientId: id, admission: updatedPatient.rows[0].admission_date,
            previousAdmission: existing.rows[0].admission_date, previous: resolved, endRemoved,
            registrationEdit: registrationChanged,
          });
          await client.query(`UPDATE stays SET patient_snapshot=$2::jsonb,
            attendant_count=$3,attendant_labels=$4::jsonb,updated_at=CURRENT_TIMESTAMP WHERE id=$1`,
            [stay.id, JSON.stringify(snapshot), countedRooms.has(stay.room_id) ? 0 : attendants.length, JSON.stringify(attendants.map(a => a.relation ? `${a.name} (${a.relation})` : a.name))]);
          countedRooms.add(stay.room_id);
        }
        for (const room of rooms) await refreshRoomOccupancy(client, room.id);
      } else {
        const attRes = await client.query<RawAttendantRow>(
          'SELECT * FROM patient_attendants WHERE patient_id = $1',
          [id]
        );
        attendants = attRes.rows;
      }

      const newestAnchor = (await client.query(`SELECT cycle_id FROM stays WHERE patient_id=$1
        AND cycle_id=trunc(extract(epoch FROM admission_date)*1000)::bigint::text
        ORDER BY admission_date DESC,created_at DESC,id DESC LIMIT 1`, [id])).rows[0];
      if (registrationChanged || newestAnchor && newestAnchor.cycle_id !== String(new Date(updatedPatient.rows[0].admission_date).getTime())) {
        const priorCycle = registrationChanged ? String(new Date(existing.rows[0].admission_date).getTime()) : undefined;
        const convergence = await convergeAdmissionCycle(client, id, fastify.log, priorCycle);
        if (convergence.outcome === 'skipped' && registrationChanged) {
          let blocker: string;
          if (convergence.reason === 'target_cycle_exists') {
            const target = convergence.target!;
            const occupants = [target.stay ? 'a stay' : '', target.payments ? `${target.payments} payments` : '',
              target.balance ? `a balance of ₹${target.amount} on that cycle` : ''].filter(Boolean);
            blocker = `the target cycle is occupied by ${occupants.join(' and ')}`;
          } else if (convergence.reason === 'source_cycle_finalized') {
            blocker = "this patient's current admission cycle is finalized (settled); correct it through the manual settlement path";
          } else if (convergence.reason === 'immutable_billing_corrections') {
            blocker = 'the current cycle has immutable billing corrections';
          } else {
            blocker = 'stay or payment cycle ownership is unresolved';
          }
          throw httpError(409, `Registration date cannot be applied: ${blocker}`);
        }
        if (convergence.outcome === 'converged') {
          updatedPatient.rows[0] = (await client.query<RawPatientRow>('SELECT * FROM patients WHERE id=$1', [id])).rows[0];
        }
      }

      const payments = await client.query('SELECT * FROM payments WHERE patient_id=$1 ORDER BY payment_date DESC', [id]);
      let responsePatient = updatedPatient.rows[0];
      if (Array.isArray((request.body as any).attendants) && activeStays.rowCount && responsePatient.status !== 'discharged') {
        const projection = await projectBilling(client, responsePatient);
        await persistBilling(client, projection);
        responsePatient = projection.patient;
      }
      const activePlacementStays = (await client.query<ActivePlacementStay>(
        `SELECT s.id, s.room_id, s.room_number, s.room_type, s.bed_id, s.bed_label, s.status, s.created_at,
                r.floor AS room_floor
         FROM stays s
         LEFT JOIN rooms r ON r.id = s.room_id
         WHERE s.patient_id = $1 AND s.status = 'active'
         ORDER BY s.created_at, s.id`,
        [id]
      )).rows;
      await client.query('COMMIT');
      return reply.send(formatPatient(responsePatient, attendants, payments.rows.map(payment => formatPayment(payment as any)), activePlacementStays));
    } catch (err: unknown) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // ── DELETE /api/patients/:id ────────────────────────────────────────────────
  fastify.delete(
    '/patients/:id',
    { preHandler: [requireRoles(['admin'])] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const client = await getClient();
      try {
        await client.query('BEGIN');

        // 1. Verify patient exists with row-level lock
        const check = await client.query('SELECT id FROM patients WHERE id = $1 FOR UPDATE', [id]);
        if (check.rows.length === 0) {
          await client.query('ROLLBACK');
          return reply.status(404).send({ error: 'NotFound', message: `Patient '${id}' not found` });
        }

        // 2. Identify all affected rooms
        const affectedRooms = await client.query<{ room_id: string }>(
          `SELECT DISTINCT room_id FROM (
             SELECT room_id FROM patients WHERE id = $1 AND room_id IS NOT NULL
             UNION
             SELECT room_id FROM stays WHERE patient_id = $1 AND room_id IS NOT NULL
             UNION
             SELECT room_id FROM room_beds WHERE (current_patient_id = $1 OR current_stay_id IN (SELECT id FROM stays WHERE patient_id = $1)) AND room_id IS NOT NULL
           ) r`,
          [id]
        );

        await client.query('SELECT id FROM rooms WHERE id=ANY($1::varchar[]) ORDER BY id FOR UPDATE', [affectedRooms.rows.map(r => r.room_id)]);
        // 3. Clear bed assignments for this patient and all their stays
        await client.query(
          `UPDATE room_beds
           SET status = 'available',
               current_patient_id = NULL,
               current_stay_id = NULL,
               updated_at = CURRENT_TIMESTAMP
           WHERE current_patient_id = $1
              OR current_stay_id IN (SELECT id FROM stays WHERE patient_id = $1)`,
          [id]
        );

        // 4. Detach patient from any sponsorships
        await client.query(
          'UPDATE sponsorships SET patient_id = NULL WHERE patient_id = $1',
          [id]
        );

        // 5. Delete dependent records exclusively belonging to this patient
        await client.query('DELETE FROM attendance_records WHERE patient_id = $1', [id]);
        await client.query('DELETE FROM patient_attendants WHERE patient_id = $1', [id]);
        await client.query('DELETE FROM payments WHERE patient_id = $1', [id]);
        await client.query('DELETE FROM patient_photos WHERE patient_id = $1', [id]);
        await client.query('DELETE FROM stays WHERE patient_id = $1', [id]);

        // 6. Delete the patient record
        const res = await client.query('DELETE FROM patients WHERE id = $1 RETURNING id', [id]);
        if (res.rows.length === 0) {
          await client.query('ROLLBACK');
          return reply.status(404).send({ error: 'NotFound', message: `Patient '${id}' not found` });
        }

        // 7. Refresh occupancy for all affected rooms
        for (const r of affectedRooms.rows) {
          if (r.room_id) await refreshRoomOccupancy(client, r.room_id);
        }

        await client.query('COMMIT');
        return reply.send({ success: true, deletedId: id });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
  );
}
