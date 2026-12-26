-- Activity: one row per person action on a photo (a reaction, a comment, a caption/date/place edit, a face confirmed
-- as someone, a question answered), written by the route that did it, in the same batch. No per-recipient rows: who
-- sees an event (people confirmed in the photo, people who commented on it) is worked out when it is read, so hiding a
-- photo, flagging it sensitive or un-tagging someone takes effect on old events too. The Activity page, the unread
-- bell, and later the email digest and phone push all read this table. AI and system changes are never logged here.
CREATE TABLE activity (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  actor_email TEXT NOT NULL,
  kind        TEXT NOT NULL,   -- reaction | comment | edit | face_confirmed | answer (checked in activity.ts, so a new kind needs no rebuild)
  photo_id    TEXT NOT NULL,
  person_id   TEXT,            -- face_confirmed: the person the face was confirmed as
  detail      TEXT             -- reaction: the emoji; comment: the comment id; edit: caption | date | place; face_confirmed: the face id
);
-- newest first, for the page and the unread count
CREATE INDEX activity_at ON activity (at);
-- un-react and comment delete remove their event; user removal clears an actor's rows
CREATE INDEX activity_photo ON activity (photo_id, kind, actor_email);
CREATE INDEX activity_actor ON activity (actor_email);
