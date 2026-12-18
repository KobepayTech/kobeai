type Item = { marks_possible?: unknown; marks_awarded?: unknown; question_number?: unknown };
export function checkMarks(items: Item[], written?: number | null, maximum?: number): string | null {
  let possible = 0, awarded = 0, complete = items.length > 0;
  if (written != null && (!Number.isFinite(written) || written < 0 || (maximum != null && written > maximum)))
    return "The written total is outside the exam range.";
  for (const row of items) {
    const max = row.marks_possible, score = row.marks_awarded;
    if (max != null && (!Number.isInteger(max) || Number(max) <= 0) ||
        score != null && (!Number.isInteger(score) || Number(score) < 0 || (max != null && Number(score) > Number(max))))
      return "Check question " + row.question_number + " and its maximum.";
    if (max == null || score == null) complete = false;
    possible += Number(max ?? 0);
    awarded += Number(score ?? 0);
  }
  if (maximum != null && (possible > maximum || awarded > maximum || (complete && possible !== maximum)))
    return "Question marks do not cover the exam maximum.";
  if (written != null && (awarded > written || (complete && written !== awarded)))
    return "Question marks disagree with the written total.";
  return null;
}
