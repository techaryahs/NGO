import 'package:excel/excel.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart' show DateTimeRange;
import 'package:intl/intl.dart';

import '../../../models/patient_model.dart';
import '../../../services/backend_api_service.dart';
import '../../../utils/bed_helper.dart';
import '../../../utils/stay_billing.dart';

/// Trailing calendar months, inclusive of the selected last day.
DateTimeRange attendancePeriodEnding(DateTime end, int months) {
  final previousMonthEnd = DateTime(end.year, end.month - months + 1, 0);
  final day = end.day.clamp(1, previousMonthEnd.day);
  return DateTimeRange(
    start: DateTime(end.year, end.month - months, day + 1),
    end: DateTime(end.year, end.month, end.day),
  );
}

class _WorkbookData {
  final List<PatientModel> patients;
  final String patientSheetName;
  final DateTimeRange? range;
  final patientDays = <String, dynamic>{};
  final attendantDays = <String, dynamic>{};

  _WorkbookData(this.patients, this.patientSheetName, this.range);
}

Future<List<int>> patientInfoWorkbook(
  List<PatientModel> patients,
  String statusLabel,
) => compute(
  _encodeWorkbook,
  _WorkbookData(patients, '$statusLabel Patients', null),
);

Future<List<int>> attendanceWorkbook(
  BackendApiService api,
  List<PatientModel> patients,
  DateTimeRange range,
) async {
  final data = _WorkbookData(patients, 'Patients', range);
  // Bound response sizes for a year of marks across the entire register.
  var first = range.start;
  while (!first.isAfter(range.end)) {
    final limit = DateTime(first.year, first.month, first.day + 30);
    final last = limit.isBefore(range.end) ? limit : range.end;
    Future<Map<String, dynamic>> read(String kind) => api.getAttendanceRange(
      kind: kind,
      startKey: StayBilling.dateKey(first),
      endKey: StayBilling.dateKey(last),
      allowCacheFallback: false,
    );
    final days = await Future.wait([
      read('attendance'),
      read('attendant_attendance'),
    ]);
    data.patientDays.addAll(days[0]);
    data.attendantDays.addAll(days[1]);
    first = DateTime(last.year, last.month, last.day + 1);
  }
  // Generate the sheets and ZIP bytes away from the desktop UI isolate.
  return compute(_encodeWorkbook, data);
}

String _displayPatientStatus(PatientModel patient) {
  final status = patient.status.toLowerCase();
  if (status == 'active' || status == 'paid') return 'Active';
  if (status == 'inactive') return 'Inactive';
  if (status == 'discharged') return 'Discharged';
  return patient.status;
}

String _formatPatientDate(DateTime? date) {
  if (date == null || date.millisecondsSinceEpoch == 0) return '';
  return DateFormat('dd/MM/yyyy').format(date);
}

String _formatAssignedBeds(PatientModel patient) {
  final beds = patient.bedLabels;
  if (beds == null || beds.isEmpty) return '';

  return beds
      .map(
        (bed) => BedHelper.getBedDisplayName(
          bed.toString().trim(),
          roomIdentifier: patient.roomNumber,
        ),
      )
      .toSet()
      .join(', ');
}

