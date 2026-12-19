import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import '../../../models/patient_model.dart';
import '../../../widgets/patient_photo.dart';

class PatientCard extends StatelessWidget {
  final PatientModel patient;
  final VoidCallback? onTap;
  final VoidCallback? onEdit;
  final VoidCallback? onDischarge;
  final VoidCallback? onPayNow;
  final VoidCallback? onRejoin;
  final VoidCallback? onDelete;

  const PatientCard({
    super.key,
    required this.patient,
    this.onTap,
    this.onEdit,
    this.onDischarge,
    this.onPayNow,
    this.onRejoin,
    this.onDelete,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isActive =
        patient.status == 'active' || patient.status.toLowerCase() == 'paid';
    final attendeeNames =
        patient.attendants
            ?.map((attendant) => attendant.name.trim())
            .where((name) => name.isNotEmpty)
            .toList() ??
        [];
    final attendeeText = attendeeNames.isEmpty
        ? 'Attendees: Not Provided'
        : 'Attendees: ${attendeeNames.join(', ')}';

    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: const Color(0xFFC0DD97), width: 1),
        boxShadow: [
          BoxShadow(
            color: const Color(0xFF3B6D11).withValues(alpha: 0.04),
            blurRadius: 8,
            offset: const Offset(0, 2),
          ),
        ],
      ),
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(12),
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Row(
              children: [
                // Avatar
                Container(
                  width: 56,
                  height: 56,
                  decoration: BoxDecoration(
                    color: isActive
                        ? const Color(0xFFEAF3DE)
                        : const Color(0xFFE8E8E8),
                    shape: BoxShape.circle,
                    border: Border.all(
                      color: isActive
                          ? const Color(0xFF97C459)
                          : const Color(0xFFBDBDBD),
                      width: 2,
                    ),
                  ),
                  child: ClipOval(
                    child: PatientPhoto(
                      patient: patient,
                      size: 56,
                      textColor: isActive
                          ? const Color(0xFF3B6D11)
                          : const Color(0xFF757575),
                    ),
                  ),
                ),
                const SizedBox(width: 16),

                // Patient Info
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              patient.fullName,
                              style: const TextStyle(
                                fontSize: 16,
                                fontWeight: FontWeight.w600,
                                color: Color(0xFF27500A),
                              ),
                            ),
                          ),
                          _StatusBadge(status: patient.status),
                          if (patient.financialUncertain)
                            const Padding(
                              padding: EdgeInsets.only(left: 8),
                              child: Text(
                                'Financial review',
                                style: TextStyle(
                                  color: Colors.deepOrange,
                                  fontSize: 11,
                                ),
                              ),
                            ),
                          if (patient.confirmedRefundDueAmount > 0)
                            Padding(
                              padding: const EdgeInsets.only(left: 8),
                              child: Text(
                                'Refund due',
                                style: const TextStyle(
                                  color: Colors.deepOrange,
                                  fontSize: 11,
                                  fontWeight: FontWeight.bold,
                                ),
                              ),
                            ),
                          if (patient.hasEffectivePendingPayment) ...[
                            const SizedBox(width: 8),
                            Container(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 10,
                                vertical: 4,
                              ),
                              decoration: BoxDecoration(
                                color: const Color(0xFFFFEBEE),
                                borderRadius: BorderRadius.circular(12),
                              ),
                              child: const Text(
                                'Pending Payment',
                                style: TextStyle(
                                  fontSize: 11,
                                  fontWeight: FontWeight.w600,
                                  color: Color(0xFFC62828),
                                ),
                              ),
                            ),
                          ],
                        ],
                      ),
                      Text(
                        'Admitted ${DateFormat('d MMM yyyy').format(patient.admissionDate.toLocal())}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.labelSmall?.copyWith(
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                      const SizedBox(height: 6),
                      Text(
                        attendeeText,
                        style: const TextStyle(
                          fontSize: 13,
                          color: Color(0xFF639922),
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ],
                  ),
                ),

                // Actions
                PopupMenuButton<String>(
                  icon: const Icon(
                    Icons.more_vert_rounded,
                    color: Color(0xFF639922),
                    size: 20,
                  ),
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(8),
                  ),
                  onSelected: (value) {
                    if (value == 'edit' && onEdit != null) {
                      onEdit!();
                    } else if (value == 'pay' && onPayNow != null) {
                      onPayNow!();
                    } else if (value == 'discharge' && onDischarge != null) {
                      onDischarge!();
                    } else if (value == 'rejoin' && onRejoin != null) {
                      onRejoin!();
                    } else if (value == 'delete' && onDelete != null) {
                      onDelete!();
                    }
                  },
                  itemBuilder: (context) => [
                    const PopupMenuItem(value: 'edit', child: Text('Edit')),

                    const PopupMenuItem(value: 'pay', child: Text('Pay')),

                    if (isActive)
                      const PopupMenuItem(
                        value: 'discharge',
                        child: Text('Discharge'),
                      ),

                    if (!isActive)
                      const PopupMenuItem(
                        value: 'rejoin',
                        child: Text('Rejoin'),
                      ),
                    const PopupMenuDivider(),
                    const PopupMenuItem(value: 'delete', child: Text('Delete')),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _StatusBadge extends StatelessWidget {
  final String status;

  const _StatusBadge({required this.status});

  @override
  Widget build(BuildContext context) {
    Color bgColor;
    Color textColor;
    String label;

    switch (status.toLowerCase()) {
      case 'active':
        bgColor = const Color(0xFFEAF3DE);
        textColor = const Color(0xFF3B6D11);
        label = 'Active';
        break;
      case 'paid':
        bgColor = const Color(0xFFEAF3DE);
        textColor = const Color(0xFF3B6D11);
        label = 'Paid';
        break;
      case 'inactive':
        bgColor = const Color(0xFFFFF3E0);
        textColor = const Color(0xFFE65100);
        label = 'Inactive';
        break;
      case 'discharged':
        bgColor = const Color(0xFFE8E8E8);
        textColor = const Color(0xFF757575);
        label = 'Discharged';
        break;
      default:
        bgColor = const Color(0xFFFFF3E0);
        textColor = const Color(0xFFE65100);
        label = status[0].toUpperCase() + status.substring(1);
    }

    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration: BoxDecoration(
        color: bgColor,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Text(
        label,
        style: TextStyle(
          fontSize: 11,
          fontWeight: FontWeight.w600,
          color: textColor,
        ),
      ),
    );
  }
}
