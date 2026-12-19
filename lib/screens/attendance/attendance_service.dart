import 'package:flutter/foundation.dart';

import '../../models/patient_model.dart';
import '../../models/stay_model.dart';
import '../../services/backend_api_service.dart';
import '../../services/firebase_rtdb_rest_service.dart';
import '../../services/service_locator.dart';
import '../../utils/pricing_helper.dart';
import '../../utils/stay_billing.dart';

enum AttendanceSort { name, newestFirst }

class AttendanceInterval {
  final DateTime start;
  final DateTime end;
  const AttendanceInterval(this.start, this.end);
  bool contains(DateTime date) => !date.isBefore(start) && !date.isAfter(end);
}

class AttendantAttendanceSummary {
  final String name;
  int present = 0;
  int absent = 0;
  AttendantAttendanceSummary(this.name);

  void add(dynamic status) {
    if (status == 'Present') present++;
    if (status == 'Absent') absent++;
  }
}

class AttendanceRow {
  final String patientId;
  final String patientName;
  final DateTime admissionDate;
  final String? registrationNumber;
  final String? attendantName;
  final String? attendantId;
  final bool allowLegacyNameFallback;
  final bool identityUnresolved;
  final Map<String, List<String>> markPaths;
  final String room;
  final List<AttendanceInterval> intervals;
  const AttendanceRow({
    required this.patientId,
    required this.patientName,
    required this.admissionDate,
    this.registrationNumber,
    this.attendantName,
    this.attendantId,
    this.allowLegacyNameFallback = true,
    this.identityUnresolved = false,
    this.markPaths = const {},
    required this.room,
    required this.intervals,
  });
  bool get isAttendant => attendantName != null;
  String get name => attendantName ?? patientName;
  String get displayName {
    if (isAttendant) {
      return '$attendantName${identityUnresolved ? ' (identity Pending)' : ''}';
    }
    if (registrationNumber != null && registrationNumber!.trim().isNotEmpty) {
      return '$patientName (#$registrationNumber)';
    }
    return patientName;
  }

  bool enabled(DateTime date) =>
      !identityUnresolved &&
      intervals.any((interval) => interval.contains(StayBilling.day(date)));
  String path(DateTime date) {
    final key = StayBilling.dateKey(date);
    if (!isAttendant) return 'attendance/daily/$key/$patientId';
    return 'attendant_attendance/daily/$key/$patientId/${safeKey(attendantId ?? attendantName!)}';
  }

  static String safeKey(String name) =>
      name.replaceAll(RegExp(r'[.#$\[\]/]'), '_');
}

class MonthlyAttendanceData {
  final DateTime month;
  final Map<String, Map<String, dynamic>> records;
  final AttendanceSort sort;
  MonthlyAttendanceData(
    this.month,
    this.records, {
    this.sort = AttendanceSort.name,
  });
  List<DateTime> get dates => List.generate(
    DateTime(month.year, month.month + 1, 0).day,
    (index) => DateTime(month.year, month.month, index + 1),
  );

