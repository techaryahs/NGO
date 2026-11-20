import { httpError } from '../validation.js';
import type pg from 'pg';

const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
export const attendantDay = (value: Date | string | number) => calendar.format(new Date(value));

export function calendarDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

type RosterRow = { id: string; name: string; created_at: Date | string };

export function rosterAtAdmission(row: RosterRow | undefined, admission: string): boolean {
  return row?.created_at != null && attendantDay(row.created_at) <= admission;
}

export function matchingRosterRow(person: { id?: string; name?: string }, roster: RosterRow[]): RosterRow | undefined {
  if (person.id != null) return roster.find(row => row.id === person.id);
  const matches = roster.filter(row => row.name === person.name);
  return matches.length === 1 ? matches[0] : undefined;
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
  endRemoved?: boolean;
}) {
  if (!Array.isArray(snapshot?.attendants)) return snapshot;
  const { patientId, admission, previousAdmission, discharge, endRemoved } = context;
  const previous = Array.isArray(context.previous) ? context.previous : [];
  const admissionDay = attendantDay(admission);
  const preExisting = new Set<any>();
  if (previousAdmission != null && admissionDay < attendantDay(previousAdmission) &&
      previous.some(person => calendarDate(person.startDate) && person.startDate > admissionDay)) {
    const roster = (await client.query<RosterRow>('SELECT id,name,created_at FROM patient_attendants WHERE patient_id=$1', [patientId])).rows;
    for (const person of previous) {
      if (rosterAtAdmission(matchingRosterRow(person, roster), admissionDay)) preExisting.add(person);
    }
  }
  const people = snapshot.attendants;
  const episode = { admission_date: admission, discharge_date: discharge };
  const attendants = admissionRoster(people, previous, episode, preExisting);
  if (endRemoved) {
    // Keep the snapshot history of roster removals and close their marking period.
    const ids = new Set(people.map((person: any) => person.id));
    const removed = previous.filter(person => !ids.has(person.id));
    for (const person of admissionRoster(removed, previous, episode, preExisting)) {
      attendants.push({ ...person, endDate: person.endDate ?? attendantDay(Date.now()) });
    }
  }
  return { ...snapshot, attendants };
}

export function eligibleAttendant(person: any, date: string): boolean {
  return (!person.startDate || date >= person.startDate) && (!person.endDate || date <= person.endDate);
}
