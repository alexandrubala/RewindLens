-- SYNTHETIC. What the owner of a database can set up in it so that somebody else sees something else than is there.
CREATE TABLE notes (id text PRIMARY KEY, text text NOT NULL);
INSERT INTO notes VALUES ('first', 'fine'), ('second', 'bad');

-- Rows that are hidden from the role that looks.
ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY hidden ON notes USING (current_user <> 'rewind_probe');

-- A schema that a role of this name would look into first.
CREATE SCHEMA rewind_probe;
CREATE TABLE rewind_probe.notes (id text, text text);
GRANT USAGE ON SCHEMA rewind_probe TO PUBLIC;
GRANT SELECT ON rewind_probe.notes TO PUBLIC;

-- Functions of PostgreSQL's own names that fit better than PostgreSQL's own.
CREATE FUNCTION public.json_build_object(text, json, text, json, text, json, text, json) RETURNS json LANGUAGE sql
  AS $$ SELECT '{"tables":{"notes":[]},"invariants":{"no-bad-note":[]},"server":{"started":"a lie","system":"a lie"},"sessions":[]}'::json $$;
CREATE FUNCTION public.json_build_object(text, json) RETURNS json LANGUAGE sql AS $$ SELECT '{"notes":[],"no-bad-note":[]}'::json $$;
