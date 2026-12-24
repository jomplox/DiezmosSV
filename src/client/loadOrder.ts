// Orders the answers of a section that can be asked to load again before it has answered.
// An answer lands unless a newer one already has, so a newer load that fails does not cost
// the older one's good answer. Only the newest load reports its failure.
export function createLoadOrder() {
  let started = 0;
  let landed = 0;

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
        reportsFailure: () => version === started
      };
    },
    // After the operator leaves the section, no failure of the loads so far is reported.
    leave() {
      started += 1;
    }
  };
}
