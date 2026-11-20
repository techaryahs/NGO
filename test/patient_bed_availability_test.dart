import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:ngo/models/bed_model.dart';
import 'package:ngo/models/room_model.dart';
import 'package:ngo/screens/patients/widgets/add_patient_dialog.dart';
import 'package:ngo/screens/patients/widgets/patient_form_components.dart';
import 'package:ngo/services/service_locator.dart';
import 'package:ngo/utils/bed_helper.dart';

import 'add_patient_room_selection_test.dart' show ConfigurableRTDBService;

RoomModel _room(
  String identifier,
  int capacity, {
  Set<int> occupied = const {},
  Set<int> maintenance = const {},
}) {
  final now = DateTime(2026, 11, 20);
  return RoomModel(
    id: 'room-$identifier',
    roomNumber: identifier,
    roomIdentifier: identifier,
    floor: RoomModel.getFloorFromIdentifier(identifier),
    roomType: RoomModel.getRoomTypeFromIdentifier(identifier),
    status: occupied.length == capacity ? 'occupied' : 'available',
    totalBeds: capacity,
    occupiedBeds: occupied.length,
    createdAt: now,
    updatedAt: now,
    beds: [
      for (var number = 1; number <= capacity; number++)
        BedModel(
          id: 'room-${identifier}_bed$number',
          bedLabel: 'bed$number',
          status: occupied.contains(number)
              ? 'occupied'
              : maintenance.contains(number)
              ? 'maintenance'
              : 'available',
        ),
    ],
  );
}

