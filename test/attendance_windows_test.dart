import 'package:flutter_test/flutter_test.dart';
import 'package:ngo/models/stay_model.dart';
import 'package:ngo/screens/attendance/attendance_service.dart';
import 'stay_billing_test.dart' as fixtures;

void main() {
  final patient = fixtures.patient(status: 'active');
  final data = MonthlyAttendanceData(DateTime(2026, 2), {});
  StayModel stay(String id, int from, int until, List<Map> people) =>
      StayModel.fromMap(
        id,
        fixtures.segment(id, 'general', from, until)
          ..['patientSnapshot'] = {'attendants': people},
      );
  const helper = {'id': 'a', 'name': 'Helper'};
  AttendanceRow row(Map window) {
    final rows = data.rows(
      [patient],
      [
        stay('s', 1, 65, [
          {...helper, ...window},
        ]),
      ],
    );
    expect(rows.map((row) => row.name), ['Patient', 'Helper']);
    return rows.last;
  }

  void expectDisabled(AttendanceRow row) {
    final editor = MonthlyAttendanceEditor(data);
    for (final date in data.dates) {
      expect(row.enabled(date), isFalse);
      editor.edit(row, date, 'Present');
    }
    expect(editor.dirty, isEmpty);
  }

  test('T10 a later arrival keeps a disabled row for the full month', () {
    expectDisabled(row({'startDate': '2026-03-01'}));
  });

  test('T11 an earlier departure keeps a disabled row for the full month', () {
    expectDisabled(row({'endDate': '2026-01-31'}));
  });

  test('T12 both window endpoints still accept marks', () {
    final helper = row({'startDate': '2026-02-04', 'endDate': '2026-02-05'});
    final editor = MonthlyAttendanceEditor(data);
    for (final day in data.dates) {
      editor.edit(helper, day, 'Present');
    }
    expect(editor.dirty.keys, [
      'attendant_attendance/daily/2026-02-04/p/a',
      'attendant_attendance/daily/2026-02-05/p/a',
    ]);
  });

  test('a transfer retains one row from the same cycle only', () {
    final rows = data.rows(
      [patient],
      [
        stay('first', 1, 20, [
          {...helper, 'endDate': '2026-01-18'},
        ]),
        stay('next', 20, 65, []),
        StayModel.fromMap(
          'other',
          fixtures.segment(
              'other',
              'general',
              70,
              80,
              cycleId: fixtures.stamp(70).toString(),
            )
            ..['patientSnapshot'] = {
              'attendants': [
                {'id': 'b', 'name': 'Other'},
              ],
            },
        ),
      ],
    );
    expect(rows.map((row) => row.name), ['Patient', 'Helper']);
    expectDisabled(rows.last);
  });
}
