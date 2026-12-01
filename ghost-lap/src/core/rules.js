// Which finished records count where. One definition, so the boards, the
// result card, the finds and the targets all leave out the same entries.

/**
 * Held back: the task was stopped partway, or it came in at under half the
 * quickest earlier one of its kind and the person has not yet said whether
 * it was finished (rec.ask === 'short'). A short time of that sort is not a
 * fast one.
 */
export const heldBack = (rec) => rec.why === 'partway' || rec.ask === 'short';

/**
 * Comparable: fit to stand beside other entries of its kind and to set
 * targets. Not one whose end time was set by hand, not one marked as a
 * bigger job than usual, and not one that is held back.
 */
export const comparable = (rec) => !rec.edited && rec.why !== 'bigger' && !heldBack(rec);