List<int> _encodeWorkbook(_WorkbookData request) {
  final selectedPatients = [...request.patients]
    ..sort((a, b) => a.fullName.compareTo(b.fullName));
  final currencyFmt = NumberFormat.currency(symbol: 'Rs ', decimalDigits: 0);
  final excel = Excel.createExcel();

  final patientSheet = excel[request.patientSheetName];
  excel.delete('Sheet1');
  patientSheet.appendRow([
    TextCellValue('Sr No'),
    TextCellValue('Patient Name'),
    TextCellValue('Patient ID'),
    TextCellValue('Registration Number'),
    TextCellValue('Status'),
    TextCellValue('Age'),
    TextCellValue('Gender'),
    TextCellValue('Date of Birth'),
    TextCellValue('Contact Number'),
    TextCellValue('Emergency Contact Name'),
    TextCellValue('Emergency Contact Number'),
    TextCellValue('Medical Condition'),
    TextCellValue('Room Number'),
    TextCellValue('Floor'),
    TextCellValue('Assigned Beds'),
    TextCellValue('Admission Date'),
    TextCellValue('Aadhaar Number'),
    TextCellValue('PAN Card Number'),
    TextCellValue('Notes'),
    TextCellValue('Total Amount'),
    TextCellValue('Paid Amount'),
    TextCellValue('Pending Amount'),
    TextCellValue('Payment Status'),
    TextCellValue('Attendants'),
  ]);

  for (int i = 0; i < selectedPatients.length; i++) {
    final patient = selectedPatients[i];
    final attendants = patient.attendants ?? [];
    final totalAmount = patient.advanceBilledAmount + patient.attendanceCharges;

    patientSheet.appendRow([
      TextCellValue('${i + 1}'),
      TextCellValue(patient.fullName),
      TextCellValue(patient.id),
      TextCellValue(patient.registrationNumber ?? ''),
      TextCellValue(_displayPatientStatus(patient)),
      TextCellValue('${patient.age} Years'),
      TextCellValue(patient.gender),
      TextCellValue(_formatPatientDate(patient.dateOfBirth)),
      TextCellValue(patient.contactNumber),
      TextCellValue(patient.emergencyContactName),
      TextCellValue(patient.emergencyContact),
      TextCellValue(patient.medicalCondition),
      TextCellValue(patient.roomNumber ?? ''),
      TextCellValue(patient.floor?.toString() ?? ''),
      TextCellValue(_formatAssignedBeds(patient)),
      TextCellValue(_formatPatientDate(patient.admissionDate)),
      TextCellValue(patient.aadhaarCardNumber ?? ''),
      TextCellValue(patient.panCardNumber ?? ''),
      TextCellValue(patient.notes ?? ''),
      TextCellValue(currencyFmt.format(totalAmount)),
      TextCellValue(currencyFmt.format(patient.totalPaidAmount ?? 0)),
      TextCellValue(currencyFmt.format(patient.currentDueAmount ?? 0)),
      TextCellValue(patient.paymentStatus ?? 'Pending'),
      TextCellValue(
        attendants.isEmpty
            ? 'N/A'
            : attendants.map((attendant) => attendant.name).join(', '),
      ),
    ]);
  }

  final attendantsSheet = excel['Attendants'];
  attendantsSheet.appendRow([
    TextCellValue('Patient Name'),
    TextCellValue('Patient ID'),
    TextCellValue('Sr No'),
    TextCellValue('Name'),
    TextCellValue('Age'),
    TextCellValue('Relation'),
    TextCellValue('Aadhaar Number'),
  ]);

  for (final patient in selectedPatients) {
    final attendants = patient.attendants ?? [];
    if (attendants.isEmpty) {
      attendantsSheet.appendRow([
        TextCellValue(patient.fullName),
        TextCellValue(patient.id),
        TextCellValue(''),
        TextCellValue('N/A'),
        TextCellValue(''),
        TextCellValue(''),
        TextCellValue(''),
      ]);
      continue;
    }

    for (int i = 0; i < attendants.length; i++) {
      final attendant = attendants[i];
      attendantsSheet.appendRow([
        TextCellValue(patient.fullName),
        TextCellValue(patient.id),
        TextCellValue('${i + 1}'),
        TextCellValue(attendant.name),
        TextCellValue(
          attendant.age != null && attendant.age!.trim().isNotEmpty
              ? attendant.age!
              : 'N/A',
        ),
        TextCellValue(
          attendant.relation != null && attendant.relation!.trim().isNotEmpty
              ? attendant.relation!
              : 'N/A',
        ),
        TextCellValue(attendant.aadhaarNumber ?? ''),
      ]);
    }
  }

  if (request.range != null) _appendAttendance(excel, request);
  excel.setDefaultSheet(request.patientSheetName);
  final bytes = excel.encode();

  if (bytes == null) {
    throw Exception('Could not create Excel file');
  }

  return bytes;
}

