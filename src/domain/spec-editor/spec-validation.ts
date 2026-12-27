import { getNestedValue } from '@/domain/schema/schema-values';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import type { FieldProblem, RowData } from '@/shared/types';

// Keep a pre-existing incomplete vertex or unassigned mount verbatim until its owner changes.
export function changedSpecIssues(issues: readonly FieldProblem[], current: RowData, saved: RowData, previous: readonly FieldProblem[]) {
  return issues.filter(
    (issue) =>
      !['spec.coordinate_invalid', 'spec.builtin_slot_missing'].includes(issue.code) ||
      !previous.some((old) => old.path === issue.path && old.code === issue.code && old.message === issue.message) ||
      !stableDeepEqual(getNestedValue(saved, issue.path), getNestedValue(current, issue.path)),
  );
}
