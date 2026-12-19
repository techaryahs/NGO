import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:intl/intl.dart';
import 'package:ngo/screens/patients/patients_screen.dart';
import 'package:ngo/services/backend_api_service.dart';
import 'package:ngo/services/patient_service.dart';
import 'package:ngo/services/service_locator.dart';

void main() {
  testWidgets(
    'admission date filters all cursor pages even if the API ignores it',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(1400, 960));
      addTearDown(() async {
        ServiceLocator().dispose();
        await tester.binding.setSurfaceSize(null);
      });

      final date = DateTime(2026, 4, 30);
      final nextDay = DateTime(2026, 5);
      final format = DateFormat('d MMM yyyy');
      final label = format.format(date);
      final requests = <Map<String, String>>[];
      Map<String, dynamic> patient(
        String name,
        DateTime admission,
        String status,
      ) => {
        'fullName': name,
        'searchKey': name.toLowerCase(),
        'contactNumber': '5551234',
        'admissionDate': admission.millisecondsSinceEpoch,
        'status': status,
      };
      final api = BackendApiService(
        baseUrl: 'https://example.test/api',
        getAuthToken: () async => 'synthetic',
        client: MockClient((request) async {
          if (request.url.path != '/api/patients') {
            return http.Response('{}', 200);
          }
          final query = request.url.queryParameters;
          requests.add(query);
          if (!query.containsKey('admissionFrom')) {
            return http.Response(
              jsonEncode({'outside': patient('Other day', nextDay, 'active')}),
              200,
            );
          }
          if (!query.containsKey('cursor')) {
            return http.Response(
              jsonEncode({
                'outside': patient('Other day', nextDay, 'active'),
                'first': patient(
                  'First page',
                  DateTime(2026, 4, 30, 20),
                  'discharged',
                ),
              }),
              200,
              headers: {
                'x-pagination-mode': 'cursor',
                'x-next-cursor': 'next-page',
              },
            );
          }
          return http.Response(
            jsonEncode({
              'second': patient('Second page', date, 'Paid'),
              'earlier': patient(
                'Earlier day',
                DateTime(2026, 4, 29),
                'active',
              ),
            }),
            200,
            headers: {'x-pagination-mode': 'cursor'},
          );
        }),
      );
      ServiceLocator().backendApiService = api;
      ServiceLocator().patientService = PatientService(backendApiService: api);
      ServiceLocator().roomService = RoomService(backendApiService: api);

      await tester.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (context) => MediaQuery(
              // The test font is wider than the app font in fixed-width buttons.
              data: MediaQuery.of(
                context,
              ).copyWith(textScaler: const TextScaler.linear(0.6)),
              child: const PatientsScreen(),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Other day'), findsOneWidget);
      expect(requests, hasLength(1));

      await tester.tap(find.text('Active').first);
      await tester.enterText(find.byType(TextField), '5551234');
      await tester.tap(find.text('Admitted on: Any date'));
      await tester.pumpAndSettle();
      final picker = find.byType(DatePickerDialog);
      final localizations = MaterialLocalizations.of(tester.element(picker));
      await tester.tap(find.byTooltip(localizations.inputDateModeButtonLabel));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.descendant(of: picker, matching: find.byType(TextField)),
        localizations.formatCompactDate(date),
      );
      await tester.tap(find.text(localizations.okButtonLabel));
      await tester.pumpAndSettle();

      expect(requests, hasLength(3));
      for (final query in requests.skip(1)) {
        expect(query['admissionFrom'], '${date.millisecondsSinceEpoch}');
        expect(query['admissionTo'], '${nextDay.millisecondsSinceEpoch}');
      }
      expect(requests[1]['offset'], '0');
      expect(requests[1]['cursor'], isNull);
      expect(requests[2]['cursor'], 'next-page');
      expect(find.text('Admitted: $label'), findsOneWidget);
      expect(find.text('Admitted $label'), findsOneWidget);
      expect(find.text('Second page'), findsOneWidget);
      expect(find.text('First page'), findsNothing);
      expect(find.text('Other day'), findsNothing);
      expect(find.text('Earlier day'), findsNothing);

      await tester.enterText(find.byType(TextField), 'missing');
      await tester.pumpAndSettle();
      expect(find.text('No patients admitted on $label'), findsOneWidget);
      expect(requests, hasLength(3));
      await tester.enterText(find.byType(TextField), '5551234');
      await tester.tap(find.byTooltip('Clear admission date'));
      await tester.pumpAndSettle();

      expect(requests, hasLength(4));
      expect(requests.last, requests.first);
      expect(find.text('Admitted on: Any date'), findsOneWidget);
      expect(find.text('Other day'), findsOneWidget);
      expect(find.text('Second page'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