  List<AttendanceRow> rows(
    List<PatientModel> patients,
    List<StayModel> stays, {
    DateTime? now,
  }) {
    final first = dates.first;
    final last = dates.last;
    final today = StayBilling.kolkataDay(now ?? DateTime.now());
    final result = <AttendanceRow>[];
    final byPatient = <String, List<StayModel>>{};
    final recordsByPatient =
        <String, List<MapEntry<String, Map<String, dynamic>>>>{};
    for (final entry in records.entries) {
      final parts = entry.key.split('/');
      if (parts.length >= 5 && parts.first == 'attendant_attendance') {
        recordsByPatient.putIfAbsent(parts[3], () => []).add(entry);
      }
    }
    for (final stay in stays.where((stay) => stay.status != 'cancelled')) {
      byPatient.putIfAbsent(stay.patientId, () => []).add(stay);
    }
    final sorted = [...patients]
      ..sort((a, b) {
        if (sort == AttendanceSort.newestFirst) {
          final cmp = b.admissionDate.compareTo(a.admissionDate);
          if (cmp != 0) return cmp;
        }
        final cmp = a.fullName.toLowerCase().compareTo(
          b.fullName.toLowerCase(),
        );
        if (cmp != 0) return cmp;
        final regA = int.tryParse(a.registrationNumber ?? '') ?? 0;
        final regB = int.tryParse(b.registrationNumber ?? '') ?? 0;
        if (regA != 0 && regB != 0) return regA.compareTo(regB);
        return (a.registrationNumber ?? '').compareTo(
          b.registrationNumber ?? '',
        );
      });
    for (final patient in sorted) {
      final intervals = <AttendanceInterval>[];
      final attendantIntervals = <String, List<AttendanceInterval>>{};
      final attendantNames = <String, String>{};
      final pending = <String>{};
      final paths = <String, Map<String, List<String>>>{};
      final patientStays = byPatient[patient.id] ?? const <StayModel>[];
      final roster =
          patient.attendants?.map((person) => person.toMap()).toList() ??
          const <Map>[];
      final snapshotsByCycle = <String, List<Map>>{};
      for (final stay in patientStays) {
        final people = stay.patientSnapshot['attendants'];
        if (people is List) {
          snapshotsByCycle
              .putIfAbsent(StayBilling.cycleFor(stay, patient), () => [])
              .addAll(people.whereType<Map>());
        }
      }
      final snapshots = snapshotsByCycle.values.expand((people) => people);
      final aliases = <String, String>{};
      for (final person in snapshots) {
        final id = person['id']?.toString();
        if (id == null) continue;
        final canonical = _rosterId(person, roster) ?? id;
        if (canonical != id) aliases[id] = canonical;
        final stored = person['identityAliases'];
        if (stored is List) {
          for (final alias in stored.whereType<String>()) {
            aliases[alias] = canonical;
          }
        }
      }

      String? canonicalId(Map person) =>
          aliases[person['id']] ??
          _rosterId(person, roster) ??
          person['id']?.toString();
      final namesToIds = <String, Set<String>>{};
      final ids = <String>{};
      final rosterById = {
        for (final person in roster)
          if (person['id'] != null) person['id']: person,
      };
      for (final person in [...roster, ...snapshots]) {
        final name = person['name']?.toString();
        final id = canonicalId(person);
        if (id == null || name == null) continue;
        ids.add(id);
        namesToIds.putIfAbsent(AttendanceRow.safeKey(name), () => {}).add(id);
      }

      final rooms = <String>{};
      void include(
        DateTime start,
        DateTime end,
        Iterable<Map> people,
        String room,
        String stayId,
      ) {
        final period = PricingHelper.attendancePeriod(start, end);
        final interval = AttendanceInterval(period.start, period.end);
        if (interval.end.isBefore(first) || interval.start.isAfter(last)) {
          return;
        }
        intervals.add(interval);
        if (room.isNotEmpty) rooms.add(room);
        final associations = people.toList();
        for (final (index, person) in associations.indexed) {
          final name = person['name']?.toString() ?? '';
          if (name.trim().isEmpty) continue;
          final id = canonicalId(person);
          final sameName = namesToIds[AttendanceRow.safeKey(name)];
          final ambiguous =
              id == null &&
              ((sameName?.length ?? 0) > 1 ||
                  associations
                          .where(
                            (p) => p['name'] == name && canonicalId(p) == null,
                          )
                          .length >
                      1);
          final key = id ?? (ambiguous ? 'unresolved_${stayId}_$index' : name);
          if (ambiguous) pending.add(key);
          attendantNames[key] = rosterById[id]?['name']?.toString() ?? name;
          // Membership determines visibility. Only the interval enables cells.
          final windows = attendantIntervals.putIfAbsent(key, () => []);
          final from = DateTime.tryParse(person['startDate']?.toString() ?? '');
          final through = DateTime.tryParse(
            person['endDate']?.toString() ?? '',
          );
          final eligible = AttendanceInterval(
            from != null && from.isAfter(interval.start)
                ? from
                : interval.start,
            through != null && through.isBefore(interval.end)
                ? through
                : interval.end,
          );
          if (!eligible.end.isBefore(eligible.start) &&
              !eligible.end.isBefore(first) &&
              !eligible.start.isAfter(last)) {
            windows.add(eligible);
          }
        }
      }

      for (final stay in patientStays) {
        final cycle = StayBilling.cycleFor(stay, patient);
        final current = cycle == StayBilling.currentCycle(patient);
        final ongoing =
            stay.isActive &&
            current &&
            patient.status.toLowerCase() != 'discharged';
        final planned = patient.exitDate == null
            ? null
            : StayBilling.kolkataDay(patient.exitDate!);
        final end = ongoing
            ? planned != null && planned.isAfter(today)
                  ? planned
                  : today
            : stay.completedAt ??
                  (current ? patient.dischargeDate : null) ??
                  stay.updatedAt;
        final snapshot = stay.patientSnapshot['attendants'];
        final people = snapshot is List
            ? snapshot.whereType<Map>().toList()
            : <Map>[];
        // A transfer may have recorded a window only on another segment of
        // this episode. Prefer the segment's own association when available.
        String? identity(Map person) =>
            canonicalId(person) ?? person['name']?.toString();
        final represented = people.map(identity).toSet();
        for (final person in snapshotsByCycle[cycle] ?? const <Map>[]) {
          if (person['startDate'] == null && person['endDate'] == null) {
            continue;
          }
          final id = identity(person);
          if (id != null && represented.add(id)) people.add(person);
        }
        if (snapshot is! List || ongoing) {
          final Iterable<Map> fallback = current
              ? roster
              : stay.attendantLabels.map(
                  (name) => {'name': name.replaceFirst(RegExp(r' \(.*\)$'), '')},
                );
          people.addAll(
            fallback.where((person) => !represented.contains(identity(person))),
          );
        }
        include(stay.admissionDate, end, people, stay.roomNumber, stay.id);
      }
      if (patientStays.isEmpty) {
        include(
          patient.registrationDate ?? patient.admissionDate,
          patient.status.toLowerCase() == 'discharged'
              ? patient.dischargeDate ?? patient.exitDate ?? today
              : patient.exitDate != null &&
                    StayBilling.kolkataDay(patient.exitDate!).isAfter(today)
              ? StayBilling.kolkataDay(patient.exitDate!)
              : today,
          roster,
          patient.roomNumber ?? patient.lobby ?? '',
          '',
        );
      }
      if (intervals.isEmpty) continue;
      // Historical attendance may contain an attendant no longer in today's roster.
      for (final entry in recordsByPatient[patient.id] ?? const []) {
        final parts = entry.key.split('/');
        final date = DateTime.tryParse(parts[2]);
        final name = (entry.value['attendantName'] ?? entry.value['name'])
            ?.toString();
        if (date == null ||
            !intervals.any((interval) => interval.contains(date))) {
          continue;
        }
        final rawId = entry.value['attendantId']?.toString() ?? parts[4];
        final key = aliases[rawId] ?? rawId;
        final matches = namesToIds[AttendanceRow.safeKey(name ?? rawId)];
        final matchedId = _rosterId({
          'name': name,
          'aadhaarNumber':
              entry.value['aadhaarNumber'] ?? entry.value['aadhaar_number'],
        }, roster);
        final rosterId = aliases[matchedId] ?? matchedId;
        if (!ids.contains(key) &&
            rosterId == null &&
            (matches?.length ?? 0) > 1) {
          continue;
        }
        final identity = ids.contains(key)
            ? key
            : rosterId ?? matches?.singleOrNull ?? key;
        if (!attendantIntervals.containsKey(identity)) {
          if (attendantNames.containsKey(identity) ||
              name == null ||
              pending.any((key) => attendantNames[key] == name)) {
            continue;
          }
          attendantIntervals[identity] = intervals;
          attendantNames[identity] = name;
        }
        paths
            .putIfAbsent(identity, () => {})
            .putIfAbsent(parts[2], () => [])
            .add(entry.key);
      }
      if (pending.isNotEmpty) {
        debugPrint(
          'Unresolved attendant identities for ${patient.id}: ${pending.length}',
        );
      }
      final room = rooms.join(', ');
      result.add(
        AttendanceRow(
          patientId: patient.id,
          patientName: patient.fullName,
          admissionDate: patient.admissionDate,
          registrationNumber: patient.registrationNumber,
          room: room,
          intervals: intervals,
        ),
      );
      for (final entry in attendantIntervals.entries) {
        result.add(
          AttendanceRow(
            patientId: patient.id,
            patientName: patient.fullName,
            admissionDate: patient.admissionDate,
            registrationNumber: patient.registrationNumber,
            attendantName: attendantNames[entry.key] ?? entry.key,
            attendantId: entry.key == attendantNames[entry.key]
                ? null
                : entry.key,
            identityUnresolved: pending.contains(entry.key),
            markPaths: paths[entry.key] ?? const {},
            allowLegacyNameFallback:
                (namesToIds[AttendanceRow.safeKey(attendantNames[entry.key] ?? '')]?.length ?? 0) <= 1 &&
                attendantNames.values
                    .where((name) => name == attendantNames[entry.key])
                    .length ==
                1,
            room: room,
            intervals: entry.value,
          ),
        );
      }
    }
    return result;
  }
}

