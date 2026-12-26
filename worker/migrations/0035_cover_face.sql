-- A person's chosen face shot (People, Faces wall, Connections). NULL, or a face no longer confirmed as them on a shown
-- photo: the largest confirmed face is used, as before.
ALTER TABLE people ADD COLUMN cover_face_id TEXT;
