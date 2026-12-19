import { httpError } from '../validation.js';
import type pg from 'pg';
import { randomUUID } from 'node:crypto';

const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
export const attendantDay = (value: Date | string | number) => calendar.format(new Date(value));

export function calendarDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export type AttendantIdentity = {
  id?: string | null;
  name?: string | null;
  aadhaarNumber?: string | null;
  aadhaar_number?: string | null;
};
type RosterRow = AttendantIdentity & { id: string; name: string; created_at?: Date | string };

export const attendantAadhaar = (person: AttendantIdentity) =>
  String(person.aadhaarNumber ?? person.aadhaar_number ?? '').replace(/\s/g, '');
export const safeAttendantName = (name: string) => name.replace(/[.#$\[\]/]/g, '_');
export const provisionalAttendantId = (id: string) => /^att_\d+_[a-f\d]+$/i.test(id);
export const newAttendantRosterId = () => `att_${randomUUID()}`;

export function snapshotIdentityAliases(person: any): string[] {
  return Array.isArray(person.identityAliases)
    ? person.identityAliases.filter((id: unknown) => typeof id === 'string' && id.length > 0)
    : [];
}

export function keepAttendantAliases(person: any, id: string, ...aliases: (string | null | undefined)[]) {
  const identityAliases = [...new Set(aliases.filter((alias): alias is string => Boolean(alias && alias !== id)))];
  const { identityAliases: _aliases, ...metadata } = person;
  return { ...metadata, id, ...(identityAliases.length ? { identityAliases } : {}) };
}

export function rosterAtAdmission(row: RosterRow | undefined, admission: string): boolean {
  return row?.created_at != null && attendantDay(row.created_at) <= admission;
}

export function matchingRosterRow(person: AttendantIdentity, roster: RosterRow[]): RosterRow | undefined {
  const byId = person.id && roster.find(row => row.id === person.id);
  if (byId) return byId;
  const aadhaar = attendantAadhaar(person);
  const byName = roster.filter(row => row.name === person.name);
  if (byName.length === 1 && (!aadhaar || !attendantAadhaar(byName[0]) || attendantAadhaar(byName[0]) === aadhaar)) return byName[0];
  if (!aadhaar) return;
  const byAadhaar = roster.filter(row => attendantAadhaar(row) === aadhaar);
  return byAadhaar.length === 1 ? byAadhaar[0] : undefined;
}

export function ambiguousRosterRows<T extends RosterRow>(person: AttendantIdentity, roster: T[]): T[] {
  const aadhaar = attendantAadhaar(person);
  const matches = roster.filter(row => {
    const number = attendantAadhaar(row);
    return (aadhaar && number === aadhaar) || (row.name === person.name && (!aadhaar || !number));
  });
  return matches.length > 1 ? matches : [];
}

/** The stored aliases keep historical mark keys resolvable after a snapshot repair. */
export function attendantAliasMap(roster: RosterRow[], people: any[]): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const person of people) {
    if (!person?.id) continue;
    const row = matchingRosterRow(person, roster);
    if (row && row.id !== person.id) aliases.set(person.id, row.id);
    for (const alias of snapshotIdentityAliases(person)) aliases.set(alias, row?.id ?? person.id);
  }
  return aliases;
}

function sameSnapshotPerson(a: AttendantIdentity, b: AttendantIdentity): boolean {
  if (a.id && a.id === b.id) return true;
  const aadhaar = attendantAadhaar(a);
  return Boolean(a.name && a.name === b.name && aadhaar === attendantAadhaar(b) && (aadhaar || !a.id || !b.id));
}

async function createRosterRow(client: pg.PoolClient, patientId: string, person: any): Promise<RosterRow> {
  return (await client.query<RosterRow>(`INSERT INTO patient_attendants
    (id,patient_id,name,age,relation,aadhaar_number,mobile_number,is_emergency_contact,photo_ref)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,name,aadhaar_number,created_at`,
  [newAttendantRosterId(), patientId, person.name || 'Unnamed Attendant', person.age || null, person.relation || null,
    attendantAadhaar(person) || null, person.mobileNumber || null, Boolean(person.isEmergencyContact), person.photoRef || null])).rows[0];
}