String? _rosterId(Map person, List<Map> roster) {
  final id = person['id'];
  if (id != null && roster.any((row) => row['id'] == id)) return id.toString();
  String aadhaar(Map row) =>
      (row['aadhaarNumber'] ?? '').toString().replaceAll(RegExp(r'\s'), '');
  final number = aadhaar(person);
  final byName = roster
      .where((row) => row['name'] == person['name'])
      .singleOrNull;
  if (byName != null &&
      (number.isEmpty ||
          aadhaar(byName).isEmpty ||
          aadhaar(byName) == number)) {
    return byName['id']?.toString();
  }
  if (number.isEmpty) return null;
  return roster
      .where((row) => aadhaar(row) == number)
      .singleOrNull?['id']
      ?.toString();
}

/// A screen-local editing buffer. No network request occurs on a cell edit.
class MonthlyAttendanceEditor {
  final MonthlyAttendanceData data;
  final Map<String, Map<String, dynamic>> dirty = {};
  bool saving = false;
  MonthlyAttendanceEditor(this.data);
  Map<String, dynamic>? _storedRecord(AttendanceRow row, DateTime date) {
    final path = row.path(date);
    final current = data.records[path];
    // Bulk saves merge keys. A canonical Unmarked is an explicit clear,
    // even if an obsolete alias still has a Present record for this day.
    if (current != null) return current;
    if (!row.isAttendant) return null;
    final day = StayBilling.dateKey(date);
    final marks = (row.markPaths[day] ?? const [])
        .map((path) => data.records[path])
        .nonNulls;
    final legacy =
        row.attendantId != null && row.allowLegacyNameFallback
        ? data.records['attendant_attendance/daily/$day/${row.patientId}/${AttendanceRow.safeKey(row.attendantName!)}']
        : null;
    final known = [
      ...marks,
      if (legacy != null) legacy,
    ];
    return known.where((mark) => mark['status'] == 'Present').firstOrNull ??
        known.where((mark) => mark['status'] == 'Absent').firstOrNull ??
        known.firstOrNull;
  }

