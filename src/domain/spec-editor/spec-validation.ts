import { getNestedValue } from '@/domain/schema/schema-values';
import { isRowData } from '@/shared/lib/row-data';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import type { FieldProblem, RowData } from '@/shared/types';

// Keep a pre-existing incomplete vertex or unassigned mount verbatim until its owner changes.
export function changedSpecIssues(issues: readonly FieldProblem[], current: RowData, saved: RowData, previous: readonly FieldProblem[]) {
  const changed = issues.filter(
    (issue) =>
      !['spec.coordinate_invalid', 'spec.builtin_slot_missing'].includes(issue.code) ||
      !previous.some((old) => old.path === issue.path && old.code === issue.code && old.message === issue.message) ||
      !stableDeepEqual(getNestedValue(saved, issue.path), getNestedValue(current, issue.path)),
  );
  // A whole draft (including an imported ship) can replace the array and map
  // together without going through the slot field's rename check.
  const weapons = saved.builtInWeapons;
  if (isRowData(weapons) && previous.some((issue) => issue.code === 'spec.builtin_slot_missing')) {
    const occupied = Object.keys(weapons);
    const slotIds = (data: RowData) =>
      new Set(Array.isArray(data.weaponSlots) ? data.weaponSlots.filter(isRowData).map((slot) => slot.id) : []);
    const oldIds = slotIds(saved);
    const ids = slotIds(current);
    if (occupied.some((id) => oldIds.has(id) && !ids.has(id))) {
      for (const id of occupied) {
        if (!oldIds.has(id) && ids.has(id))
          changed.push({
            severity: 'error',
            code: 'spec.builtin_slot_conflict',
            path: `builtInWeapons[${JSON.stringify(id)}]`,
            message: `槽位 ${id} 已有内置武器，改名会覆盖原记录，请换一个 ID`,
          });
      }
    }
  }
  return changed;
}
