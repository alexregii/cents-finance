// Plan keeps drafts after their forms close. Compare against what the user
// opened, including prefilled values, so reverting the last edit unblocks updates.
export function draftChanged<T extends object>(draft: T | undefined, initial: T) {
  return !!draft && (Object.keys(initial) as (keyof T)[]).some((key) => draft[key] !== initial[key]);
}
