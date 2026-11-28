import { describe, expect, it } from "vitest";
import { migrate, openAdminDatabase } from "./admin-database";

describe("migrate", () => {
  it("applies a module's steps once each, in order, and the new ones later", () => {
    const db = openAdminDatabase(":memory:");
    const steps = [
      "CREATE TABLE sample (id INTEGER PRIMARY KEY) STRICT",
      "ALTER TABLE sample ADD COLUMN name TEXT",
    ];
    expect(migrate(db, "sample", steps.slice(0, 1))).toBe(1);
    expect(migrate(db, "sample", steps.slice(0, 1))).toBe(0);
    expect(migrate(db, "sample", steps)).toBe(1);
    db.run("INSERT INTO sample (name) VALUES ('ok')");
    expect(
      db
        .query<{ module: string; step: number }, []>(
          "SELECT module, step FROM schema_migrations ORDER BY step",
        )
        .all(),
    ).toEqual([
      { module: "sample", step: 1 },
      { module: "sample", step: 2 },
    ]);
  });

  it("applies nothing of a step that fails", () => {
    const db = openAdminDatabase(":memory:");
    expect(() =>
      migrate(db, "broken", [
        "CREATE TABLE half (id INTEGER PRIMARY KEY); CREATE TABLE half (id INTEGER)",
      ]),
    ).toThrow();
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name = 'half'").all(),
    ).toEqual([]);
  });
});
