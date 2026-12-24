import { getClient, query } from '../db/index.js';
import { DO_NOT_REPAIR } from './attendant_repair.js';
import { money, persistBilling, projectBilling, stayCycle } from './billing.js';

type RepairLogger = Record<'info' | 'warn' | 'error', (data: any, message: string) => void>;
type Candidate = { patientId: string; cycleId: string };

// The stored present-day count may itself be frozen at zero. Check for
// backfilled marks too, then let the billing engine assign days to segments.
async function candidates() {
  return (await query<Candidate>(`SELECT p.id AS "patientId", b.key AS "cycleId"
    FROM patients p CROSS JOIN LATERAL jsonb_each(
      CASE WHEN jsonb_typeof(p.admission_balances)='object' THEN p.admission_balances ELSE '{}'::jsonb END
    ) b
    WHERE p.id <> ALL($1::varchar[]) AND trim(p.registration_number) IS DISTINCT FROM '5157'
      AND b.value @> '{"finalized":true}' AND b.value->>'total' ~ '^0([.]0+)?$'
      AND (b.value->>'actualPatientPresentDays' ~ '^[1-9][0-9]*$'
        OR EXISTS (SELECT 1 FROM payments WHERE patient_id=p.id AND cycle_id=b.key AND amount>0)
        OR EXISTS (SELECT 1 FROM attendance_records WHERE patient_id=p.id
          AND kind='attendance' AND payload->>'status'='Present'))
    ORDER BY p.id,b.key`, [DO_NOT_REPAIR])).rows;
}

async function repairCycle(client: Awaited<ReturnType<typeof getClient>>, { patientId, cycleId }: Candidate) {
  // Recheck under the same patient lock used by attendance, checkout and receipts.
  const patient = (await client.query('SELECT * FROM patients WHERE id=$1 FOR UPDATE', [patientId])).rows[0];
  const saved = patient?.admission_balances?.[cycleId];
  if (!patient || DO_NOT_REPAIR.includes(patientId) || patient.registration_number?.trim() === '5157' ||
      saved?.finalized !== true || saved.total == null || money(saved.total) !== 0) return;

  const projection = await projectBilling(client, patient, { repairFinalizedZero: cycleId });
  const balance = projection.balances[cycleId];
  const { paid, total, due, refundDue, actualPatientPresentDays = 0 } = balance;
  if (!(paid > 0 || actualPatientPresentDays > 0 || saved.actualPatientPresentDays > 0)) return;
  const evidence = { patientId, cycleId, paid, actualPatientPresentDays, savedPresentDays: saved.actualPatientPresentDays };
  const fixedCharge = projection.source.stays.some(s => s.status !== 'cancelled' &&
    s.cost_override != null && stayCycle(s, patient) === cycleId);
  const reason = balance.reconciliationRequired ? 'unresolved_allocation_or_identity'
    : projection.repricedCycle !== cycleId ? 'incomplete_stay_history'
    : fixedCharge ? 'fixed_stay_total'
    : total <= 0 ? 'no_positive_marked_charges' : undefined;
  if (reason) return { ...evidence, reason };

  // The projection also refreshes sibling ledger views. Only replace the
  // target invoice, preserving all other saved cycles exactly as recorded.
  projection.fields.admission_balances = { ...patient.admission_balances, [cycleId]: balance };
  await persistBilling(client, projection);
  return { ...evidence, total, due, refundDue };
}

export async function repairFrozenZeroBalances(log: RepairLogger) {
  const summary = { repaired: 0, skipped: 0, failed: 0 };
  try {
    for (const candidate of await candidates()) {
      const client = await getClient();
      try {
        await client.query('BEGIN');
        const result = await repairCycle(client, candidate);
        await client.query('COMMIT');
        if (!result) continue;
        if ('reason' in result) {
          summary.skipped++;
          log.warn({ event: 'frozen_zero_skipped', ...result }, 'Finalized zero left for review');
        } else {
          summary.repaired++;
          log.info({ event: 'frozen_zero_repaired', ...result }, 'Finalized zero repriced from attendance');
        }
      } catch (error) {
        await client.query('ROLLBACK');
        summary.failed++;
        log.error({ event: 'frozen_zero_failed', ...candidate, error }, 'Finalized zero repair failed');
      } finally { client.release(); }
    }
  } catch (error) {
    summary.failed++;
    log.error({ event: 'frozen_zero_failed', error }, 'Finalized zero sweep failed');
  }
  log.info({ event: 'frozen_zero_summary', ...summary }, 'Finalized zero sweep complete');
  return summary;
}