  String status(AttendanceRow row, DateTime date) =>
      (dirty[row.path(date)] ?? _storedRecord(row, date))?['status']?.toString() ??
      'Unmarked';

  void cycle(AttendanceRow row, DateTime date) {
    // Resolve at tap time so a second tap sees the previous unsaved edit.
    edit(row, date, switch (status(row, date)) {
      'Present' => 'Absent',
      'Absent' => 'Unmarked',
      _ => 'Present',
    });
  }
  bool isDirty(AttendanceRow row, DateTime date) =>
      dirty.containsKey(row.path(date));
  void edit(AttendanceRow row, DateTime date, String status) {
    if (saving || !row.enabled(date)) return;
    if (!const {'Present', 'Absent', 'Unmarked'}.contains(status)) {
      throw ArgumentError('Invalid attendance status');
    }
    final path = row.path(date);
    final stored = _storedRecord(row, date);
    if ((stored?['status'] ?? 'Unmarked') == status) {
      dirty.remove(path);
      return;
    }
    dirty[path] = {
      ...?stored,
      'patientId': row.patientId,
      'patientName': row.patientName,
      if (row.isAttendant) 'attendantName': row.attendantName,
      if (row.attendantId != null) 'attendantId': row.attendantId,
      'date': StayBilling.dateKey(date),
      'status': status,
      'source': 'manual',
    };
  }

