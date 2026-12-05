/** Auto-name for a new dimension item, per UiOptions.newItemNaming
 *  (Tools → Options → "New item names"). All schemas produce space-free
 *  names — names flow into rule expressions and copy/paste surfaces.
 *  Item ids are always engine uuids; this only picks the display label.
 *  Caller adds the returned name to `existing` before the next call. */
export function newItemName(schema: string | undefined, dimName: string | undefined, existing: Set<string>): string {
  const mode = schema || "random5";
  if (mode === "itemN" || mode === "dimN") {
    let prefix = "Item";
    if (mode === "dimN") {
      const dn = (dimName || "").replace(/[^A-Za-z0-9]/g, "");
      if (dn) prefix = dn;
    }
    for (let n = 1; ; n++) {
      const name = `${prefix}${n}`;
      if (!existing.has(name)) return name;
    }
  }
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  while (true) {
    let name = "";
    for (let i = 0; i < 5; i++) name += alphabet[Math.floor(Math.random() * alphabet.length)];
    if (!existing.has(name)) return name;
  }
}