export type EpisodeStay = { admission_date: Date | string; cycle_id?: string | null; patient_snapshot?: any };

export function episodeAdmission(stay: EpisodeStay): Date {
  const value = /^\d{10,15}$/.test(stay.cycle_id ?? '') ? Number(stay.cycle_id) : stay.patient_snapshot?.admissionDate;
  const identity = new Date(/^\d{10,15}$/.test(String(value)) ? Number(value) : value ?? NaN).getTime();
  const segment = new Date(stay.admission_date).getTime();
  return new Date(Number.isFinite(identity) ? Math.min(identity, segment) : segment);
}

export function episodeAdmissions(stays: EpisodeStay[]) {
  const groups = new Map<string, string>();
  for (const stay of stays) {
    const cycle = snapshotCycle(stay);
    const day = attendantDay(episodeAdmission(stay));
    const earlier = groups.get(cycle);
    if (earlier == null || day < earlier) groups.set(cycle, day);
  }
  return groups;
}

export function snapshotCycle(stay: EpisodeStay): string {
  return String(stay.cycle_id ?? stay.patient_snapshot?.admissionDate ?? stay.admission_date);
}

export function admissionRoster(people: any[], previous: any[], patient: any, preExisting = new Set<any>()) {
  const admission = attendantDay(patient.admission_date);
  const entryDay = attendantDay(Date.now());
  const isEcho = (value: unknown) => value === entryDay && admission !== entryDay;
  const priorById = new Map(previous.filter(p => p.id != null).map(p => [p.id, p]));
  return people.map(person => {
    const old = priorById.get(person.id) ?? previous.find(p => p === person);
    const presentedStart = isEcho(person.startDate) ? undefined : person.startDate;
    const startDate = old
      ? (preExisting.has(old) && calendarDate(old.startDate) && old.startDate > admission ? admission : old.startDate)
      : presentedStart ?? admission;
    if (!old && (!calendarDate(startDate) || startDate < admission ||
        (patient.discharge_date && startDate > attendantDay(patient.discharge_date)))) {
      throw httpError(400, 'Attendant arrival date must be a valid date within this admission');
    }
    const { photoDataUrl, startDate: requestedStart, endDate: requestedEnd, ...metadata } = person;
    const endDate = calendarDate(requestedEnd) && !isEcho(requestedEnd) ? requestedEnd : old?.endDate;
    return { ...old, ...metadata, ...(startDate != null ? { startDate } : {}),
      ...(endDate != null ? { endDate } : {}) };
  });
}

