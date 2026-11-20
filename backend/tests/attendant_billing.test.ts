import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { projectBilling } from '../src/services/billing.js';

const at = (day: number) => new Date(Date.UTC(2026, 10, day, 6, 1));
const cycle = String(at(9).getTime());
const patient = { id: 'synthetic', status: 'active', admission_date: at(9), exit_date: at(19) };
const helper = { id: 'helper', name: 'Synthetic helper', startDate: '2026-11-20', endDate: '2026-11-21' };
const stay = { id: 'stay', patient_id: patient.id, status: 'active', room_type: 'general',
  admission_date: at(9), cycle_id: cycle };

function calculate(days: number[], association = helper) {
  const records = days.map(day => ({
    kind: 'attendant_attendance', day: at(day).toISOString().slice(0, 10),
    payload: { [helper.id]: { attendantId: helper.id, status: 'Present' } },
  }));
  return projectBilling({} as pg.PoolClient, patient, {
    asOf: at(19).getTime(), source: {
      stays: [{ ...stay, patient_snapshot: { attendants: [association] } }], roster: [association], records, receipts: [], pricing: {},
    },
  });
}

describe('S7 billing gate', () => {
  it('charges four in-window Present marks before snapshot startDate at ₹200 per day', async () => {
    expect((await calculate([9, 10, 11, 12])).balances[cycle].segmentAttendantCharges.stay).toBe(800);
  });

  it('charges zero for marks outside the stay window', async () => {
    expect((await calculate([8, 20])).balances[cycle].segmentAttendantCharges.stay).toBe(0);
  });

  it('charges an in-window Present mark after snapshot endDate', async () => {
    expect((await calculate([12], { ...helper, startDate: '2026-11-09', endDate: '2026-11-11' }))
      .balances[cycle].segmentAttendantCharges.stay).toBe(200);
  });
});
