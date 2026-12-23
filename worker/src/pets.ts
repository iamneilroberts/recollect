// #13 pets: their own records (not people: no sign-in, no sharing choice, no face matching) tagged on photos by hand.
// No animal detector runs on the homelab (none is installed, see DESIGN); Claude's scene tags ("dog", "cat") only
// suggest that a family pet may be in a photo, and a person picks which one.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { liveAssertions, resolve } from "./shown";
import { newId } from "./ulid";
import { isSensitive, notHidden } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;
const isYear = (v: unknown) => Number.isInteger(v) && (v as number) >= 1800 && (v as number) <= 2100;
const str = (max: number) => (v: unknown) => v === null || (typeof v === "string" && v.trim().length <= max);

/** Claude's tag words that mean an animal, and the kind of pet each suggests. */
const ANIMALS: Record<string, string> = {
  dog: "dog", dogs: "dog", puppy: "dog", puppies: "dog", cat: "cat", cats: "cat", kitten: "cat", kittens: "cat",
  horse: "horse", horses: "horse", pony: "horse", rabbit: "rabbit", bunny: "rabbit", bird: "bird", parrot: "bird", budgie: "bird",
  hamster: "hamster", "guinea pig": "guinea pig", goat: "goat", fish: "fish",
};

type PetIn = { name?: string; species?: string | null; birth_year?: number | null; death_year?: number | null; notes?: string | null };

function validatePet(b: any, partial: boolean): PetIn | null {
  if (!b || typeof b !== "object" || Array.isArray(b)) return null;
  const v: PetIn = {};
  if (b.name !== undefined) {
    if (typeof b.name !== "string" || !b.name.trim() || b.name.trim().length > 100) return null;
    v.name = b.name.trim();
  } else if (!partial) return null;
  if (b.species !== undefined) { if (!str(40)(b.species)) return null; v.species = b.species?.trim().toLowerCase() || null; }
  if (b.notes !== undefined) { if (!str(2000)(b.notes)) return null; v.notes = b.notes?.trim() || null; }
  for (const k of ["birth_year", "death_year"] as const)
    if (b[k] !== undefined) { if (!(b[k] === null || isYear(b[k]))) return null; v[k] = b[k]; }
  return v;
}

/** Photos a pet list shows: ready, kept, fronts, not hidden (#17). Sensitive ones are listed and blurred (#20). */
const SEEN = (t: string) => `${t}.status = 'ready' AND ${t}.discarded = 0 AND ${t}.back_of IS NULL AND ${notHidden(t)}`;

const petOut = (r: any) => ({
  id: r.id, name: r.name, species: r.species, birth_year: r.birth_year, death_year: r.death_year, notes: r.notes,
  photo_count: r.photo_count ?? 0,
  cover: r.c_id ? { id: r.c_id, copies_v: r.c_v, rotation: r.c_rot, sensitive: !!r.c_sens } : null,
});

const PET_SQL = `SELECT pe.*,
    (SELECT COUNT(*) FROM photo_pets t JOIN photos p ON p.id = t.photo_id WHERE t.pet_id = pe.id AND ${SEEN("p")}) AS photo_count,
    cp.id AS c_id, cp.copies_v AS c_v, cp.rotation AS c_rot, ${isSensitive("cp")} AS c_sens
  FROM pets pe
  LEFT JOIN photos cp ON cp.id = (SELECT p.id FROM photo_pets t JOIN photos p ON p.id = t.photo_id
                                  WHERE t.pet_id = pe.id AND ${SEEN("p")} ORDER BY ${isSensitive("p")}, t.added_at DESC LIMIT 1)`;

export const petsApi = new Hono<HEnv>();

const getPet = async (db: D1Database, id: string) =>
  ID_RE.test(id) ? db.prepare(`${PET_SQL} WHERE pe.id = ?`).bind(id).first<any>() : null;

petsApi.get("/pets", async (c) => {
  const { results } = await c.env.DB.prepare(`${PET_SQL} ORDER BY pe.name COLLATE NOCASE, pe.id`).all<any>();
  return c.json({ pets: results.map(petOut) });
});

