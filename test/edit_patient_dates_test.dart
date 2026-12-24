import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:ngo/models/patient_model.dart';
import 'package:ngo/screens/patients/widgets/edit_patient_dialog.dart';
import 'package:ngo/screens/patients/widgets/patient_form_components.dart';
import 'package:ngo/services/backend_api_service.dart';
import 'package:ngo/services/patient_service.dart';
import 'package:ngo/services/payment_service.dart';
import 'package:ngo/services/service_locator.dart';
import 'package:ngo/utils/pricing_helper.dart';

final _registration = DateTime(2026, 12, 13, 7, 41);
final _shift = DateTime(2026, 12, 14, 5, 50);
final _exit = DateTime(2026, 12, 20, 12);

class _Patients extends Fake implements PatientService {
  Map<String, dynamic>? saved;
  @override
  bool get isPostgres => true;
  @override
  Future<void> updatePatient(
    String patientId,
    Map<String, dynamic> updates,
  ) async {
    saved = updates;
  }
}

class _Api extends Fake implements BackendApiService {
  final writes = <String, Map<String, dynamic>>{};
  @override
  Future<Map<String, dynamic>> getSettingsCategory(String category) async => {};
  @override
  Future<Map<String, dynamic>> recalculateBilling(
    String patientId, {
    DateTime? checkoutAt,
  }) async => {};
  @override
  Future<Map<String, dynamic>> updateStay(
    String stayId,
    Map<String, dynamic> updates,
  ) async {
    writes[stayId] = updates;
    return {};
  }

  @override
  Stream<dynamic> stream(String path, {Duration? pollInterval}) {
    if (path == 'rooms') {
      return Stream.value({
        'room': {
          'roomNumber': '1D',
          'beds': [
            {
              'id': 'bed',
              'bedLabel': '1',
              'currentStayId': 'shifted',
              'status': 'occupied',
            },
          ],
        },
      });
    }
    final common = {
      'patientId': 'fixture',
      'cycleId': '${_registration.millisecondsSinceEpoch}',
      'expectedDischargeDate': _exit.millisecondsSinceEpoch,
    };
    return Stream.value({
      'first': {
        ...common,
        'status': 'completed',
        'roomType': 'lobby',
        'roomNumber': '1B Lobby 2',
        'admissionDate': _registration.millisecondsSinceEpoch,
        'completedAt': _shift.millisecondsSinceEpoch,
      },
      'shifted': {
        ...common,
        'status': 'active',
        'roomType': 'general',
        'roomId': 'room',
        'roomNumber': '1D',
        'bedId': 'bed',
        'bedLabel': '1',
        'admissionDate': _shift.millisecondsSinceEpoch,
      },
    });
  }
}

void main() {
  for (final change in [
    'diagnosis',
    'registration',
    'planned exit',
    'clear exit',
  ]) {
    testWidgets('shifted patient saves $change without echoing admission', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(1500, 1200);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final api = _Api();
      final patients = _Patients();
      final locator = ServiceLocator()
        ..initialize(projectId: 'test', apiKey: 'test')
        ..roomService = RoomService(backendApiService: api)
        ..paymentService = PaymentService(null, api)
        ..patientService = patients;
      addTearDown(locator.dispose);
      final patient = PatientModel.fromMap('fixture', {
        'fullName': 'Synthetic Patient',
        'status': 'active',
        'contactNumber': '0000000000',
        'dateOfBirth': DateTime(1980).millisecondsSinceEpoch,
        'gender': 'female',
        'medicalCondition': 'Initial',
        'admissionDate': _registration.millisecondsSinceEpoch,
        'registrationDate': _registration.millisecondsSinceEpoch,
        'exitDate': _exit.millisecondsSinceEpoch,
        'floor': 1,
        'roomId': 'room',
        'roomNumber': '1D',
      });
      var saved = false;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Builder(
              builder: (context) => TextButton(
                onPressed: () => showDialog<void>(
                  context: context,
                  builder: (_) => EditPatientDialog(
                    patient: patient,
                    onPatientUpdated: () => saved = true,
                  ),
                ),
                child: const Text('Open'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('Open'));
      await tester.pumpAndSettle();
      Finder field(String label) => find.descendant(
        of: find.byWidgetPredicate(
          (w) => w is PatientFormField && w.label == label,
        ),
        matching: find.byType(TextField),
      );
      if (change == 'diagnosis') {
        await tester.enterText(field('Diagnosis'), 'Updated');
      } else if (change == 'clear exit') {
        final ongoing = find.textContaining('No exit date');
        await tester.ensureVisible(ongoing);
        await tester.tap(ongoing);
      } else {
        final date = field(
          change == 'registration' ? 'Registration date' : 'Exit date',
        );
        await tester.ensureVisible(date);
        await tester.tap(date);
        await tester.pumpAndSettle();
        await tester.tap(
          find.text(change == 'registration' ? '12' : '21').last,
        );
        await tester.tap(find.text('OK'));
      }
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('Update patient'));
      await tester.tap(find.text('Update patient'));
      await tester.pumpAndSettle();
      expect(saved, isTrue);
      if (change == 'diagnosis') {
        expect(patients.saved!['medicalCondition'], 'Updated');
        expect(patients.saved!.containsKey('registrationDate'), isFalse);
        expect(patients.saved!.containsKey('exitDate'), isFalse);
      }
      if (change == 'registration') {
        expect(
          patients.saved!['registrationDate'],
          DateTime(2026, 12, 12, 7, 41).millisecondsSinceEpoch,
        );
      }
      if (change.endsWith('exit')) {
        expect(patients.saved!.containsKey('exitDate'), isTrue);
        final exit = change == 'clear exit' ? null : DateTime(2026, 12, 21, 12);
        expect(patients.saved!['exitDate'], exit?.millisecondsSinceEpoch);
        expect(api.writes.keys, ['shifted']);
        final patch = api.writes['shifted']!;
        expect(patch.containsKey('admissionDate'), isFalse);
        final days = PricingHelper.calculateStayDays(_shift, exit);
        expect(patch['durationDays'], days);
        final end = exit ?? _shift.add(Duration(days: days));
        expect(patch['expectedDischargeDate'], end.millisecondsSinceEpoch);
        expect(patch['expiryDate'], end.millisecondsSinceEpoch);
      } else {
        expect(api.writes, isEmpty);
      }
    });
  }
}
