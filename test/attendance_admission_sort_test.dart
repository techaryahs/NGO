import 'package:flutter_test/flutter_test.dart';
import 'package:ngo/models/patient_model.dart';
import 'package:ngo/screens/attendance/attendance_service.dart';

import 'attendance_payment_implementation_test.dart' show BatchDatabase;

PatientModel _patient(
  String id,
  String name,
  String registrationNumber,
  DateTime admissionDate,
) => PatientModel.fromMap(id, {
  'fullName': name,
  'registrationNumber': registrationNumber,
  'admissionDate': admissionDate.millisecondsSinceEpoch,
  'status': 'active',
});

void main() {
  final month = DateTime(2026, 4);
  final now = DateTime(2026, 4, 30);
  final latest = DateTime(2026, 4, 20, 18);
  final earlier = DateTime(2026, 4, 20, 9);
  final oldest = DateTime(2026, 4, 3, 14);
  final patients = [
    _patient('zulu', 'Zulu', '1', latest),
    _patient('alpha10', 'ALPHA', '10', latest),
    _patient('bravoA2', 'bravo', 'A2', oldest),
    _patient('aardvark', 'Aardvark', '3', earlier),
    _patient('alpha2', 'alpha', '2', latest),
    _patient('bravoA10', 'Bravo', 'A10', oldest),
  ];
  late BatchDatabase db;
  setUp(() => db = BatchDatabase({}));
  tearDown(() => db.dispose());

  test(
    'T1: default and explicit name sort reproduce legacy row order',
    () async {
      const legacyOrder = [
        'aardvark',
        'alpha2',
        'alpha10',
        'bravoA10',
        'bravoA2',
        'zulu',
      ];
      final service = AttendanceService(db);
      final defaultMonth = await service.loadMonth(month);
      final byName = await service.loadMonth(month, sort: AttendanceSort.name);
      for (final data in [defaultMonth, byName]) {
        expect(
          data.rows(patients, [], now: now).map((row) => row.patientId),
          legacyOrder,
        );
      }
    },
  );

  test(
    'T2: newest first uses admission time and breaks ties by name',
    () async {
      final byAdmission = await AttendanceService(
        db,
      ).loadMonth(month, sort: AttendanceSort.newestFirst);
      expect(
        byAdmission.rows(patients, [], now: now).map((row) => row.patientId),
        ['alpha2', 'alpha10', 'zulu', 'aardvark', 'bravoA10', 'bravoA2'],
      );
    },
  );

  test('T3: every attendant row has the patient admission date', () {
    final patient = patients.first.copyWith(
      attendants: [
        AttendantModel(id: 'attendant1', name: 'First attendant'),
        AttendantModel(id: 'attendant2', name: 'Second attendant'),
      ],
    );
    final rows = MonthlyAttendanceData(month, {}).rows([patient], [], now: now);

    expect(rows.map((row) => row.attendantId), [
      null,
      'attendant1',
      'attendant2',
    ]);
    expect(rows.map((row) => row.admissionDate), List.filled(3, latest));
  });
}