petsApi.post("/pets", async (c) => {
  const v = validatePet(await c.req.json().catch(() => null), false);
  if (!v) return c.json({ error: "invalid body" }, 400);
  if (typeof v.birth_year === "number" && typeof v.death_year === "number" && v.death_year < v.birth_year)
    return c.json({ error: "death_year is before birth_year" }, 400);
  const id = newId(), now = Date.now();
  await c.env.DB.prepare(
    "INSERT INTO pets (id, name, species, birth_year, death_year, notes, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(id, v.name, v.species ?? null, v.birth_year ?? null, v.death_year ?? null, v.notes ?? null, c.get("email"), now, now).run();
  return c.json(petOut(await getPet(c.env.DB, id)));
});

petsApi.get("/pets/:id", async (c) => {
  const pet = await getPet(c.env.DB, c.req.param("id"));
  if (!pet) return c.json({ error: "not found" }, 404);
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.copies_v, p.rotation, ${isSensitive("p")} AS sensitive FROM photo_pets t JOIN photos p ON p.id = t.photo_id
     WHERE t.pet_id = ? AND ${SEEN("p")} ORDER BY p.batch_id, p.seq, p.id LIMIT 1000`,
  ).bind(pet.id).all<any>();
  return c.json({ pet: petOut(pet), photos: results.map((p) => ({ ...p, sensitive: !!p.sensitive })) });
});

petsApi.patch("/pets/:id", async (c) => {
  const db = c.env.DB;
  const cur = await getPet(db, c.req.param("id"));
  if (!cur) return c.json({ error: "not found" }, 404);
  const v = validatePet(await c.req.json().catch(() => null), true);
  if (!v) return c.json({ error: "invalid body" }, 400);
  const birth = v.birth_year !== undefined ? v.birth_year : cur.birth_year, death = v.death_year !== undefined ? v.death_year : cur.death_year;
  if (typeof birth === "number" && typeof death === "number" && death < birth) return c.json({ error: "death_year is before birth_year" }, 400);
  const keys = Object.keys(v) as (keyof PetIn)[];
  if (keys.length)
    await db.prepare(`UPDATE pets SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).bind(...keys.map((k) => v[k]), Date.now(), cur.id).run();
  return c.json(petOut(await getPet(db, cur.id)));
});

petsApi.delete("/pets/:id", async (c) => {
  const id = c.req.param("id");
  if (!(await getPet(c.env.DB, id))) return c.json({ error: "not found" }, 404);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM photo_pets WHERE pet_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM pets WHERE id = ?").bind(id),
  ]);
  return c.json({ ok: true });
});

// ---- a photo's pets (the /api/photos/:id/* guard answers 404 for a hidden photo) ----

const readyPhoto = (db: D1Database, id: string) =>
  ID_RE.test(id) ? db.prepare("SELECT id FROM photos WHERE id = ? AND status = 'ready'").bind(id).first() : null;

const tagged = async (db: D1Database, photoId: string) => (await db.prepare(
  "SELECT pe.id, pe.name, pe.species FROM photo_pets t JOIN pets pe ON pe.id = t.pet_id WHERE t.photo_id = ? ORDER BY pe.name COLLATE NOCASE",
).bind(photoId).all<{ id: string; name: string; species: string | null }>()).results;

/** The animal Claude's tags (or its "pet or animal" category) name for a photo, or null. */
export function animalIn(tags: unknown, category: unknown): string | null {
  for (const t of Array.isArray(tags) ? tags : []) {
    const w = typeof t === "string" ? t.trim().toLowerCase() : "";
    if (ANIMALS[w]) return ANIMALS[w];
  }
  return category === "pet or animal" ? "animal" : null;
}

petsApi.get("/photos/:id/pets", async (c) => {
  const db = c.env.DB, id = c.req.param("id");
  if (!(await readyPhoto(db, id))) return c.json({ error: "not found" }, 404);
  const pets = await tagged(db, id);
  let suggestion = null;
  if (!pets.length && !(await db.prepare("SELECT 1 FROM pet_dismissed WHERE photo_id = ?").bind(id).first())) {
    const shown = resolve(await liveAssertions(db, [id], ["tags", "category"])).get(id) ?? {};
    const animal = animalIn(shown.tags?.value, shown.category?.value);
    if (animal) {
      const { results: all } = await db.prepare("SELECT id, name, species FROM pets ORDER BY name COLLATE NOCASE LIMIT 200").all<any>();
      const same = all.filter((p) => p.species === animal);
      suggestion = { animal, pets: same.length ? same : all };
    }
  }
  return c.json({ pets, suggestion });
});

/** "Not a pet": no pet suggestion on this photo again (tagging a pet by hand still works). */
petsApi.post("/photos/:id/pets/dismiss", async (c) => {
  const db = c.env.DB, id = c.req.param("id");
  if (!(await readyPhoto(db, id))) return c.json({ error: "not found" }, 404);
  await db.prepare("INSERT OR IGNORE INTO pet_dismissed (photo_id, dismissed_by, dismissed_at) VALUES (?, ?, ?)").bind(id, c.get("email"), Date.now()).run();
  return c.json({ ok: true });
});

petsApi.put("/photos/:id/pets/:pet", async (c) => {
  const db = c.env.DB, { id, pet } = c.req.param();
  if (!(await readyPhoto(db, id))) return c.json({ error: "not found" }, 404);
  if (!(await getPet(db, pet))) return c.json({ error: "unknown pet" }, 400);
  await db.prepare("INSERT OR IGNORE INTO photo_pets (photo_id, pet_id, added_by, added_at) VALUES (?, ?, ?, ?)").bind(id, pet, c.get("email"), Date.now()).run();
  return c.json({ pets: await tagged(db, id) });
});

petsApi.delete("/photos/:id/pets/:pet", async (c) => {
  const db = c.env.DB, { id, pet } = c.req.param();
  if (!(await readyPhoto(db, id))) return c.json({ error: "not found" }, 404);
  await db.prepare("DELETE FROM photo_pets WHERE photo_id = ? AND pet_id = ?").bind(id, pet).run();
  return c.json({ pets: await tagged(db, id) });
});
