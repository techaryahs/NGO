import { getClient, query } from '../db/index.js';
import { calendarDate, episodeAdmissions, matchingRosterRow, rosterAtAdmission, snapshotCycle } from './attendant_roster.js';
import { attendantAadhaar, keepAttendantAliases, provisionalAttendantId, snapshotIdentityAliases } from './attendant_roster.js';
import type { EpisodeStay } from './attendant_roster.js';

// Hard exclusion from the attendant-stamp repair request (Surendra, Reg 5157).
export const DO_NOT_REPAIR = ['-Ozqd9YQ5zcYTreXw0A0'];
const INTERVAL_MS = 60 * 60 * 1000;
type RepairLogger = Record<'info' | 'warn' | 'error', (data: any, message: string) => void>;
type Evidence = { stayId: string; cycleId: string | null; attendantId: string | null; attendantName: string; from: string; to: string };

function isStamped(person: any, admission: string): boolean {
  return calendarDate(person?.startDate) && person.startDate > admission;
}

function markedIdentities(payload: any, includeAbsent = false): string[] {
  const marked = (status: unknown) => status === 'Present' || (includeAbsent && status === 'Absent');
  if (payload?.attendantId || payload?.attendantName) {
    return marked(payload.status) ? [payload.attendantId ?? payload.attendantName] : [];
  }
  return Object.entries<any>(payload ?? {}).flatMap(([key, mark]) =>
    marked(mark?.status ?? mark) ? [mark?.attendantId ?? key] : []);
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
        const lastMarked = new Map<string, string>();
        const records = (await client.query(`SELECT attendance_date::text AS day,payload FROM attendance_records
          WHERE patient_id=$1 AND kind='attendant_attendance' ORDER BY attendance_date`, [patientId])).rows
          .map(row => {
            // Both Present and Absent establish activity. Unmarked is a cleared cell.
            for (const key of markedIdentities(row.payload, true)) lastMarked.set(key, row.day);
            return { day: row.day as string, identities: new Set(markedIdentities(row.payload)) };
          });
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
            const activeSinceStart = [person.id, ...snapshotIdentityAliases(person)].some(
              key => (lastMarked.get(key) ?? '') >= person.startDate);
            // A person can already be on file when they join a later episode.
            // Only earlier Present evidence overrides actual activity from the stated start.
            if (!marks && activeSinceStart) {
              skipped.push({ ...evidence, reason: onRoster ? 'marked_since_start_without_earlier_present'
                : 'no_earlier_present_mark_or_admission_roster_row' });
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

export async function repairAttendantIdentities(log: RepairLogger) {
  const summary = { repaired: 0, backfilled: 0, merged: 0, skipped: 0, failed: 0 };
  try {
    const candidates = (await query<{ patient_id: string }>(`SELECT DISTINCT s.patient_id FROM stays s
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.patient_snapshot->'attendants')='array'
        THEN s.patient_snapshot->'attendants' ELSE '[]'::jsonb END) entry
      LEFT JOIN patient_attendants a ON a.patient_id=s.patient_id AND a.id=entry->>'id'
      WHERE s.patient_id <> ALL($1::varchar[]) AND (nullif(entry->>'id','') IS NULL OR
        coalesce(entry->>'aadhaarNumber',entry->>'aadhaar_number','')<>'' AND a.id IS NULL OR
        nullif(a.aadhaar_number,'') IS NOT NULL AND EXISTS (SELECT 1 FROM patient_attendants other
          WHERE other.patient_id=a.patient_id AND other.id<>a.id AND other.aadhaar_number=a.aadhaar_number))
      ORDER BY s.patient_id`, [DO_NOT_REPAIR])).rows;
    for (const { patient_id: patientId } of candidates) {
      const client = await getClient().catch(error => {
        summary.failed++;
        log.error({ event: 'attendant_identity_repair_failed', patientId, error }, 'Attendant identity repair failed');
      });
      if (!client) continue;
      try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM patients WHERE id=$1 FOR UPDATE', [patientId]);
        const stays = (await client.query(`SELECT id,patient_snapshot FROM stays
          WHERE patient_id=$1 ORDER BY admission_date,id FOR UPDATE`, [patientId])).rows;
        const roster = (await client.query<{id: string; name: string; aadhaar_number: string | null}>(
          'SELECT id,name,aadhaar_number FROM patient_attendants WHERE patient_id=$1 ORDER BY id', [patientId])).rows;
        const snapshots = stays.filter(stay => Array.isArray(stay.patient_snapshot?.attendants));
        const presentDays = new Map<string, Set<string>>();
        const records = (await client.query(`SELECT attendance_date::text AS day,payload FROM attendance_records
          WHERE patient_id=$1 AND kind='attendant_attendance'`, [patientId])).rows;
        for (const record of records) for (const key of markedIdentities(record.payload)) {
          const days = presentDays.get(key) ?? new Set<string>();
          days.add(record.day);
          presentDays.set(key, days);
        }
        const groups = new Map<string, Map<string, { name: string; keys: Set<string> }>>();
        const recordedAliases = new Set<string>();
        for (const person of [...roster, ...snapshots.flatMap(stay => stay.patient_snapshot.attendants)]) {
          if (person?.id) for (const alias of snapshotIdentityAliases(person)) recordedAliases.add(alias);
          const aadhaar = person && attendantAadhaar(person);
          if (!aadhaar || !person.id || !person.name) continue;
          const members = groups.get(aadhaar) ?? new Map();
          const keys = members.get(person.id)?.keys ?? new Set([person.id]);
          for (const alias of snapshotIdentityAliases(person)) keys.add(alias);
          members.set(person.id, { name: person.name, keys });
          groups.set(aadhaar, members);
        }
        const merged = new Map<string, string>();
        const skipped: any[] = [];
        for (const [aadhaar, members] of groups) {
          const identities = [...members.entries()].filter(([id]) => !recordedAliases.has(id));
          let unsafe = false;
          for (const [index, [id, person]] of identities.entries()) for (const [otherId, other] of identities.slice(index + 1)) {
            const days = new Set([...person.keys].flatMap(key => [...(presentDays.get(key) ?? [])]));
            const overlaps = [...other.keys].some(key => [...(presentDays.get(key) ?? [])].some(day => days.has(day)));
            const reason = person.name !== other.name ? 'different_names_for_same_aadhaar' : overlaps ? 'overlapping_present_marks' : null;
            if (reason) {
              skipped.push({ identities: [id, otherId], reason });
              unsafe = true;
            }
          }
          if (unsafe || identities.length < 2) continue;
          const canonical = roster.filter(row => members.has(row.id) && row.name === identities[0][1].name &&
            (!attendantAadhaar(row) || attendantAadhaar(row) === aadhaar))
            .sort((a, b) => Number(provisionalAttendantId(a.id)) - Number(provisionalAttendantId(b.id)) || a.id.localeCompare(b.id))[0];
          if (!canonical) {
            skipped.push({ identities: identities.map(([id]) => id), reason: 'no_canonical_roster_id' });
            continue;
          }
          for (const [id] of identities) if (id !== canonical.id) merged.set(id, canonical.id);
        }
        const backfilled: { stayId: string; attendantId: string }[] = [];
        const replaced = new Map<string, { fromId: string; toId: string; stayIds: string[] }>();
        for (const stay of snapshots) {
          let changed = false;
          const attendants = (stay.patient_snapshot.attendants as any[]).map((person, index) => {
            if (!person || typeof person !== 'object') return person;
            if (!person.id) {
              const row = matchingRosterRow(person, roster);
              if (!row) {
                skipped.push({ stayId: stay.id, index, attendantName: person.name, reason: 'unresolved_roster_identity' });
                return person;
              }
              const id = merged.get(row.id) ?? row.id;
              backfilled.push({ stayId: stay.id, attendantId: id });
              changed = true;
              return { ...person, id };
            }
            const id = merged.get(person.id);
            if (!id) return person;
            const evidence = replaced.get(person.id) ?? { fromId: person.id, toId: id, stayIds: [] as string[] };
            if (!evidence.stayIds.includes(stay.id)) evidence.stayIds.push(stay.id);
            replaced.set(person.id, evidence);
            changed = true;
            return keepAttendantAliases(person, id, ...snapshotIdentityAliases(person), person.id);
          });
          if (changed) await client.query("UPDATE stays SET patient_snapshot=jsonb_set(patient_snapshot,'{attendants}',$2::jsonb) WHERE id=$1",
            [stay.id, JSON.stringify(attendants)]);
        }
        await client.query('COMMIT');
        summary.backfilled += backfilled.length;
        summary.merged += replaced.size;
        summary.repaired += backfilled.length + replaced.size;
        summary.skipped += skipped.length;
        for (const evidence of backfilled) log.info({ event: 'attendant_identity_backfilled', patientId, ...evidence }, 'Attendant identity backfilled');
        for (const evidence of replaced.values()) log.info({ event: 'attendant_identity_merged', patientId, ...evidence }, 'Attendant identities merged');
        for (const evidence of skipped) log.warn({ event: 'attendant_identity_repair_skipped', patientId, ...evidence }, 'Attendant identity left for review');
      } catch (error) {
        await client.query('ROLLBACK');
        summary.failed++;
        log.error({ event: 'attendant_identity_repair_failed', patientId, error }, 'Attendant identity repair failed');
      } finally { client.release(); }
    }
  } catch (error) {
    summary.failed++;
    log.error({ event: 'attendant_identity_repair_failed', error }, 'Attendant identity repair run failed');
  }
  log.info({ event: 'attendant_identity_repair_summary', ...summary }, 'Attendant identity repair run complete');
  return summary;
}

export function startAttendantRepair(log: RepairLogger) {
  let running: Promise<unknown> | undefined;
  const run = () => {
    if (!running) running = repairAttendantStamps(log).then(() => repairAttendantIdentities(log))
      .finally(() => { running = undefined; });
    return running;
  };
  const timer = setInterval(() => { void run(); }, INTERVAL_MS);
  timer.unref();
  log.info({ event: 'attendant_repair_registered', intervalMs: INTERVAL_MS, runOnStartup: true }, 'Attendant repair job registered');
  void run();
  return async () => { clearInterval(timer); await running; };
}
