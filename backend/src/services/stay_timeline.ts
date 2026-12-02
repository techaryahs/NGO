import type pg from 'pg';
import { httpError } from '../validation.js';

type StayInterval = {
  id: string;
  room_number: string;
  admission_date: Date | string;
  completed_at: Date | string | null;
  status: string;
};

export function explicitTransfer(stay: { notes?: string | null; patient_snapshot?: any }): boolean {
  return Boolean(stay.patient_snapshot?.transferFingerprint || stay.notes === 'Room transfer' ||
    stay.notes?.toLowerCase().startsWith('shifted from'));
}

export function stayOverlap(a: StayInterval, b: StayInterval) {
  if (a.status === 'cancelled' || b.status === 'cancelled') return;
  const end = (stay: StayInterval) => stay.status === 'active' ? Infinity
    : stay.completed_at == null ? NaN : new Date(stay.completed_at).getTime();
  const start = Math.max(new Date(a.admission_date).getTime(), new Date(b.admission_date).getTime());
  const duration = Math.min(end(a), end(b)) - start;
  if (duration > 0) return { start, duration };
}

export async function validateStayTimeline(client: pg.PoolClient, patientId: string, before: StayInterval, after: StayInterval) {
  const instant = (value: Date | string | null) => value == null ? null : new Date(value).getTime();
  if (before.status === after.status && instant(before.admission_date) === instant(after.admission_date) &&
      instant(before.completed_at) === instant(after.completed_at)) return;
  const others = (await client.query<StayInterval>(`SELECT id,room_number,admission_date,completed_at,status
    FROM stays WHERE patient_id=$1 AND id<>$2 ORDER BY admission_date,id`, [patientId, before.id])).rows;
  const conflicts = others.filter(other => {
    const next = stayOverlap(after, other);
    if (!next) return false;
    const previous = stayOverlap(before, other);
    return !previous || next.duration > previous.duration ||
      (next.duration === Infinity && previous.duration === Infinity && next.start < previous.start);
  });
  if (conflicts.length) {
    const describe = (stay: StayInterval) => `${stay.room_number} (${stay.id}, ${new Date(stay.admission_date).toISOString()} to ${
      stay.status === 'active' ? 'active' : stay.completed_at == null ? 'unknown' : new Date(stay.completed_at).toISOString()})`;
    throw httpError(400, `Changing ${describe(after)} would create or increase a stay overlap with ${conflicts.map(describe).join(', ')}`);
  }
}
