-- TEST ONLY.
CREATE TABLE locks (id text PRIMARY KEY);
CREATE TABLE taken (name text NOT NULL);
INSERT INTO locks VALUES ('x'), ('y');