/** Serialize attendant associations for every stay snapshot writer under the caller's patient lock. */
export async function prepareStaySnapshot(client: pg.PoolClient, snapshot: any, context: {
  patientId: string;
  admission: Date | string | number;
  discharge?: Date | string | number | null;
  previous?: any[];
  previousAdmission?: Date | string | number;
  registrationEdit?: boolean;
  endRemoved?: ReadonlySet<string>;
  mergePrevious?: boolean;
}) {
  if (!Array.isArray(snapshot?.attendants)) return snapshot;
  const { patientId, admission, previousAdmission, discharge, endRemoved, mergePrevious } = context;
  const roster = (await client.query<RosterRow>(
    'SELECT id,name,aadhaar_number,created_at FROM patient_attendants WHERE patient_id=$1', [patientId],
  )).rows;
  const oldPeople = Array.isArray(context.previous) ? context.previous : [];
  const aliases = attendantAliasMap(roster, oldPeople);
  const resolve = (person: any) => matchingRosterRow({ ...person, id: aliases.get(person.id) ?? person.id }, roster);
  const previousById = new Map<string, any>();
  for (const person of oldPeople) {
    const key = resolve(person)?.id ?? (endRemoved || person.endDate ? person.id : undefined);
    if (!key) continue;
    const old = previousById.get(key);
    previousById.set(key, keepAttendantAliases({ ...old, ...person }, key,
      ...snapshotIdentityAliases(old ?? {}), ...snapshotIdentityAliases(person), person.id));
  }
  const people = mergePrevious ? new Map(previousById) : new Map<string, any>();
  const preserved = new Set<any>();
  const unresolvedPrevious = mergePrevious ? oldPeople.filter(person => !resolve(person) && !previousById.has(person.id)) : [];
  for (const person of [...unresolvedPrevious, ...snapshot.attendants]) {
    const candidates = oldPeople.filter(old => sameSnapshotPerson(person, old));
    const old = candidates.find(old => person.id && old.id === person.id) ?? (candidates.length === 1 ? candidates[0] : undefined);
    const priorRow = old && resolve(old);
    let row = (mergePrevious ? priorRow : undefined) ??
      roster.find(row => row.id === (aliases.get(person.id) ?? person.id)) ?? priorRow ?? resolve(person);
    // A removed roster member remains in the historical snapshot only.
    if (!row && old?.id && (endRemoved || old.endDate) && !provisionalAttendantId(old.id)) {
      row = { id: old.id, name: old.name };
    }
    if (!row) {
      const ambiguous = ambiguousRosterRows(person, roster);
      if (ambiguous.length) {
        // Keep any existing ambiguous history intact until the association is identified.
        for (const prior of candidates) if (!resolve(prior)) preserved.add(prior);
        console.warn({ event: 'attendant_snapshot_identity_unresolved', patientId,
          attendantId: person.id ?? null, rosterIds: ambiguous.map(candidate => candidate.id) });
        continue;
      }
      row = await createRosterRow(client, patientId, person);
      roster.push(row);
    }
    if (old && !previousById.has(row.id)) previousById.set(row.id, { ...old, id: row.id });
    const prior = people.get(row.id) ?? previousById.get(row.id);
    people.set(row.id, keepAttendantAliases({ ...people.get(row.id), ...person }, row.id,
      ...snapshotIdentityAliases(prior ?? {}), person.id));
  }
  const previous = [...previousById.values()];
  const admissionDay = attendantDay(admission);
  const preExisting = new Set<any>();
  if (previousAdmission != null && admissionDay < attendantDay(previousAdmission) &&
      previous.some(person => calendarDate(person.startDate) && person.startDate > admissionDay)) {
    for (const person of previous) {
      const row = matchingRosterRow(person, roster);
      // When registration and roster were entered together, the old
      // admission default follows the corrected registration. A separate
      // arrival date belongs to the attendant, even on a backdated edit.
      const entryDefault = context.registrationEdit && row?.created_at != null &&
        person.startDate === attendantDay(previousAdmission) && attendantDay(row.created_at) === person.startDate;
      if (entryDefault || rosterAtAdmission(row, admissionDay)) preExisting.add(person);
    }
  }
  const episode = { admission_date: admission, discharge_date: discharge };
  const attendants = admissionRoster([...people.values()], previous, episode, preExisting);
  if (endRemoved) {
    // An edit only submits the live roster. A snapshot-only association was
    // never offered for removal, so omission alone must not close its window.
    const removed = previous.filter(person => !people.has(person.id));
    for (const person of admissionRoster(removed, previous, episode, preExisting)) {
      attendants.push(endRemoved.has(person.id) && !person.endDate
        ? { ...person, endDate: attendantDay(Date.now()) } : person);
    }
  }
  return { ...snapshot, attendants: [...attendants, ...preserved] };
}

export function eligibleAttendant(person: any, date: string): boolean {
  return (!person.startDate || date >= person.startDate) && (!person.endDate || date <= person.endDate);
}
