// Orders the answers of a section that can be asked to load again before it has answered.
// An answer lands unless a newer one already has, so a newer load that fails does not cost
// the older one's good answer. Only the newest load reports its failure.
export function createLoadOrder() {
  let started = 0;
  let landed = 0;
  const edits = new Map<string, number>();

  return {
    start() {
      started += 1;
      const version = started;
      return {
        version,
        land(): boolean {
          if (version < landed) return false;
          landed = version;
          return true;
        },
        // The newest load fills every field. An older one, answering late, leaves alone what the
        // operator has edited since it was asked for.
        fills: (field: string): boolean => version === started || (edits.get(field) ?? 0) < version,
        reportsFailure: () => version === started
      };
    },
    edited(field: string) {
      edits.set(field, started);
    },
    // After the operator leaves the section, no failure of the loads so far is reported.
    leave() {
      started += 1;
    }
  };
}