void main() {
  final room1D = _room('1D', 12, occupied: {1, 3, 5, 7, 10, 11});
  final room1B = _room('1B', 5, occupied: {3, 5});

  test('B1: 1D returns exactly its six free beds', () {
    final beds = BedHelper.selectableAvailableBeds(room1D);
    expect(beds.map((bed) => bed.bedLabel), [
      'bed2',
      'bed4',
      'bed6',
      'bed8',
      'bed9',
      'bed12',
    ]);
    expect(beds.length, room1D.actualAvailableBeds);
  });

  test('B2: 1B returns exactly its three free beds', () {
    final beds = BedHelper.selectableAvailableBeds(room1B);
    expect(beds.map((bed) => bed.bedLabel), ['bed1', 'bed2', 'bed4']);
  });

  test('B3: private room returns one or two free beds as available', () {
    final partial = _room('1A', 2, occupied: {1});
    final vacant = _room('1A', 2);

    expect(BedHelper.selectableAvailableBeds(partial), [partial.beds[1]]);
    expect(BedHelper.selectableAvailableBeds(vacant), vacant.beds);
  });

  test('B4: both members of a fully free pair are selectable', () {
    final room = _room('1C', 2);
    expect(BedHelper.selectableAvailableBeds(room), room.beds);
  });

  test('B5: current occupied bed is retained and maintenance is excluded', () {
    final room = _room('1B', 5, occupied: {1, 5}, maintenance: {3});
    final beds = BedHelper.selectableAvailableBeds(
      room,
      selectedBedIds: {room.beds[0].id, room.beds[2].id},
    );
    expect(beds, [room.beds[0], room.beds[1], room.beds[3]]);
  });

  testWidgets('B6: Add Patient shows six beds and disables the full room', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1400, 1000);
    addTearDown(tester.view.resetPhysicalSize);

    final fullRoom = _room('1C', 4, occupied: {1, 2, 3, 4});
    final rooms = [room1D, fullRoom, room1B, _room('1A', 2)];
    final roomData = {for (final room in rooms) room.id: room.toMap()};
    final activeStays = {
      for (final room in rooms)
        for (final bed in room.beds.where((bed) => bed.isOccupied))
          'stay-${bed.id}': {
            'patientId': 'patient-${bed.id}',
            'roomId': room.id,
            'roomNumber': room.roomNumber,
            'roomType': room.roomType,
            'bedId': bed.id,
            'status': 'active',
          },
    };
    final rtdb = ConfigurableRTDBService();
    rtdb.getHandler = (_) async => RoomService.defaultPricing;
    // The dialog takes the first room snapshot. Deliver matching stays first.
    rtdb.streamHandler = (path) => path == 'rooms'
        ? Stream.fromFuture(Future.delayed(Duration.zero, () => roomData))
        : Stream.value(null);
    rtdb.queryStreamHandler = (path, {orderBy, equalTo}) =>
        Stream.value(path == 'stays' ? activeStays : null);
    ServiceLocator().roomService = RoomService(rtdbService: rtdb);
    addTearDown(ServiceLocator().dispose);

    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: AddPatientDialog())),
    );
    await tester.pumpAndSettle();

    final floor = find.descendant(
      of: find.byWidgetPredicate(
        (widget) => widget is PatientFormDropdown && widget.label == 'Floor',
      ),
      matching: find.byType(DropdownButtonFormField<String>),
    );
    await tester.ensureVisible(floor);
    await tester.tap(floor);
    await tester.pumpAndSettle();
    await tester.tap(find.text('1').last);
    await tester.pumpAndSettle();

    final roomDropdown = find.byType(DropdownButtonFormField<RoomModel>);
    await tester.ensureVisible(roomDropdown);
    await tester.tap(roomDropdown);
    await tester.pumpAndSettle();

    final sixBeds = find.text('1D (First Floor - General) - 6 beds available');
    final full = find
        .widgetWithText(
          DropdownMenuItem<RoomModel>,
          '1C (First Floor - General) - 0 beds available',
        )
        .last;
    expect(sixBeds, findsWidgets);
    expect(tester.widget<DropdownMenuItem<RoomModel>>(full).enabled, isFalse);

    await tester.tap(
      find.text('1B (First Floor - General) - 3 beds available').last,
    );
    await tester.pumpAndSettle();
    expect(find.widgetWithText(FilterChip, 'Bed 3/4 (bed1)'), findsOneWidget);
    expect(find.widgetWithText(FilterChip, 'Bed 3/4 (bed2)'), findsOneWidget);
    expect(find.widgetWithText(FilterChip, 'Bed 5/6'), findsOneWidget);

    await tester.tap(roomDropdown);
    await tester.pumpAndSettle();
    await tester.tap(
      find.text('1A (First Floor - Private) - 2 beds available').last,
    );
    await tester.pumpAndSettle();
    final first = find.widgetWithText(FilterChip, 'Bed 1/2 (bed1)');
    final second = find.widgetWithText(FilterChip, 'Bed 1/2 (bed2)');
    expect(tester.widget<FilterChip>(first).selected, isTrue);
    await tester.ensureVisible(second);
    await tester.tap(second);
    await tester.pumpAndSettle();
    expect(tester.widget<FilterChip>(first).selected, isFalse);
    expect(tester.widget<FilterChip>(second).selected, isTrue);
  });

  testWidgets(
    'B6: Edit Patient distinguishes the current bed from its free pair',
    (tester) async {
      final room = _room('1B', 2, occupied: {1});
      final current = room.beds.first;
      final beds = BedHelper.selectableAvailableBeds(
        room,
        selectedBedIds: {current.id},
      );
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Column(
              children: [
                PatientRoomDropdown(
                  label: 'Room',
                  rooms: [room],
                  selectedRoom: room,
                ),
                PatientBedSelection(
                  label: 'Bed',
                  beds: beds,
                  selectedBeds: [current],
                  roomIdentifier: room.roomIdentifier,
                ),
              ],
            ),
          ),
        ),
      );

      expect(find.text('1B - 1 bed available'), findsOneWidget);
      final first = find.widgetWithText(FilterChip, 'Bed 3/4 (bed1)');
      final second = find.widgetWithText(FilterChip, 'Bed 3/4 (bed2)');
      expect(tester.widget<FilterChip>(first).selected, isTrue);
      expect(tester.widget<FilterChip>(second).selected, isFalse);
    },
  );
}