  Map<String, dynamic> get patch => {
    for (final entry in dirty.entries)
      entry.key: {
        ...entry.value,
        'timestamp': DateTime.now().toIso8601String(),
      },
  };
  Set<String> get affectedPatientIds =>
      dirty.values.map((record) => record['patientId'] as String).toSet();
  Future<Set<String>> save([
    FirebaseRTDBRestService? db,
    BackendApiService? backendApi,
  ]) async {
    if (saving || dirty.isEmpty) return {};
    saving = true;
    final submitted = Map<String, Map<String, dynamic>>.from(dirty);
    final affected = affectedPatientIds;
    final currentPatch = patch;
    final usePostgres = backendApi != null || db == null;
    try {
      if (usePostgres) {
        final api = backendApi ?? ServiceLocator().backendApiService;
        final groups = <String, Map<String, dynamic>>{};
        currentPatch.forEach((path, val) {
          if (val is Map) {
            final parts = path.split('/');
            final kind = parts[0];
            final date = parts[2];
            final patientId = parts[3];
            final groupKey = '$kind|$date';
            final recordsForDate = groups.putIfAbsent(
              groupKey,
              () => <String, dynamic>{},
            );
            if (kind == 'attendant_attendance' && parts.length > 4) {
              final attKey = parts[4];
              final attMap =
                  recordsForDate.putIfAbsent(
                        patientId,
                        () => <String, dynamic>{},
                      )
                      as Map<String, dynamic>;
              attMap[attKey] = Map<String, dynamic>.from(val);
            } else {
              recordsForDate[patientId] = Map<String, dynamic>.from(val);
            }
          }
        });
        for (final entry in groups.entries) {
          final parts = entry.key.split('|');
          await api.postAttendanceBulk(
            kind: parts[0],
            date: parts[1],
            records: entry.value,
          );
        }
      } else {
        // REST PATCH also updates partitioned SQLite and targeted shared streams.
        await db.patch('', currentPatch);
      }
      data.records.addAll(submitted);
      for (final entry in submitted.entries) {
        if (identical(dirty[entry.key], entry.value)) dirty.remove(entry.key);
      }
      return affected;
    } finally {
      saving = false;
    }
  }
}

class AttendanceService {
  /// Summarize each day by identity, matching billing's ID-first, unique-name
  /// fallback. The caller supplies only the admission's requested date range.
  static List<AttendantAttendanceSummary> attendantSummary(
    Map<String, dynamic> dates,
    List<AttendantModel> roster, {
    String? startDate,
    String? endDate,
  }) {
    final summaries = <String, AttendantAttendanceSummary>{};
    final rosterKeys = <String>[];
    for (var i = 0; i < roster.length; i++) {
      final person = roster[i];
      final identity = person.id ?? 'roster:$i';
      rosterKeys.add(identity);
      summaries[identity] = AttendantAttendanceSummary(person.name);
    }
    for (final entry in dates.entries) {
      if ((startDate != null && entry.key.compareTo(startDate) < 0) ||
          (endDate != null && entry.key.compareTo(endDate) > 0)) {
        continue;
      }
      final raw = entry.value;
      if (raw is! Map) continue;
      final marks = <String, Map>{};
      final directKeys = <String>{};
      raw.forEach((key, value) {
        if (value is Map) {
          final identity = (value['attendantId'] ?? key).toString();
          final direct = key.toString() == identity;
          if (direct || !directKeys.contains(identity)) marks[identity] = value;
          if (direct) directKeys.add(identity);
        }
      });
      final consumed = <String>{};
      for (var i = 0; i < roster.length; i++) {
        final person = roster[i];
        final unique = roster.where((p) => p.name == person.name).length == 1;
        final safeName = AttendanceRow.safeKey(person.name);
        final id = person.id;
        final mark =
            (id == null ? null : marks[id]) ??
            (unique ? marks[person.name] ?? marks[safeName] : null);
        if (id != null) consumed.add(id);
        if (unique) consumed.addAll([person.name, safeName]);
        if (mark != null) summaries[rosterKeys[i]]!.add(mark['status']);
      }
      for (final entry in marks.entries) {
        if (consumed.contains(entry.key)) continue;
        final name = entry.value['attendantName']?.toString() ?? entry.key;
        summaries
            .putIfAbsent(
              'historical:${entry.key}',
              () => AttendantAttendanceSummary(name),
            )
            .add(entry.value['status']);
      }
    }
    return summaries.values.toList();
  }

