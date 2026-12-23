// #11: a small GEDCOM reader. It keeps only what the family tree needs: each person's name, sex, birth and death year,
// and each family's parents and children. Lines are "level [@xref@] tag [value]"; a CONC line continues the line
// before it, a CONT line continues it after a line break.

export type Individual = { xref: string; name: string; sex: "M" | "F" | null; birth_year: number | null; death_year: number | null };
export type Family = { xref: string; parents: string[]; children: string[] };
export type Gedcom = { individuals: Individual[]; families: Family[]; warnings: string[] };

/** The most people, and the most families, one import takes. */
export const MAX_INDIVIDUALS = 5000;
export const MAX_FAMILIES = 5000;
const LINE = /^\s*(\d{1,2})\s+(?:(@[^@]+@)\s+)?([A-Za-z0-9_]+)(?:\s(.*))?$/;

/** The person fields a family tree file can fill (people.gedcom_fields). */
export const GEDCOM_FIELDS = ["full_name", "birth_year", "death_year"];

/**
 * SQL for an UPDATE people SET list: the fields a person (or a merge) just wrote stop counting as from a family tree
 * file, so a later import leaves them alone even when the value is the same. "" when none of them is written.
 */
export function forgetGedcom(keys: string[]): string {
  const ks = keys.filter((k) => GEDCOM_FIELDS.includes(k));
  return ks.length ? `, gedcom_fields = json_remove(COALESCE(gedcom_fields, '{}'), ${ks.map((k) => `'$.${k}'`).join(", ")})` : "";
}

// ---- ANSEL (the old GEDCOM character set) ----
// The browser sends an ANSEL file byte for byte (one char per byte). ASCII passes through; ANSEL puts a combining
// mark BEFORE its letter, Unicode after it, so marks are held until the next letter. Unknown bytes become U+FFFD.
const ANSEL_SPACING: Record<number, string> = {
  0xa1: "Ł", 0xa2: "Ø", 0xa3: "Đ", 0xa4: "Þ", 0xa5: "Æ", 0xa6: "Œ", 0xa7: "ʹ", 0xa8: "·", 0xa9: "♭", 0xaa: "®", 0xab: "±",
  0xac: "Ơ", 0xad: "Ư", 0xae: "ʼ", 0xb0: "ʻ", 0xb1: "ł", 0xb2: "ø", 0xb3: "đ", 0xb4: "þ", 0xb5: "æ", 0xb6: "œ", 0xb7: "ʺ",
  0xb8: "ı", 0xb9: "£", 0xba: "ð", 0xbc: "ơ", 0xbd: "ư", 0xc0: "°", 0xc1: "ℓ", 0xc2: "℗", 0xc3: "©", 0xc4: "♯", 0xc5: "¿",
  0xc6: "¡", 0xc7: "ß", 0xc8: "€", 0xcf: "ß",
};
const ANSEL_MARK: Record<number, string> = {
  0xe0: "\u0309", 0xe1: "\u0300", 0xe2: "\u0301", 0xe3: "\u0302", 0xe4: "\u0303", 0xe5: "\u0304", 0xe6: "\u0306", 0xe7: "\u0307",
  0xe8: "\u0308", 0xe9: "\u030c", 0xea: "\u030a", 0xeb: "\ufe20", 0xec: "\ufe21", 0xed: "\u0315", 0xee: "\u030b", 0xef: "\u0310",
  0xf0: "\u0327", 0xf1: "\u0328", 0xf2: "\u0323", 0xf3: "\u0324", 0xf4: "\u0325", 0xf5: "\u0333", 0xf6: "\u0332", 0xf7: "\u0326",
  0xf8: "\u031c", 0xf9: "\u032e", 0xfa: "\ufe22", 0xfb: "\ufe23", 0xfe: "\u0313",
};

export function decodeAnsel(bytes: string): string {
  let out = "", marks = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes.charCodeAt(i) & 0xff;
    if (ANSEL_MARK[b]) { marks += ANSEL_MARK[b]; continue; }
    out += (b < 0x80 ? String.fromCharCode(b) : ANSEL_SPACING[b] ?? "\ufffd") + marks;
    marks = "";
  }
  return out.normalize("NFC");
}

/** The year a GEDCOM date names: the first 3- or 4-digit year in it ("ABT 1950", "12 JAN 1950", "BET 1949 AND 1951"). */
export function yearOf(date: string | undefined): number | null {
  const m = /(?:^|\D)(\d{3,4})(?:\/\d{1,2})?(?!\d)/.exec(date ?? "");
  return m ? Number(m[1]) : null;
}

/** "John /Smith/ Jr." -> "John Smith Jr." */
const cleanName = (s: string) => s.replace(/\//g, " ").replace(/\s+/g, " ").trim();

type Line = { level: number; xref?: string; tag: string; value: string };

/** The file's lines, with CONC and CONT lines joined onto the line they continue. */
function linesOf(text: string): { lines: Line[]; bad: number } {
  const lines: Line[] = [];
  let bad = 0;
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    if (!raw.trim()) continue;
    const m = LINE.exec(raw);
    if (!m) { bad++; continue; }
    const tag = m[3].toUpperCase(), value = m[4] ?? "";
    const prev = lines[lines.length - 1];
    if ((tag === "CONC" || tag === "CONT") && prev && Number(m[1]) === prev.level + 1) {
      prev.value += (tag === "CONT" ? "\n" : "") + value;
      continue;
    }
    lines.push({ level: Number(m[1]), xref: m[2], tag, value });
  }
  return { lines, bad };
}

export function parseGedcom(text: string): Gedcom {
  const individuals: Individual[] = [];
  const families: Family[] = [];
  const warnings: string[] = [];
  let ind: (Individual & { given?: string; surname?: string }) | null = null;
  let fam: Family | null = null;
  let event: "BIRT" | "DEAT" | null = null; // the level-1 event the level-2 DATE belongs to
  let inName = false;
  const finish = () => {
    if (ind) {
      if (!ind.name) ind.name = cleanName(`${ind.given ?? ""} ${ind.surname ?? ""}`);
      const { given: _g, surname: _s, ...out } = ind;
      individuals.push({ ...out, name: out.name.slice(0, 100) });
    }
    if (fam) families.push(fam);
    ind = null; fam = null; event = null; inName = false;
  };
  const { lines, bad } = linesOf(text);
  for (const { level, xref, tag, value: raw } of lines) {
    const value = raw.trim();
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
  const unnamed = individuals.filter((i) => !i.name);
  for (const i of unnamed) i.name = "Unknown";
  if (unnamed.length) warnings.push(`${unnamed.length} people without a name are called "Unknown"`);
  if (individuals.some((i) => i.name.includes("\ufffd")))
    warnings.push("some letters could not be read; the file may use a character set other than UTF-8 or ANSEL");
  return { individuals, families, warnings };
}

/** Why a file is too big for one import, or null. */
export function tooBig(g: Gedcom): string | null {
  if (g.individuals.length > MAX_INDIVIDUALS)
    return `this file has ${g.individuals.length} people; Recollect imports up to ${MAX_INDIVIDUALS} at a time. Export a smaller branch of the tree and import that.`;
  if (g.families.length > MAX_FAMILIES)
    return `this file has ${g.families.length} families; Recollect imports up to ${MAX_FAMILIES} at a time. Export a smaller branch of the tree and import that.`;
  return null;
}
