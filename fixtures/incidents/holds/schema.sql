-- SYNTHETIC. A small shop for furniture. No line of this is anyone's real data.
CREATE TABLE stock (
  sku text PRIMARY KEY,
  price integer NOT NULL CHECK (price > 0),
  -- The shop's own count of what lies in the warehouse. It may go below zero: nothing here stops it, as in many a real shop.
  on_hand integer NOT NULL
);

-- What was really carried into the warehouse. Nothing ever changes a row in here.
CREATE TABLE deliveries (
  delivery bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sku text NOT NULL REFERENCES stock,
  units integer NOT NULL CHECK (units > 0)
);

CREATE TABLE orders (
  id text PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('pending', 'paid', 'cancelled'))
);

CREATE TABLE order_lines (
  order_id text NOT NULL REFERENCES orders,
  sku text NOT NULL REFERENCES stock,
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, sku)
);

-- Units that are promised to an order and still lie in the warehouse. A row goes when they are taken off the stock.
CREATE TABLE holds (
  order_id text NOT NULL REFERENCES orders,
  sku text NOT NULL REFERENCES stock,
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, sku)
);

INSERT INTO stock (sku, price, on_hand) VALUES ('DESK', 24000, 6), ('LAMP', 5200, 1), ('RUG', 8900, 2), ('SHELF', 7400, 4);
INSERT INTO deliveries (sku, units) VALUES ('DESK', 6), ('LAMP', 1), ('RUG', 2), ('SHELF', 4);