  final FirebaseRTDBRestService? _db;
  final BackendApiService? _backendApi;
  AttendanceService([this._db, this._backendApi]);

  /// Project the same stored daily map used by the monthly grid into a profile.
  /// Missing days stay absent from the map and are displayed as Unmarked.
  static Map<String, Map<String, dynamic>> patientRecords(
    dynamic daily,
    String patientId,
  ) => {
    if (daily is Map)
      for (final day in daily.entries)
        if (day.value is Map && day.value[patientId] is Map)
          day.key.toString(): Map<String, dynamic>.from(day.value[patientId]),
  };

  static ({int present, int absent, int total, double percentage}) summary(
    Iterable<Map<String, dynamic>> records,
  ) {
    final marks = records.toList();
    final present = marks.where((r) => r['status'] == 'Present').length;
    final absent = marks.where((r) => r['status'] == 'Absent').length;
    final total = present + absent;
    return (
      present: present,
      absent: absent,
      total: total,
      percentage: total == 0 ? 0 : present * 100 / total,
    );
  }

  bool get isPostgres => _backendApi != null || _db == null;

  Future<MonthlyAttendanceData> loadMonth(
    DateTime month, {
    AttendanceSort sort = AttendanceSort.name,
    bool allowCacheFallback = true,
  }) async {
    final first = StayBilling.dateKey(DateTime(month.year, month.month, 1));
    final last = StayBilling.dateKey(DateTime(month.year, month.month + 1, 0));
    final values = isPostgres
        ? await Future.wait<dynamic>([
            (_backendApi ?? ServiceLocator().backendApiService)
                .getAttendanceRange(
                  kind: 'attendance',
                  startKey: first,
                  endKey: last,
                  allowCacheFallback: allowCacheFallback,
                ),
            (_backendApi ?? ServiceLocator().backendApiService)
                .getAttendanceRange(
                  kind: 'attendant_attendance',
                  startKey: first,
                  endKey: last,
                  allowCacheFallback: allowCacheFallback,
                ),
          ])
        : await Future.wait<dynamic>([
            (_db ?? ServiceLocator().rtdbService).getByKeyRange(
              'attendance/daily',
              startKey: first,
              endKey: last,
            ),
            (_db ?? ServiceLocator().rtdbService).getByKeyRange(
              'attendant_attendance/daily',
              startKey: first,
              endKey: last,
            ),
          ]);
    final records = <String, Map<String, dynamic>>{};
    for (var index = 0; index < values.length; index++) {
      final daily = values[index];
      if (daily is! Map) continue;
      for (final date in daily.entries) {
        if (date.value is! Map) continue;
        for (final patient in (date.value as Map).entries) {
          if (patient.value is! Map) continue;
          if (index == 0) {
            records['attendance/daily/${date.key}/${patient.key}'] =
                Map<String, dynamic>.from(patient.value);
          } else {
            for (final attendant in (patient.value as Map).entries) {
              if (attendant.value is Map) {
                records['attendant_attendance/daily/${date.key}/${patient.key}/${attendant.key}'] =
                    Map<String, dynamic>.from(attendant.value);
              }
            }
          }
        }
      }
    }
    return MonthlyAttendanceData(month, records, sort: sort);
  }
}
