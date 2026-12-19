import 'dart:async';
import 'dart:convert';

import 'package:excel/excel.dart' show Excel, Sheet;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:ngo/models/patient_model.dart';
import 'package:ngo/screens/patients/patients_screen.dart';
import 'package:ngo/screens/patients/utils/patient_workbook.dart';
import 'package:ngo/services/backend_api_service.dart';
import 'package:ngo/services/patient_service.dart';
import 'package:ngo/services/service_locator.dart';

void main() {
  final patient = PatientModel.fromMap('p', {
    'registrationNumber': '0052',
    'fullName': 'Sample Patient',
    'admissionDate': DateTime(2026, 1).millisecondsSinceEpoch,
    'status': 'discharged',
    'attendants': [
      {'id': 'a', 'name': 'Sample Helper'},
    ],
  });
  final requests = <Map<String, String>>[];

  Future<Excel> export(DateTimeRange range, {bool empty = false}) async {
    requests.clear();
    final api = BackendApiService(
      baseUrl: 'https://example.test/api',
      client: MockClient((request) async {
        expect(request.method, 'GET');
        expect(request.url.path, '/api/attendance');
        final q = request.url.queryParameters;
        expect(q.containsKey('patientId'), isFalse);
        requests.add(q);
        final helper = q['kind'] == 'attendant_attendance';
        return http.Response(
          jsonEncode(
            empty
                ? {}
                : {
                    for (final (day, status) in [
                      'Present',
                      'Absent',
                      'Unmarked',
                    ].indexed)
                      '2026-01-0${day + 1}': {
                        'p': helper
                            ? {
                                if (day == 2) 'Sample Helper': {'status': 'Present'},
                                'a': {
                                  'attendantId': 'a',
                                  'status': [
                                    'Absent',
                                    'Present',
                                    'Unmarked',
                                  ][day],
                                },
                              }
                            : {'status': status},
                      },
                    '2026-12-31': {
                      'p': helper ? {'a': 'Present'} : {'status': 'Absent'},
                    },
                  },
          ),
          200,
        );
      }),
    );
    addTearDown(api.dispose);
    return Excel.decodeBytes(await attendanceWorkbook(api, [patient], range));
  }

  List<String?> row(Sheet sheet, int index) =>
      sheet.rows[index].map((cell) => cell?.value?.toString()).toList();

  test(
    'T15 one month includes both info sheets and P, A and blank cells',
    () async {
      final book = await export(
        attendancePeriodEnding(DateTime(2026, 1, 31), 1),
      );
      expect(
        requests.map((q) => q['kind']),
        unorderedEquals(['attendance', 'attendant_attendance']),
      );
      expect(
        book.tables.keys,
        unorderedEquals([
          'Patients',
          'Attendants',
          'Patient Attendance',
          'Attendant Attendance',
        ]),
      );
      expect(row(book['Patients'], 1)[3], '0052');
      expect(row(book['Attendants'], 1)[3], 'Sample Helper');
      final patients = book['Patient Attendance'];
      final helpers = book['Attendant Attendance'];
      expect(row(patients, 0).skip(2).length, 31);
      expect(row(helpers, 0).skip(3), row(patients, 0).skip(2));
      expect(row(patients, 1).take(6), [
        '0052',
        'Sample Patient',
        'P',
        'A',
        null,
        null,
      ]);
      expect(row(helpers, 1).take(7), [
        '0052',
        'Sample Patient',
        'Sample Helper',
        'A',
        'P',
        null,
        null,
      ]);
      expect(helpers.maxRows, 2);
    },
  );

  test(
    'T16 custom bounds are inclusive and exclude other returned days',
    () async {
      final book = await export(
        DateTimeRange(start: DateTime(2026, 1, 2), end: DateTime(2026, 1, 4)),
      );
      for (final query in requests) {
        expect(query['startDate'], '2026-01-02');
        expect(query['endDate'], '2026-01-04');
      }
      const days = ['2026-01-02', '2026-01-03', '2026-01-04'];
      expect(row(book['Patient Attendance'], 0).skip(2), days);
      expect(row(book['Attendant Attendance'], 0).skip(3), days);
      expect(row(book['Patient Attendance'], 1).skip(2), ['A', null, null]);
      expect(row(book['Attendant Attendance'], 1).skip(3), ['P', null, null]);
    },
  );

  test(
    'T17 no records yields attendance headers only even with a live roster',
    () async {
      final book = await export(
        attendancePeriodEnding(DateTime(2026, 2, 28), 2),
        empty: true,
      );
      for (final sheet in ['Patient Attendance', 'Attendant Attendance']) {
        expect(book[sheet].maxRows, 1);
        expect(row(book[sheet], 0).last, '2026-02-28');
      }
    },
  );

  test(
    'a full year includes the last column and requests contiguous windows',
    () async {
      final book = await export(
        attendancePeriodEnding(DateTime(2026, 12, 31), 12),
      );
      for (final kind in ['attendance', 'attendant_attendance']) {
        var next = DateTime(2026, 1);
        for (final q in requests.where((q) => q['kind'] == kind)) {
          expect(DateTime.parse(q['startDate']!), next);
          next = DateTime.parse(q['endDate']!).add(const Duration(days: 1));
        }
        expect(next, DateTime(2027, 1));
      }
      expect(row(book['Patient Attendance'], 0).skip(2).length, 365);
      expect(row(book['Attendant Attendance'], 0).last, '2026-12-31');
      expect(row(book['Patient Attendance'], 1).last, 'A');
      expect(row(book['Attendant Attendance'], 1).last, 'P');
    },
  );

  test('status-only downloads retain their existing two sheets', () async {
    final book = Excel.decodeBytes(
      await patientInfoWorkbook([patient], 'Discharged'),
    );
    expect(
      book.tables.keys,
      unorderedEquals(['Discharged Patients', 'Attendants']),
    );
    expect(row(book['Discharged Patients'], 1)[1], patient.fullName);
  });

  testWidgets(
    'Download shows all four ranges and progress until the fetch finishes',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(1400, 960));
      final gate = Completer<void>();
      final kinds = <String>[];
      final api = BackendApiService(
        baseUrl: 'https://example.test/api',
        client: MockClient((request) async {
          if (request.url.path == '/api/patients') {
            return http.Response(jsonEncode({'p': patient.toMap()}), 200);
          }
          if (request.url.path == '/api/attendance') {
            kinds.add(request.url.queryParameters['kind']!);
            await gate.future;
            return http.Response('{}', 503);
          }
          return http.Response('{}', 200);
        }),
      );
      ServiceLocator().backendApiService = api;
      ServiceLocator().patientService = PatientService(backendApiService: api);
      ServiceLocator().roomService = RoomService(backendApiService: api);
      addTearDown(() async {
        ServiceLocator().dispose();
        await tester.binding.setSurfaceSize(null);
      });
      await tester.pumpWidget(
        MaterialApp(
          home: MediaQuery(
            data: const MediaQueryData(
              size: Size(1400, 960),
              textScaler: TextScaler.linear(.6),
            ),
            child: const PatientsScreen(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Download'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Attendance Excel'));
      await tester.pumpAndSettle();
      for (final label in [
        '1 month',
        '2 months',
        '1 year',
        'Custom date range',
      ]) {
        expect(find.text(label), findsOneWidget);
      }
      await tester.tap(find.text('1 year'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      expect(kinds, unorderedEquals(['attendance', 'attendant_attendance']));
      expect(find.text('Exporting…'), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      gate.complete();
      await tester.pumpAndSettle();
      expect(find.text('Download'), findsOneWidget);
      expect(find.textContaining('Download failed'), findsOneWidget);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
