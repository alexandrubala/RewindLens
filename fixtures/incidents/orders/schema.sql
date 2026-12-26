-- SYNTHETIC. A small shop. No line of this is anyone's real data.
CREATE TABLE stock (
  sku text PRIMARY KEY,
  price integer NOT NULL CHECK (price > 0),
  -- The shop's own count of what is left. This constraint holds all through the incident, and does not prevent it.
  available integer NOT NULL CHECK (available >= 0)
);

-- What was really carried into the warehouse. Nothing ever changes a row in here.
CREATE TABLE deliveries (
  delivery bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sku text NOT NULL REFERENCES stock,
  units integer NOT NULL CHECK (units > 0)
);

CREATE TABLE orders (id text PRIMARY KEY);

CREATE TABLE order_lines (
  order_id text NOT NULL REFERENCES orders,
  sku text NOT NULL REFERENCES stock,
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, sku)
);

CREATE TABLE reservations (
  order_id text NOT NULL REFERENCES orders,
  sku text NOT NULL REFERENCES stock,
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, sku)
);

INSERT INTO stock (sku, price, available) VALUES ('BOWL', 1800, 5), ('MUG', 900, 12), ('PLATE', 1200, 8), ('VASE', 6400, 2);
INSERT INTO deliveries (sku, units) VALUES ('BOWL', 5), ('MUG', 12), ('PLATE', 8), ('VASE', 2);
