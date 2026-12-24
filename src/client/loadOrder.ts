// Orders the answers of a section that can be asked to load again before it has answered.
// An answer lands unless a newer one already has, so a newer load that fails does not cost
// the older one's good answer. Only the newest load reports its failure.
export function createLoadOrder() {
  let started = 0;
  let landed = 0;
  const edits = new Map<string, number>();
  const saves = new Map<string, number>();

  return {
    start() {
      started += 1;
      const version = started;
      const predatesSave = (field: string): boolean => version <= (saves.get(field) ?? 0);
      return {
        version,
        land(): boolean {
          if (version < landed) return false;
          landed = version;
          return true;
        },
        // A load fills every field but those the operator has edited since it was asked for.
        fills: (field: string): boolean => !predatesSave(field) && (edits.get(field) ?? 0) < version,
        // Its answer can hold what the field had before the last save.
        predatesSave,
        reportsFailure: () => version === started
      };
    },
    // A page added to the list on screen starts no load: it only stops reporting once one starts.
    follow() {
      const version = started;
      return { reportsFailure: () => version === started };
    },
    // Putting a field back to the value it loaded with is no edit.
    edited(field: string, isLoadedValue: boolean) {
      if (isLoadedValue) edits.delete(field);
      else edits.set(field, started);
    },
    // A save was answered. No load asked for before that may bring the field's old value back.
    saved(field: string) {
      saves.set(field, started);
    },
    // After the operator leaves the section, no failure of the loads so far is reported.
    leave() {
      started += 1;
    }
  };
}
