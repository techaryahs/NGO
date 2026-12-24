import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:ngo/models/patient_model.dart';
import 'package:ngo/screens/patients/patient_profile_screen.dart';

void main() {
  final current = DateTime.utc(2026, 12, 13).millisecondsSinceEpoch;
  final previous = DateTime.utc(2026, 7, 1).millisecondsSinceEpoch;

  Future<void> profile(
    WidgetTester tester, {
    required int total,
    required int paid,
    int? staleTotal,
    int? staleDue,
    int? stalePaid,
    int priorRefund = 0,
  }) async {
    final patient = PatientModel.fromMap('fixture', {
      'fullName': 'Synthetic Patient',
      'status': 'active',
      'admissionDate': current,
      'advanceBilledAmount': staleTotal ?? total,
      'totalPaidAmount': stalePaid ?? paid,
      'currentDueAmount': staleDue ?? total - paid,
      'financialReconciliation': {
        'required': false,
        'accountNetPaid': paid + 800 + priorRefund,
      },
      'admissionBalances': {
        '$previous': {
          'total': 800,
          'netPaid': 800 + priorRefund,
          'due': 0,
          'finalized': true,
          'refundDue': priorRefund,
          'refundEligible': true,
        },
        '$current': {
          'total': total,
          'netPaid': paid,
          'due': total - paid,
          'refundDue': 0,
          'reconciliationRequired': false,
        },
      },
    });
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: buildPatientOverviewForTesting(patient, onRecordPayment: () {}),
        ),
      ),
    );
  }

  void summary(String total, String paid, String pending, String status) {
    for (final entry in {
      'TOTAL AMOUNT': total,
      'PAID AMOUNT': paid,
      'PENDING AMOUNT': pending,
      'PAYMENT STATUS': status,
    }.entries) {
      final field = find
          .ancestor(of: find.text(entry.key), matching: find.byType(Column))
          .first;
      expect(
        find.descendant(of: field, matching: find.text(entry.value)),
        findsOneWidget,
        reason: entry.key,
      );
    }
  }

  testWidgets('settled prior cycle leaves a zero current cycle Paid', (
    tester,
  ) async {
    await profile(tester, total: 0, paid: 0, staleTotal: 800, staleDue: 800);
    summary('₹0', '₹0', '₹0', 'Paid');
    expect(find.textContaining('Account net receipts: ₹800'), findsOneWidget);
    expect(find.text('₹800'), findsNothing);
    expect(
      tester
          .widget<FilledButton>(
            find.ancestor(
              of: find.text('Record Payment'),
              matching: find.byWidgetPredicate((w) => w is FilledButton),
            ),
          )
          .onPressed,
      isNull,
    );
  });
  testWidgets('current cycle partial payment keeps the outstanding due', (
    tester,
  ) async {
    await profile(tester, total: 1200, paid: 400);
    summary('₹1,200', '₹400', '₹800', 'Partially Paid');
  });
  testWidgets('repaired 64-day cycle shows Paid without a refund banner', (
    tester,
  ) async {
    await profile(tester, total: 24400, paid: 24400, staleTotal: 0);
    summary('₹24,400', '₹24,400', '₹0', 'Paid');
    expect(find.textContaining('refund due'), findsNothing);
  });
  testWidgets('prior receipts and refund stay out of the current summary', (
    tester,
  ) async {
    await profile(
      tester,
      total: 200,
      paid: 0,
      stalePaid: 900,
      priorRefund: 100,
    );
    summary('₹200', '₹0', '₹200', 'Unpaid');
    expect(find.textContaining('refund due'), findsNothing);
  });
}
