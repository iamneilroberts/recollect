// #11: a small GEDCOM reader. It keeps only what the family tree needs: each person's name, sex, birth and death year,
// and each family's parents and children. Lines are "level [@xref@] tag [value]"; CONC/CONT continuations are joined.

export type Individual = { xref: string; name: string; sex: "M" | "F" | null; birth_year: number | null; death_year: number | null };
export type Family = { xref: string; parents: string[]; children: string[] };
export type Gedcom = { individuals: Individual[]; families: Family[]; warnings: string[] };

export const MAX_INDIVIDUALS = 5000;
const LINE = /^\s*(\d{1,2})\s+(?:(@[^@]+@)\s+)?([A-Za-z0-9_]+)(?:\s(.*))?$/;

/** The year a GEDCOM date names: the first 3- or 4-digit year in it ("ABT 1950", "12 JAN 1950", "BET 1949 AND 1951"). */
export function yearOf(date: string | undefined): number | null {
  const m = /(?:^|\D)(\d{3,4})(?:\/\d{1,2})?(?!\d)/.exec(date ?? "");
  return m ? Number(m[1]) : null;
}

/** "John /Smith/ Jr." -> "John Smith Jr." */
const cleanName = (s: string) => s.replace(/\//g, " ").replace(/\s+/g, " ").trim();

export function parseGedcom(text: string): Gedcom {
  const individuals: Individual[] = [];
  const families: Family[] = [];
  const warnings: string[] = [];
  let ind: (Individual & { given?: string; surname?: string }) | null = null;
  let fam: Family | null = null;
  let event: "BIRT" | "DEAT" | null = null; // the level-1 event the level-2 DATE belongs to
  let inName = false;
  let bad = 0;
  const finish = () => {
    if (ind) {
      if (!ind.name) ind.name = cleanName(`${ind.given ?? ""} ${ind.surname ?? ""}`);
      const { given: _g, surname: _s, ...out } = ind;
      if (individuals.length < MAX_INDIVIDUALS) individuals.push({ ...out, name: out.name.slice(0, 100) });
    }
    if (fam) families.push(fam);
    ind = null; fam = null; event = null; inName = false;
  };
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    if (!raw.trim()) continue;
    const m = LINE.exec(raw);
    if (!m) { bad++; continue; }
    const level = Number(m[1]), xref = m[2], tag = m[3].toUpperCase(), value = (m[4] ?? "").trim();
    if (level === 0) {
      finish();
      if (tag === "INDI" && xref) ind = { xref, name: "", sex: null, birth_year: null, death_year: null };
      else if (tag === "FAM" && xref) fam = { xref, parents: [], children: [] };
      continue;
    }
    if (ind) {
      if (level === 1) {
        event = tag === "BIRT" || tag === "DEAT" ? tag : null;
        inName = tag === "NAME" && !ind.name; // the first NAME is the main one
        if (inName) ind.name = cleanName(value);
        if (tag === "SEX") ind.sex = value.toUpperCase().startsWith("M") ? "M" : value.toUpperCase().startsWith("F") ? "F" : null;
      } else if (level === 2) {
        if (tag === "DATE" && event === "BIRT" && ind.birth_year === null) ind.birth_year = yearOf(value);
        if (tag === "DATE" && event === "DEAT" && ind.death_year === null) ind.death_year = yearOf(value);
        if (inName && tag === "GIVN") ind.given = value;
        if (inName && tag === "SURN") ind.surname = value;
      }
    } else if (fam && level === 1 && /^@[^@]+@$/.test(value)) {
      if (tag === "HUSB" || tag === "WIFE") fam.parents.push(value);
      if (tag === "CHIL") fam.children.push(value);
    }
  }
  finish();
  if (bad) warnings.push(`${bad} line${bad === 1 ? "" : "s"} could not be read and were left out`);
  if (individuals.length >= MAX_INDIVIDUALS) warnings.push(`only the first ${MAX_INDIVIDUALS} people were read`);
  const unnamed = individuals.filter((i) => !i.name);
  for (const i of unnamed) i.name = "Unknown";
  if (unnamed.length) warnings.push(`${unnamed.length} people without a name are called "Unknown"`);
  return { individuals, families, warnings };
}
