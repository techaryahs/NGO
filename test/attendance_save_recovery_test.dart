import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:ngo/models/patient_model.dart';
import 'package:ngo/models/stay_model.dart';
import 'package:ngo/screens/attendance/attendance.dart';
import 'package:ngo/screens/attendance/attendance_service.dart';
import 'package:ngo/services/backend_api_service.dart';
import 'package:ngo/services/patient_service.dart';
import 'package:ngo/services/service_locator.dart';
import 'package:ngo/utils/stay_billing.dart';

class _Patients extends PatientService {
  @override
  Stream<List<PatientModel>> getPatientsStream() {
    final now = DateTime.now();
    return Stream.value([
      PatientModel.fromMap('p', {
        'fullName': 'Patient',
        'admissionDate': DateTime(
          now.year,
          now.month,
          0,
        ).millisecondsSinceEpoch,
        'exitDate': DateTime(now.year, now.month + 1).millisecondsSinceEpoch,
        'status': 'active',
        'attendants': [
          {'id': 'a', 'name': 'Helper'},
        ],
      }),
    ]);
  }
}

void main() {
  const baseUrl = 'https://example.test/api';
  testWidgets(
    'V6 roster-only and snapshot-only rows coexist with dashed disabled cells',
    (tester) async {
      final now = DateTime.now();
      final admission = DateTime(now.year, now.month, 0).millisecondsSinceEpoch;
      final api = BackendApiService(
        baseUrl: baseUrl,
        client: MockClient((request) async {
          if (request.url.path != '/api/stays') return http.Response('{}', 200);
          return http.Response(
            jsonEncode({
              's': {
                'patientId': 'p',
                'patientName': 'Patient',
                'status': 'active',
                'roomId': 'room',
                'roomNumber': '1D',
                'roomType': 'general',
                'admissionDate': admission,
                'cycleId': admission.toString(),
                'createdAt': admission,
                'updatedAt': admission,
                'patientSnapshot': {
                  'attendants': [
                    {
                      'id': 'future',
                      'name': 'Future',
                      'startDate': '2099-01-01',
                    },
                    {'id': 'past', 'name': 'Past', 'endDate': '2001-01-01'},
                    {'id': 'undated', 'name': 'Undated'},
                  ],
                },
              },
            }),
            200,
          );
        }),
      );
      ServiceLocator().backendApiService = api;
      ServiceLocator().patientService = _Patients();
      ServiceLocator().roomService = RoomService(backendApiService: api);
      await tester.binding.setSurfaceSize(const Size(1400, 900));
      addTearDown(() async {
        ServiceLocator().dispose();
        await tester.binding.setSurfaceSize(null);
      });
      await tester.pumpWidget(
        const MaterialApp(home: Scaffold(body: Attendance())),
      );
      await tester.pumpAndSettle();
      for (final name in ['Helper', 'Future', 'Past', 'Undated']) {
        expect(find.text('↳ $name'), findsOneWidget);
      }
      for (final name in ['Helper', 'Undated']) {
        expect(
          find.byWidgetPredicate(
            (widget) =>
                widget is Tooltip &&
                widget.message?.startsWith('$name • 01 ') == true,
          ),
          findsOneWidget,
        );
      }
      final disabled = find.byTooltip('Outside stay dates');
      expect(disabled, findsWidgets);
      expect(
        find.descendant(of: disabled, matching: find.text('—')),
        findsNWidgets(disabled.evaluate().length),
      );
      for (final button in tester.widgetList<InkWell>(
        find.descendant(of: disabled, matching: find.byType(InkWell)),
      )) {
        expect(button.onTap, isNull);
      }
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
  test(
    'V2 canonical Unmarked beats stale Present aliases across September, save and reload',
    () async {
      final month = DateTime(2026, 9);
      final patient = PatientModel.fromMap('p', {
        'fullName': 'Patient',
        'status': 'active',
        'admissionDate': month.millisecondsSinceEpoch,
        'attendants': [
          {'id': 'a', 'name': 'Helper'},
        ],
      });
      final stay = StayModel.fromMap('s', {
        'patientId': 'p',
        'status': 'active',
        'cycleId': StayBilling.currentCycle(patient),
        'admissionDate': month.millisecondsSinceEpoch,
        'patientSnapshot': {
          'attendants': [
            {
              'id': 'a',
              'name': 'Helper',
              'identityAliases': ['old'],
            },
          ],
        },
      });
      final db = <String, dynamic>{
        for (int day = 17; day <= 30; day++)
          '2026-09-$day': {
            'p': <String, dynamic>{
              'a': {'attendantId': 'a', 'status': 'Unmarked'},
              if (day < 28)
                (day.isEven ? 'old' : 'Helper'): {'status': 'Present'},
            },
          },
      };
      final sent = <String, String>{};
      final api = BackendApiService(
        baseUrl: baseUrl,
        client: MockClient((request) async {
          if (request.method == 'GET') {
            return http.Response(
              jsonEncode(
                request.url.queryParameters['kind'] == 'attendance' ? {} : db,
              ),
              200,
            );
          }
          expect(request.url.path, '/api/attendance/bulk');
          final body = jsonDecode(request.body);
          final day = body['date'];
          final marks = body['records']['p'] as Map;
          sent[day] = marks['a']['status'];
          db[day]['p'].addAll(marks);
          return http.Response('{}', 200);
        }),
      );
      addTearDown(api.dispose);
      final service = AttendanceService(null, api);
      final data = await service.loadMonth(month);
      final editor = MonthlyAttendanceEditor(data);
      final row = data.rows([patient], [stay], now: DateTime(2026, 10)).last;
      for (final day in data.dates.skip(16)) {
        expect(
          editor.status(row, day),
          'Unmarked',
          reason: 'Stored mark on $day',
        );
        editor.cycle(row, day);
        expect(editor.status(row, day), 'Present');
      }
      await editor.save(null, api);
      expect(sent, {for (final day in db.keys) day: 'Present'});
      for (final day in data.dates.skip(16).take(2)) {
        editor.edit(row, day, day.day.isEven ? 'Absent' : 'Unmarked');
      }
      await editor.save(null, api);
      expect(sent['2026-09-17'], 'Unmarked');
      expect(sent['2026-09-18'], 'Absent');
      final loaded = await service.loadMonth(month);
      final view = MonthlyAttendanceEditor(loaded);
      final fresh = loaded
          .rows([patient], [stay], now: DateTime(2026, 10))
          .last;
      for (final day in loaded.dates) {
        final stored =
            db[StayBilling.dateKey(day)]?['p']['a']['status'] ?? 'Unmarked';
        expect(view.status(fresh, day), stored, reason: 'Reloaded $day');
        expect(editor.status(row, day), stored, reason: 'Acknowledged $day');
      }
    },
  );

  test('V2 clearing an alias-only mark must send canonical Unmarked', () {
    final day = DateTime(2026, 9, 17);
    final row = AttendanceRow(
      patientId: 'p',
      patientName: 'Patient',
      admissionDate: day,
      attendantId: 'a',
      attendantName: 'Helper',
      room: '',
      intervals: [AttendanceInterval(day, day)],
    );
    final editor = MonthlyAttendanceEditor(
      MonthlyAttendanceData(day, {
        'attendant_attendance/daily/2026-09-17/p/Helper': {'status': 'Present'},
      }),
    );
    expect(editor.status(row, day), 'Present');
    editor.edit(row, day, 'Unmarked');
    expect(editor.patch[row.path(day)]?['status'], 'Unmarked');
    editor.edit(row, day, 'Present');
    expect(editor.dirty, isEmpty);
  });
  const rejection = 'The requested attendance day is outside this stay.';
  final firstCell = find.byWidgetPredicate(
    (widget) =>
        widget is Tooltip && widget.message?.startsWith('Helper • 01 ') == true,
  );

  Future<void> rejectSave(
    WidgetTester tester,
    Future<http.Response> Function(Uri) reload,
  ) async {
    var rejected = false;
    final api = BackendApiService(
      baseUrl: baseUrl,
      client: MockClient((request) async {
        if (request.url.path == '/api/stays') return http.Response('{}', 200);
        if (request.method == 'GET') {
          expect(request.url.path, '/api/attendance');
          if (rejected) return reload(request.url);
          return http.Response('{}', 200);
        }
        expect(request.url.path, '/api/attendance/bulk');
        rejected = true;
        return http.Response(jsonEncode({'message': rejection}), 400);
      }),
    );
    ServiceLocator().backendApiService = api;
    ServiceLocator().patientService = _Patients();
    ServiceLocator().roomService = RoomService(backendApiService: api);
    await tester.binding.setSurfaceSize(const Size(1400, 900));
    addTearDown(() async {
      ServiceLocator().dispose();
      await tester.binding.setSurfaceSize(null);
    });
    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: Attendance())),
    );
    await tester.pumpAndSettle();
    await tester.tap(
      find.descendant(of: firstCell, matching: find.byType(InkWell)),
    );
    await tester.pump();
    expect(find.text('P'), findsOneWidget);
    await tester.tap(find.text('Save Changes (1)'));
    await tester.pump();
  }

  testWidgets('T13 bulk 400 displays the server message', (tester) async {
    await rejectSave(tester, (_) async => http.Response('{}', 200));
    await tester.pumpAndSettle();
    expect(find.text('Save failed. $rejection'), findsOneWidget);
    expect(find.textContaining('postAttendanceBulk'), findsNothing);
    expect(find.text('P'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'T14 reloads both ranges before allowing edits and shows server state',
    (tester) async {
      final gate = Completer<void>();
      final reads = <String>[];
      final now = DateTime.now();
      final day = StayBilling.dateKey(DateTime(now.year, now.month));
      await rejectSave(tester, (uri) async {
        final q = uri.queryParameters;
        expect(q['startDate'], day);
        expect(
          q['endDate'],
          StayBilling.dateKey(DateTime(now.year, now.month + 1, 0)),
        );
        reads.add(q['kind']!);
        await gate.future;
        return http.Response(
          jsonEncode(
            q['kind'] == 'attendance'
                ? {}
                : {
                    day: {
                      'p': {
                        'a': {'status': 'Absent'},
                      },
                    },
                  },
          ),
          200,
        );
      });
      expect(reads, unorderedEquals(['attendance', 'attendant_attendance']));
      expect(find.byType(StickyAttendanceTable), findsNothing);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      gate.complete();
      await tester.pumpAndSettle();
      expect(find.text('Save Changes (0)'), findsOneWidget);
      expect(find.text('P'), findsNothing);
      expect(
        find.descendant(of: firstCell, matching: find.text('A')),
        findsOneWidget,
      );
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'a failed reload keeps the grid unavailable until Retry succeeds',
    (tester) async {
      var online = false;
      await rejectSave(
        tester,
        (_) async => http.Response('{}', online ? 200 : 503),
      );
      await tester.pumpAndSettle();
      expect(find.textContaining(rejection), findsOneWidget);
      expect(find.byType(StickyAttendanceTable), findsNothing);
      online = true;
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(firstCell, findsOneWidget);
      expect(find.text('P'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  test(
    'single save extracts a server message and falls back to the HTTP status',
    () async {
      for (final body in [
        jsonEncode({'message': rejection}),
        'not JSON',
      ]) {
        final api = BackendApiService(
          baseUrl: baseUrl,
          client: MockClient((_) async => http.Response(body, 400)),
        );
        addTearDown(api.dispose);
        await expectLater(
          api.postAttendance(date: '2026-01-01', patientId: 'p', payload: {}),
          throwsA(
            isA<BackendApiException>().having(
              (e) => e.serverMessage ?? 'HTTP ${e.statusCode}',
              'error',
              body.startsWith('{') ? rejection : 'HTTP 400',
            ),
          ),
        );
      }
    },
  );
}
