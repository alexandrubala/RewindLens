-- TEST ONLY.
CREATE TABLE campaigns (id text PRIMARY KEY, budget integer NOT NULL);
CREATE TABLE redemptions (voucher text PRIMARY KEY, campaign text NOT NULL REFERENCES campaigns, amount integer NOT NULL CHECK (amount > 0));
