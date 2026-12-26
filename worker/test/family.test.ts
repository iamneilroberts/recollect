// Lane M: family tree and GEDCOM (#11), pets (#13), comments and reactions (#16), voice review (#25).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { decodeAnsel, MAX_INDIVIDUALS, parseGedcom, yearOf } from "../src/gedcom";
import { suggestMatches } from "../src/family";
import { newId } from "../src/ulid";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;

beforeAll(async () => {
  key = (await generateKeyPair("RS256", { extractable: true })) as CryptoKeyPair;
  const jwk: JWK = { ...(await exportJWK(key.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === `${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
    return realFetch(input as any, init);
  });
});

const ADMIN = "neil@example.com", MOM = "mom@example.com", KID = "kid@example.com";

beforeEach(async () => {
  await E.DB.exec("DELETE FROM faces; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM assertions; DELETE FROM jobs; DELETE FROM relationships; DELETE FROM relationships_removed; DELETE FROM pets; DELETE FROM photo_pets; DELETE FROM pet_dismissed; DELETE FROM comments; DELETE FROM reactions; DELETE FROM audit_log;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'admin', 0), (?, 'member', 0), (?, 'member', 0)").bind(ADMIN, MOM, KID).run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const req = async (email: string, path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
  call(path, { method, headers: { "Cf-Access-Jwt-Assertion": await jwt({ email }), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const get = async (email: string, path: string) => (await (await req(email, path)).json()) as any;

async function mkPhoto() {
  const id = newId();
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, source_name, created_at, ready_at, batch_id, seq)
     VALUES (?, ?, 'ready', 'png', 1, 10, 10, 'a.png', 0, ?, 'unsorted', (SELECT COALESCE(MAX(seq), 0) + 1 FROM photos WHERE batch_id = 'unsorted'))`,
  ).bind(id, id.padEnd(64, "0"), Date.now()).run();
  return id;
}
const hide = (id: string) => E.DB.prepare("UPDATE photos SET hidden_by = ?, hidden_at = 1 WHERE id = ?").bind(ADMIN, id).run();
const flag = (id: string) => E.DB.prepare("UPDATE photos SET sensitive_by = ?, sensitive_at = 1 WHERE id = ?").bind(MOM, id).run();
async function mkPerson(name: string, f: { full_name?: string; birth_year?: number; death_year?: number } = {}) {
  const id = newId();
  await E.DB.prepare("INSERT INTO people (id, display_name, full_name, birth_year, death_year, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, ?, 0, 0, ?)")
    .bind(id, name, f.full_name ?? null, f.birth_year ?? null, f.death_year ?? null, ADMIN).run();
  return id;
}
const assert = (photo: string, field: string, value: unknown) => E.DB.prepare(
  "INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, created_at) VALUES ('photo', ?, ?, ?, 'claude', 0.8, '[]', 'proposed', 0, 0)",
).bind(photo, field, JSON.stringify(value)).run();

const GED = [
  "0 HEAD", "1 CHAR UTF-8",
  "0 @I1@ INDI", "1 NAME Ruby /Banks/", "1 SEX F", "1 BIRT", "2 DATE ABT 1931", "1 DEAT", "2 DATE 3 MAR 2004",
  "0 @I2@ INDI", "1 NAME Kat Marie /Rollins/", "1 SEX F", "1 BIRT", "2 DATE 3 MAR 1968",
  "0 @I3@ INDI", "1 NAME", "2 GIVN Warren", "2 SURN Banks", "1 SEX M", "1 BIRT", "2 DATE BET 1929 AND 1930",
  "0 @F1@ FAM", "1 HUSB @I3@", "1 WIFE @I1@", "1 CHIL @I2@",
  "0 TRLR",
].join("\r\n");

describe("GEDCOM (#11)", () => {
  it("reads people, years and families from a small file", () => {
    const g = parseGedcom(GED);
    expect(g.individuals).toEqual([
      { xref: "@I1@", name: "Ruby Banks", sex: "F", birth_year: 1931, death_year: 2004 },
      { xref: "@I2@", name: "Kat Marie Rollins", sex: "F", birth_year: 1968, death_year: null },
      { xref: "@I3@", name: "Warren Banks", sex: "M", birth_year: 1929, death_year: null },
    ]);
    expect(g.families).toEqual([{ xref: "@F1@", parents: ["@I3@", "@I1@"], children: ["@I2@"] }]);
    expect([yearOf("ABT 1750/51"), yearOf("12 JAN 1950"), yearOf("unknown")]).toEqual([1750, 1950, null]);
  });

  it("joins CONC and CONT lines, decodes ANSEL, and refuses a file over the cap with a clear error", async () => {
    const g = parseGedcom(["0 @I1@ INDI", "1 NAME Mary Eliza", "2 CONC beth /Jones/", "1 NOTE first", "2 CONT second"].join("\n"));
    expect(g.individuals[0].name).toBe("Mary Elizabeth Jones");
    // ANSEL: the acute accent (0xE2) comes before its letter; 0xB1 is ł
    expect(decodeAnsel("Jos\u00e2e Wa\u00b1\u00f1esa")).toBe("José Wałęsa");
    expect(decodeAnsel("Ren\u00e2e")).toBe("René");
    const r = await req(MOM, "/api/gedcom/preview", { text: "0 HEAD\n1 CHAR ANSEL\n0 @I1@ INDI\n1 NAME Ren\u00e2e /M\u00e8uller/", encoding: "ansel" });
    expect(((await r.json()) as any).individuals[0].name).toBe("René Müller");
    const big = Array.from({ length: MAX_INDIVIDUALS + 1 }, (_, i) => `0 @I${i}@ INDI\n1 NAME P${i}`).join("\n");
    const tooMany = await req(MOM, "/api/gedcom/preview", { text: big });
    expect(tooMany.status).toBe(413);
    expect(((await tooMany.json()) as any).error).toMatch(/up to 5000/);
  });

  it("suggests existing people by name and years, and rules out far-apart years", () => {
    const kat = { id: "K", display_name: "Kat", full_name: "Kat Rollins", nicknames: null, birth_year: 1968, death_year: null, relation_to_me: "wife" };
    const other = { ...kat, id: "O", birth_year: 1990 };
    const m = suggestMatches({ name: "Kat Marie Rollins", birth_year: 1968, death_year: null }, [kat, other]);
    expect(m.map((x) => x.person_id)).toEqual(["K"]);
    expect(suggestMatches({ name: "Ruby Banks", birth_year: 1931, death_year: null }, [kat])).toEqual([]);
  });

  it("imports: links only what was picked, fills empty fields, never changes a person's value, adds relationships", async () => {
    const kat = await mkPerson("Kat", { birth_year: 1969 }); // a person typed 1969; the file says 1968
    const p = (await (await req(MOM, "/api/gedcom/preview", { text: GED })).json()) as any;
    expect(p.individuals.find((i: any) => i.xref === "@I2@").matches[0]).toMatchObject({ person_id: kat });
    const before = (await E.DB.prepare("SELECT COUNT(*) AS n FROM people").first()).n;
    // nothing picked for the match: no merge happens on its own
    await req(MOM, "/api/gedcom/import", { text: GED, choices: { "@I1@": "new", "@I3@": "skip" } });
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM people").first()).n).toBe(before + 1);
    await E.DB.exec("DELETE FROM relationships; DELETE FROM people WHERE display_name = 'Ruby Banks';");
    const r = (await (await req(MOM, "/api/gedcom/import", { text: GED, choices: { "@I1@": "new", "@I2@": { person_id: kat }, "@I3@": "new" } })).json()) as any;
    expect(r).toMatchObject({ created: 2, linked: 1, relationships: 3, skipped: 0 });
    const k = await E.DB.prepare("SELECT full_name, birth_year FROM people WHERE id = ?").bind(kat).first();
    expect(k).toEqual({ full_name: "Kat Marie Rollins", birth_year: 1969 });
    const fam = await get(KID, `/api/people/${kat}/family`);
    expect(fam.parents.map((x: any) => [x.display_name, x.birth_year, x.source])).toEqual([["Warren Banks", 1929, "gedcom"], ["Ruby Banks", 1931, "gedcom"]]);
    expect(fam.gedcom_fields).toEqual(["full_name"]);
    const ruby = fam.parents[1].id;
    expect((await get(KID, `/api/people/${ruby}/family`)).spouses.map((x: any) => x.display_name)).toEqual(["Warren Banks"]);
    expect((await get(KID, `/api/people/${ruby}/family`)).gedcom_fields.sort()).toEqual(["birth_year", "death_year"]);
  });

  it("a value a person saved is never changed by a re-import, even when it equals what the file said", async () => {
    const ged = (year: number) => `0 @I1@ INDI\n1 NAME Ruby /Banks/\n1 BIRT\n2 DATE ${year}`;
    const [ruby, other] = [await mkPerson("Ruby Banks"), await mkPerson("Ruby Banks")];
    for (const id of [ruby, other]) await req(MOM, "/api/gedcom/import", { text: ged(1931), choices: { "@I1@": { person_id: id } } });
    await req(MOM, `/api/people/${ruby}`, { display_name: "Ruby Banks", birth_year: 1931 }, "PATCH"); // the form saved unchanged
    for (const id of [ruby, other]) await req(MOM, "/api/gedcom/import", { text: ged(1932), choices: { "@I1@": { person_id: id } } });
    const year = async (id: string) => (await E.DB.prepare("SELECT birth_year FROM people WHERE id = ?").bind(id).first()).birth_year;
    expect(await year(ruby)).toBe(1931);
    expect(await year(other)).toBe(1932); // still only what a file said, so a newer file may change it
  });

  it("a link a person removed is not added back by a re-import", async () => {
    const [mom, kid] = [await mkPerson("Ann Banks"), await mkPerson("Bo Banks")];
    const ged = "0 @A@ INDI\n1 NAME Ann /Banks/\n0 @B@ INDI\n1 NAME Bo /Banks/\n0 @F@ FAM\n1 WIFE @A@\n1 CHIL @B@";
    const choices = { "@A@": { person_id: mom }, "@B@": { person_id: kid } };
    await req(MOM, "/api/gedcom/import", { text: ged, choices });
    expect((await get(MOM, `/api/people/${kid}/family`)).parents.map((x: any) => x.id)).toEqual([mom]);
    await req(MOM, `/api/people/${kid}/family/parent/${mom}`, undefined, "DELETE");
    expect(((await (await req(MOM, "/api/gedcom/import", { text: ged, choices })).json()) as any).relationships).toBe(0);
    expect((await get(MOM, `/api/people/${kid}/family`)).parents).toEqual([]);
    // adding it back by hand is a person's word again
    await req(MOM, `/api/people/${kid}/family`, { relation: "parent", person_id: mom });
    expect((await get(MOM, `/api/people/${kid}/family`)).parents.map((x: any) => x.id)).toEqual([mom]);
  });

  it("no one becomes their own ancestor: by hand, by import, or by a merge", async () => {
    const [a, b, c] = [await mkPerson("Ann"), await mkPerson("Bob"), await mkPerson("Cal")];
    await req(MOM, `/api/people/${a}/family`, { relation: "child", person_id: b });
    await req(MOM, `/api/people/${b}/family`, { relation: "child", person_id: c });
    expect((await req(MOM, `/api/people/${a}/family`, { relation: "parent", person_id: c })).status).toBe(400);
    const ged = "0 @A@ INDI\n1 NAME Ann\n0 @C@ INDI\n1 NAME Cal\n0 @F@ FAM\n1 HUSB @C@\n1 CHIL @A@";
    const r = (await (await req(MOM, "/api/gedcom/import", { text: ged, choices: { "@A@": { person_id: a }, "@C@": { person_id: c } } })).json()) as any;
    expect(r.relationships).toBe(0);
    // Dan is Ann's parent and Ann is Eve's; merging Eve into Dan would make Ann and Dan each other's parent
    const [d, e] = [await mkPerson("Dan"), await mkPerson("Eve")];
    await req(MOM, `/api/people/${a}/family`, { relation: "parent", person_id: d });
    await req(MOM, `/api/people/${a}/family`, { relation: "child", person_id: e });
    expect((await req(ADMIN, `/api/people/${e}/merge`, { into: d })).status).toBe(200);
    const loops = await E.DB.prepare(
      "SELECT COUNT(*) AS n FROM relationships r WHERE r.type = 'parent' AND (r.person_a = r.person_b OR EXISTS (SELECT 1 FROM relationships x WHERE x.type = 'parent' AND x.person_a = r.person_b AND x.person_b = r.person_a))",
    ).first();
    expect(loops.n).toBe(0);
  });

  it("family links typed in the app: no loops, removable, and moved by a merge", async () => {
    const [a, b, c] = [await mkPerson("Ann"), await mkPerson("Bob"), await mkPerson("Bobby")];
    expect((await req(MOM, `/api/people/${a}/family`, { relation: "child", person_id: b })).status).toBe(200);
    expect((await req(MOM, `/api/people/${a}/family`, { relation: "parent", person_id: b })).status).toBe(400);
    expect((await req(MOM, `/api/people/${a}/family`, { relation: "parent", person_id: a })).status).toBe(400);
    await req(MOM, `/api/people/${a}/family`, { relation: "spouse", person_id: c });
    expect((await get(MOM, `/api/people/${b}/family`)).parents.map((x: any) => x.id)).toEqual([a]);
    // merging Bobby into Bob moves Bobby's spouse link to Bob
    expect((await req(ADMIN, `/api/people/${c}/merge`, { into: b })).status).toBe(200);
    expect((await get(MOM, `/api/people/${a}/family`)).spouses.map((x: any) => x.id)).toEqual([b]);
    await req(MOM, `/api/people/${a}/family/spouse/${b}`, undefined, "DELETE");
    expect((await get(MOM, `/api/people/${a}/family`)).spouses).toEqual([]);
  });
});

describe("Who are they to you? in the Family section", () => {
  const says = (id: string, relation: string) => E.DB.prepare("UPDATE people SET relation_to_me = ? WHERE id = ?").bind(relation, id).run();
  const fam = (id: string) => get(MOM, `/api/people/${id}/family`);

  it("the one person marked self is the anchor; none or two and nothing shows", async () => {
    const [otto, ella] = [await mkPerson("Otto"), await mkPerson("Ella")];
    await says(ella, "daughter");
    expect(await fam(ella)).toMatchObject({ anchor: null, said: null, suggest: [] });
    await says(otto, " Self ");
    expect((await fam(ella)).anchor).toEqual({ id: otto, display_name: "Otto" });
    const june = await mkPerson("June");
    await says(june, "self");
    expect(await fam(ella)).toMatchObject({ anchor: null, said: null, suggest: [] });
  });

  it("said: the text as typed, and on the anchor's page everyone else's, sorted by relation then name", async () => {
    const [otto, ella, kat, sal, rex] = [await mkPerson("Otto"), await mkPerson("Ella"), await mkPerson("Kat"), await mkPerson("Sal"), await mkPerson("Rex")];
    await says(otto, "self"); await says(ella, "Daughter"); await says(kat, "Wife"); await says(sal, "daughter");
    expect((await fam(ella)).said).toEqual({ relation: "Daughter" });
    expect((await fam(rex)).said).toBeNull();
    expect((await fam(otto)).said.others).toEqual([
      { id: ella, display_name: "Ella", relation: "Daughter" }, { id: sal, display_name: "Sal", relation: "daughter" }, { id: kat, display_name: "Kat", relation: "Wife" },
    ]);
  });

  it("suggests only the links the text names without doubt, not ones already stored, and linking clears them", async () => {
    const ids: Record<string, string> = {};
    for (const [name, rel] of [["Otto", "self"], ["Ella", "daughter"], ["Sal", "Son"], ["Kat", "Wife"], ["Ruby", "mother"], ["June", "Sister-in-law (Kat's sister)"],
      ["Nora", "ex-wife"], ["Hal", "Step-brother"], ["Ivy", "Daughter (adopted)"], ["Bea", "son"]]) {
      ids[name] = await mkPerson(name);
      await says(ids[name], rel);
    }
    await req(MOM, `/api/people/${ids.Bea}/family`, { relation: "child", person_id: ids.Otto }); // stored the other way round
    const s = (await fam(ids.Otto)).suggest.map((x: any) => `${x.relation} ${x.other.display_name} ${x.because}`).sort();
    expect(s).toEqual(["child Ella daughter", "child Ivy daughter", "child Sal son", "parent Ruby mother", "spouse Kat wife"]);
    expect((await fam(ids.Ella)).suggest).toEqual([{ relation: "parent", other: { id: ids.Otto, display_name: "Otto" }, because: "daughter" }]);
    expect((await fam(ids.June)).suggest).toEqual([]);
    // linking through the add-a-relative call: the suggestion goes and the derived family shows
    await req(MOM, `/api/people/${ids.Otto}/family`, { relation: "child", person_id: ids.Ella });
    await req(MOM, `/api/people/${ids.Otto}/family`, { relation: "child", person_id: ids.Sal });
    const ella = await fam(ids.Ella);
    expect(ella.suggest).toEqual([]);
    expect(ella.siblings.map((x: any) => x.display_name)).toEqual(["Sal"]);
    expect((await fam(ids.Otto)).suggest.map((x: any) => x.other.display_name).sort()).toEqual(["Ivy", "Kat", "Ruby"]);
    // a link removed on purpose is not suggested again, from either page
    await req(MOM, `/api/people/${ids.Kat}/family`, { relation: "spouse", person_id: ids.Otto });
    await req(MOM, `/api/people/${ids.Otto}/family/spouse/${ids.Kat}`, undefined, "DELETE");
    await req(MOM, `/api/people/${ids.Otto}/family`, { relation: "child", person_id: ids.Ivy });
    await req(MOM, `/api/people/${ids.Ivy}/family/parent/${ids.Otto}`, undefined, "DELETE");
    expect((await fam(ids.Otto)).suggest.map((x: any) => x.other.display_name)).toEqual(["Ruby"]);
    expect((await fam(ids.Kat)).suggest).toEqual([]);
  });
});

describe("pets (#13)", () => {
  it("tags by hand, suggests from Claude's tags, and leaves hidden photos out of the pet's list", async () => {
    const [p, q, h] = [await mkPhoto(), await mkPhoto(), await mkPhoto()];
    const rr = await req(MOM, "/api/pets", { name: "Rex", species: "Dog" });
    const rex = (await rr.json()) as any;
    expect(rex.species).toBe("dog");
    await assert(q, "tags", ["yard", "puppy"]);
    expect((await get(KID, `/api/photos/${q}/pets`)).suggestion).toEqual({ animal: "dog", pets: [{ id: rex.id, name: "Rex", species: "dog" }] });
    expect((await get(KID, `/api/photos/${p}/pets`)).suggestion).toBeNull();
    for (const x of [p, h]) await req(KID, `/api/photos/${x}/pets/${rex.id}`, undefined, "PUT");
    await hide(h);
    await flag(p);
    const page = await get(KID, `/api/pets/${rex.id}`);
    expect(page.photos).toEqual([expect.objectContaining({ id: p, sensitive: true })]);
    expect((await get(KID, "/api/pets")).pets[0]).toMatchObject({ photo_count: 1, cover: { id: p, sensitive: true } });
    expect((await req(KID, `/api/photos/${h}/pets`)).status).toBe(404);
  });

  it("Not a pet: the suggestion goes away for good on that photo only", async () => {
    const [q, r] = [await mkPhoto(), await mkPhoto()];
    await req(MOM, "/api/pets", { name: "Biscuit", species: "cat" });
    for (const x of [q, r]) await assert(x, "tags", ["kitten"]);
    expect((await req(KID, `/api/photos/${q}/pets/dismiss`, {})).status).toBe(200);
    expect((await get(MOM, `/api/photos/${q}/pets`)).suggestion).toBeNull();
    expect((await get(MOM, `/api/photos/${r}/pets`)).suggestion).toMatchObject({ animal: "cat" });
  });
});

describe("comments and reactions (#16)", () => {
  it("members comment and react; only the writer or an admin deletes; a hidden photo has none to show", async () => {
    const p = await mkPhoto();
    const c = (await (await req(MOM, `/api/photos/${p}/comments`, { text: "That's Grandpa's Buick!" })).json()) as any;
    expect((await req(KID, `/api/photos/${p}/comments/${c.id}`, undefined, "DELETE")).status).toBe(403);
    await req(KID, `/api/photos/${p}/reactions`, { emoji: "❤️" });
    await req(MOM, `/api/photos/${p}/reactions`, { emoji: "❤️" });
    await req(MOM, `/api/photos/${p}/reactions`, { emoji: "❤️" }); // a second tap takes it back
    expect((await req(MOM, `/api/photos/${p}/reactions`, { emoji: "💩" })).status).toBe(400);
    const got = await get(KID, `/api/photos/${p}/comments`);
    expect(got.comments).toEqual([expect.objectContaining({ id: c.id, mine: false, noted: false })]);
    expect(got.reactions).toEqual([{ emoji: "❤️", count: 1, mine: true, names: [KID] }]);
    await hide(p);
    expect((await req(KID, `/api/photos/${p}/comments`)).status).toBe(404);
    expect((await req(ADMIN, `/api/photos/${p}/comments/${c.id}`, undefined, "DELETE")).status).toBe(200);
  });

  it("a comment changes no field; turning it into a note feeds the note reader", async () => {
    const p = await mkPhoto();
    const c = (await (await req(MOM, `/api/photos/${p}/comments`, { text: "Taken at Lake Morton, 1975" })).json()) as any;
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM assertions WHERE subject_id = ?").bind(p).first()).n).toBe(0);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'parse_priors'").first()).n).toBe(0);
    const r = (await (await req(KID, `/api/photos/${p}/comments/${c.id}/note`, {})).json()) as any;
    expect(r).toEqual({ note: `${MOM} said: Taken at Lake Morton, 1975`, note_status: "parsing" });
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'parse_priors'").first()).n).toBe(1);
    expect((await req(KID, `/api/photos/${p}/comments/${c.id}/note`, {})).status).toBe(409);
    // two taps at once add it once
    const d = (await (await req(MOM, `/api/photos/${p}/comments`, { text: "Grandpa took it" })).json()) as any;
    const both = await Promise.all([1, 2].map(async () => (await req(KID, `/api/photos/${p}/comments/${d.id}/note`, {})).status));
    expect(both.sort()).toEqual([200, 409]);
    const note = (await E.DB.prepare("SELECT note FROM photos WHERE id = ?").bind(p).first()).note as string;
    expect(note.split("Grandpa took it").length).toBe(2);
  });
});

describe("voice review (#25)", () => {
  it("lists photos with caption and an unanswered question, leaves hidden ones out, and adds answers to the note", async () => {
    const [p, h, s] = [await mkPhoto(), await mkPhoto(), await mkPhoto()];
    await assert(p, "caption", "A family at a lake");
    await assert(p, "open_questions", ["Which lake is this?"]);
    await hide(h);
    await flag(s);
    const list = (await get(KID, "/api/voice-review")).photos;
    expect(list.map((x: any) => x.id).sort()).toEqual([p, s].sort());
    expect(list.find((x: any) => x.id === p)).toMatchObject({ caption: "A family at a lake", question: "Which lake is this?", sensitive: false });
    expect(list.find((x: any) => x.id === s).sensitive).toBe(true);
    await req(KID, `/api/photos/${p}/note/append`, { text: "Q: Which lake is this? A: Lake Morton" });
    expect((await get(KID, "/api/voice-review")).photos.find((x: any) => x.id === p).question).toBeNull();
    expect((await req(KID, `/api/photos/${h}/note/append`, { text: "x" })).status).toBe(404);
  });
});
