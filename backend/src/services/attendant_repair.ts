import { getClient, query } from '../db/index.js';
import { calendarDate, episodeAdmissions, matchingRosterRow, rosterAtAdmission, snapshotCycle } from './attendant_roster.js';
import type { EpisodeStay } from './attendant_roster.js';

// Hard exclusion from the attendant-stamp repair request (Surendra, Reg 5157).
const DO_NOT_REPAIR = ['-Ozqd9YQ5zcYTreXw0A0'];
const INTERVAL_MS = 60 * 60 * 1000;
type RepairLogger = Record<'info' | 'warn' | 'error', (data: any, message: string) => void>;
type Evidence = { stayId: string; cycleId: string | null; attendantId: string | null; attendantName: string; from: string; to: string };

function isStamped(person: any, admission: string): boolean {
  return calendarDate(person?.startDate) && person.startDate > admission;
}

function presentIdentities(payload: any): string[] {
  if (payload?.attendantId || payload?.attendantName) {
    return payload.status === 'Present' ? [payload.attendantId ?? payload.attendantName] : [];
  }
  return Object.entries<any>(payload ?? {}).flatMap(([key, mark]) =>
    mark === 'Present' || mark?.status === 'Present' ? [mark?.attendantId ?? key] : []);
}

function marksFor(person: any, people: any[], marks: Set<string>) {
  if (person.id != null && marks.has(person.id)) return true;
  if (typeof person.name !== 'string') return false;
  const safe = (name: string) => name.replace(/[.#$\[\]/]/g, '_');
  return [person.name, safe(person.name)].some(name => marks.has(name) &&
    people.every(other => other === person || (other.id !== name && other.name !== name &&
      (typeof other.name !== 'string' || safe(other.name) !== name))));
}

export async function repairAttendantStamps(log: RepairLogger) {
  const summary = { repaired: 0, skipped: 0, failed: 0 };
  try {
    const candidates = (await query<EpisodeStay & { patient_id: string }>(`SELECT patient_id,admission_date,cycle_id,
      jsonb_build_object('admissionDate',patient_snapshot->'admissionDate','attendants',patient_snapshot->'attendants') AS patient_snapshot
      FROM stays WHERE patient_id IN (SELECT patient_id FROM stays WHERE patient_id <> ALL($1::varchar[])
        AND jsonb_path_exists(patient_snapshot, '$.attendants[*].startDate'))
      ORDER BY patient_id`, [DO_NOT_REPAIR])).rows;
    const byPatient = new Map<string, EpisodeStay[]>();
    for (const stay of candidates) {
      const patientStays = byPatient.get(stay.patient_id) ?? [];
      patientStays.push(stay);
      byPatient.set(stay.patient_id, patientStays);
    }
    for (const [patientId, candidateStays] of byPatient) {
      const candidateStarts = episodeAdmissions(candidateStays);
      if (!candidateStays.some(stay => Array.isArray(stay.patient_snapshot?.attendants) &&
          stay.patient_snapshot.attendants.some((person: any) => isStamped(person, candidateStarts.get(snapshotCycle(stay))!)))) continue;
      const client = await getClient().catch(error => {
        summary.failed++;
        log.error({ event: 'attendant_repair_failed', patientId, error }, 'Attendant repair failed');
      });
      if (!client) continue;
      try {
        await client.query('BEGIN');
        const patient = await client.query('SELECT id FROM patients WHERE id=$1 FOR UPDATE', [patientId]);
        if (!patient.rowCount) {
          await client.query('ROLLBACK');
          continue;
        }
        const stays = (await client.query<EpisodeStay & { id: string; cycle_id: string | null }>(`SELECT id,admission_date,cycle_id,patient_snapshot FROM stays
          WHERE patient_id=$1 ORDER BY admission_date,id FOR UPDATE`, [patientId])).rows;
        const starts = episodeAdmissions(stays);
        const admissions = [...new Set(starts.values())].sort();
        const roster = (await client.query<{ id: string; name: string; created_at: Date }>(
          'SELECT id,name,created_at FROM patient_attendants WHERE patient_id=$1', [patientId],
        )).rows;
        const records = (await client.query(`SELECT attendance_date::text AS day,payload FROM attendance_records
          WHERE patient_id=$1 AND kind='attendant_attendance' ORDER BY attendance_date`, [patientId])).rows
          .map(row => ({ day: row.day as string, identities: new Set(presentIdentities(row.payload)) }));
        const changes: (Evidence & { marks: boolean; roster: boolean })[] = [];
        const skipped: (Evidence & { reason: string })[] = [];
        for (const stay of stays) {
          const admission = starts.get(snapshotCycle(stay))!;
          const nextAdmission = admissions.find(day => day > admission);
          const people = stay.patient_snapshot?.attendants;
          if (!Array.isArray(people)) continue;
          let changed = false;
          const attendants = people.map(person => {
            if (!isStamped(person, admission)) return person;
            const marks = records.some(row => row.day >= admission && row.day < person.startDate &&
              (nextAdmission == null || row.day < nextAdmission) && marksFor(person, people, row.identities));
            const onRoster = rosterAtAdmission(matchingRosterRow(person, roster), admission);
            const evidence = { stayId: stay.id, cycleId: stay.cycle_id, attendantId: person.id ?? null,
              attendantName: person.name, from: person.startDate, to: admission };
            if (!marks && !onRoster) {
              skipped.push({ ...evidence, reason: 'no_earlier_present_mark_or_admission_roster_row' });
              return person;
            }
            changed = true;
            changes.push({ ...evidence, marks, roster: onRoster });
            return { ...person, startDate: admission };
          });
          if (changed) await client.query("UPDATE stays SET patient_snapshot=jsonb_set(patient_snapshot,'{attendants}',$2::jsonb) WHERE id=$1",
            [stay.id, JSON.stringify(attendants)]);
        }
        await client.query('COMMIT');
        summary.repaired += changes.length;
        summary.skipped += skipped.length;
        if (changes.length) log.info({ event: 'attendant_repaired', patientId, changes }, 'Attendant snapshot dates repaired');
        if (skipped.length) log.warn({ event: 'attendant_repair_skipped', patientId, skipped }, 'Attendant snapshot dates left for review');
      } catch (error) {
        await client.query('ROLLBACK');
        summary.failed++;
        log.error({ event: 'attendant_repair_failed', patientId, error }, 'Attendant repair failed');
      } finally {
        client.release();
      }
    }
  } catch (error) {
    summary.failed++;
    log.error({ event: 'attendant_repair_failed', error }, 'Attendant repair run failed');
  }
  log.info({ event: 'attendant_repair_summary', ...summary }, 'Attendant repair run complete');
  return summary;
}

export function startAttendantRepair(log: RepairLogger) {
  let running: Promise<unknown> | undefined;
  const run = () => {
    if (!running) running = repairAttendantStamps(log).finally(() => { running = undefined; });
    return running;
  };
  const timer = setInterval(() => { void run(); }, INTERVAL_MS);
  timer.unref();
  log.info({ event: 'attendant_repair_registered', intervalMs: INTERVAL_MS, runOnStartup: true }, 'Attendant repair job registered');
  void run();
  return async () => { clearInterval(timer); await running; };
}
