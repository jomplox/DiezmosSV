// Orders the answers of a section that can be asked to load again before it has answered.
// An answer lands unless a newer one already has, so a newer load that fails does not cost
// the older one's good answer. Only the newest load reports its failure.
export function createLoadOrder() {
  let asked = 0;
  let newestLoad = 0;
  let landed = 0;
  const edits = new Map<string, number>();
  // The first answer that can hold each field's current value.
  const current = new Map<string, number>();
  const predates = (field: string, version: number): boolean => version < (current.get(field) ?? 0);
  const fills = (field: string, version: number): boolean =>
    !predates(field, version) && (edits.get(field) ?? 0) < version;

  return {
    start() {
      asked += 1;
      const version = asked;
      newestLoad = version;
      return {
        version,
        land(): boolean {
          if (version < landed) return false;
          landed = version;
          return true;
        },
        // A load fills every field but those the operator has edited since it was asked for.
        fills: (field: string) => fills(field, version),
        // Its answer can hold what the field had before the last save, or before a newer reread.
        predatesSave: (field: string) => predates(field, version),
        reportsFailure: () => version === newestLoad
      };
    },
    // Asks again for some fields only, after a save elsewhere that can change them. Each field
    // obeys the same order by itself, and the loads go on reporting their own failures.
    reread() {
      asked += 1;
      const version = asked;
      return {
        lands(field: string): boolean {
          if (version < landed || predates(field, version)) return false;
          current.set(field, version);
          return true;
        },
        fills: (field: string) => version >= landed && fills(field, version)
      };
    },
    // A page added to the list on screen starts no load. It continues that list, so it lands
    // unless another load has started or landed since, and it stops reporting once one starts.
    follow() {
      const version = newestLoad;
      const continued = landed;
      return {
        land: () => version === newestLoad && continued === landed,
        reportsFailure: () => version === newestLoad
      };
    },
    // Putting a field back to the value it loaded with is no edit.
    edited(field: string, isLoadedValue: boolean) {
      if (isLoadedValue) edits.delete(field);
      else edits.set(field, asked);
    },
    // A save was answered. No load asked for before that may bring the field's old value back.
    saved(field: string) {
      current.set(field, asked + 1);
    },
    // After the operator leaves the section, no failure of the loads so far is reported.
    leave() {
      asked += 1;
      newestLoad = asked;
    }
  };
}
