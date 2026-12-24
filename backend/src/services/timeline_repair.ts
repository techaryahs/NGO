import { getClient, query } from '../db/index.js';
import type { RawStayRow } from '../routes/stays.js';
import { explicitTransfer, stayOverlap } from './stay_timeline.js';
import { repairFrozenZeroBalances } from './frozen_zero_repair.js';

type RepairLogger = Record<'info' | 'warn' | 'error', (data: any, message: string) => void>;
const intervalMs = 60 * 60 * 1000;
const instant = (date: Date | string | null) => date == null ? NaN : new Date(date).getTime();

export async function repairStayTimelines(log: RepairLogger) {
  const summary = { repaired: 0, skipped: 0, failed: 0 };
  try {
    const patients = (await query<{ patient_id: string }>(`SELECT DISTINCT patient_id FROM stays
      WHERE status<>'cancelled' AND (patient_snapshot->>'transferFingerprint' IS NOT NULL OR
        notes='Room transfer' OR lower(notes) LIKE 'shifted from%') ORDER BY patient_id`)).rows;
    for (const { patient_id: patientId } of patients) {
      const client = await getClient().catch(error => {
        summary.failed++;
        log.error({ event: 'timeline_repair_failed', patientId, error }, 'Stay timeline repair failed');
      });
      if (!client) continue;
      try {
        await client.query('BEGIN');
        const patient = (await client.query('SELECT registration_date FROM patients WHERE id=$1 FOR UPDATE', [patientId])).rows[0];
        const stays = (await client.query<RawStayRow>(`SELECT id,room_number,status,admission_date,completed_at,created_at,notes,
          jsonb_build_object('transferFingerprint',patient_snapshot->'transferFingerprint') AS patient_snapshot
          FROM stays WHERE patient_id=$1 AND status<>'cancelled' ORDER BY admission_date,created_at,id FOR UPDATE`, [patientId])).rows;
        const registration = instant(patient?.registration_date);
        const repaired: { stayId: string; oldAdmission: Date | string; newAdmission: Date }[] = [];
        const skipped: { stayId: string; previousStayId: string; reason: string }[] = [];
        for (const stay of stays.filter(s => instant(s.admission_date) === registration)) {
          const conflict = stays.find(other => other !== stay && stayOverlap(stay, other));
          if (conflict) skipped.push({ stayId: stay.id, previousStayId: conflict.id, reason: 'registration_stay_overlap' });
        }
        for (const stay of stays.filter(explicitTransfer)) {
          const admission = instant(stay.admission_date);
          if (admission === registration) continue;
          const chronological = stays.filter(other => other !== stay &&
            (instant(other.admission_date) < admission ||
              (instant(other.admission_date) === admission &&
                (!explicitTransfer(other) || instant(other.created_at) < instant(stay.created_at)))))
            .sort((a, b) => instant(b.admission_date) - instant(a.admission_date) ||
              instant(b.created_at) - instant(a.created_at) || a.id.localeCompare(b.id))[0];
          // A backdate before the source's own admission can invert their order.
          const preceding = chronological ?? stays.filter(other => other !== stay && other.status === 'completed' &&
            instant(other.created_at) < instant(stay.created_at) && instant(other.completed_at) > admission &&
            instant(other.completed_at) <= instant(stay.created_at))
            .sort((a, b) => instant(b.created_at) - instant(a.created_at) || a.id.localeCompare(b.id))[0];
          if (!preceding) continue;
          const completion = instant(preceding.completed_at);
          const reanchor = Number.isFinite(completion) ? completion : instant(stay.created_at);
          if (reanchor <= admission) continue;
          if (!Number.isFinite(reanchor) || preceding.status === 'active' ||
              (stay.status === 'completed' && reanchor > instant(stay.completed_at))) {
            skipped.push({ stayId: stay.id, previousStayId: preceding.id, reason: 'no_usable_shift_moment' });
            continue;
          }
          const newAdmission = new Date(reanchor);
          await client.query('UPDATE stays SET admission_date=$2 WHERE id=$1', [stay.id, newAdmission]);
          repaired.push({ stayId: stay.id, oldAdmission: stay.admission_date, newAdmission });
          stay.admission_date = newAdmission;
        }
        await client.query('COMMIT');
        summary.repaired += repaired.length;
        summary.skipped += skipped.length;
        for (const evidence of repaired) log.info({ event: 'timeline_repaired', patientId, ...evidence }, 'Stay timeline repaired');
        for (const evidence of skipped) log.warn({ event: 'timeline_repair_skipped', patientId, ...evidence }, 'Stay timeline left for review');
      } catch (error) {
        await client.query('ROLLBACK');
        summary.failed++;
        log.error({ event: 'timeline_repair_failed', patientId, error }, 'Stay timeline repair failed');
      } finally { client.release(); }
    }
  } catch (error) {
    summary.failed++;
    log.error({ event: 'timeline_repair_failed', error }, 'Stay timeline repair run failed');
  }
  log.info({ event: 'timeline_repair_summary', ...summary }, 'Stay timeline repair run complete');
  return summary;
}

export function startTimelineRepair(log: RepairLogger) {
  let running: Promise<unknown> | undefined;
  const run = () => {
    if (!running) running = repairStayTimelines(log)
      .then(() => repairFrozenZeroBalances(log))
      .finally(() => { running = undefined; });
  };
  const timer = setInterval(run, intervalMs);
  timer.unref();
  log.info({ event: 'timeline_repair_registered', intervalMs, runOnStartup: true }, 'Stay timeline repair job registered');
  run();
  return async () => { clearInterval(timer); await running; };
}
