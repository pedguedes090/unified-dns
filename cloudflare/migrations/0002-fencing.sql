-- Additive, idempotent. Existing rules, profiles and approval pointers unchanged.
CREATE TABLE IF NOT EXISTS control_generation (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  epoch INTEGER NOT NULL CHECK(epoch >= 0 AND epoch <= 9007199254740991)
);
INSERT OR IGNORE INTO control_generation VALUES (1, 0);