String? _mark(dynamic value) =>
    switch (value is Map ? value['status'] : value) {
      'Present' => 'P',
      'Absent' => 'A',
      _ => null,
    };

void _appendAttendance(Excel excel, _WorkbookData data) {
  final range = data.range!;
  final days = <String>[
    for (
      var d = range.start;
      !d.isAfter(range.end);
      d = DateTime(d.year, d.month, d.day + 1)
    )
      StayBilling.dateKey(d),
  ];
  final patients = excel['Patient Attendance'];
  final attendants = excel['Attendant Attendance'];
  for (final sheet in [patients, attendants]) {
    final columns = [
      'Registration Number',
      'Patient Name',
      if (sheet == attendants) 'Attendant Name',
    ];
    sheet.appendRow([...columns, ...days].map(TextCellValue.new).toList());
    for (var i = 0; i < columns.length + days.length; i++) {
      sheet.setColumnWidth(i, i < columns.length ? 24 : 14);
    }
  }
  bool hasRecords(Map<String, dynamic> records) => days.any(
    (day) => records[day] is Map && (records[day] as Map).isNotEmpty,
  );
  if (!hasRecords(data.patientDays) && !hasRecords(data.attendantDays)) return;

  final present = TextCellValue('P'), absent = TextCellValue('A');
  void writeRow(Sheet sheet, List<String> labels, Map<int, String> marks) {
    final row = sheet.maxRows;
    sheet.appendRow(labels.map(TextCellValue.new).toList());
    // An unwritten cell is a true Excel blank, including on sparse year exports.
    for (final mark in marks.entries) {
      sheet.updateCell(
        CellIndex.indexByColumnRow(
          columnIndex: labels.length + mark.key,
          rowIndex: row,
        ),
        mark.value == 'P' ? present : absent,
      );
    }
  }

  for (final patient in data.patients) {
    final labels = [patient.registrationNumber ?? '', patient.fullName];
    final patientMarks = <int, String>{};
    final names = <String, String>{};
    final legacyKeys = <String, Set<String>>{};
    final marks = <String, Map<int, String>>{};
    for (final (index, person)
        in (patient.attendants ?? const <AttendantModel>[]).indexed) {
      final id = person.id ?? 'roster:$index';
      names[id] = person.name;
      final safeName = person.name.replaceAll(RegExp(r'[.#$\[\]/]'), '_');
      for (final name in {person.name, safeName}) {
        legacyKeys.putIfAbsent(name, () => {}).add(id);
      }
    }
    for (final (index, day) in days.indexed) {
      final status = _mark(data.patientDays[day]?[patient.id]);
      if (status != null) patientMarks[index] = status;
      final people = data.attendantDays[day]?[patient.id];
      if (people is! Map) continue;
      void add(String key, dynamic value) {
        final id = value is Map ? value['attendantId']?.toString() : null;
        final name = value is Map ? value['attendantName']?.toString() : null;
        final identity =
            id ??
            (names.containsKey(key)
                ? key
                : legacyKeys[key]?.singleOrNull ?? key);
        // A canonical clear outranks a leftover name/alias mark in either
        // JSON key order, just as it does in the monthly editor.
        if (identity != key && people.containsKey(identity)) return;
        names.putIfAbsent(identity, () => name ?? key);
        final mark = _mark(value);
        if (mark != null) marks.putIfAbsent(identity, () => {})[index] = mark;
      }

      if (people.containsKey('status') &&
          (people['attendantId'] ?? people['attendantName']) != null) {
        add(
          (people['attendantId'] ?? people['attendantName']).toString(),
          people,
        );
      } else {
        for (final entry in people.entries) {
          add(entry.key.toString(), entry.value);
        }
      }
    }
    writeRow(patients, labels, patientMarks);
    for (final entry in names.entries) {
      writeRow(attendants, [
        ...labels,
        entry.value,
      ], marks[entry.key] ?? const {});
    }
  }
}
