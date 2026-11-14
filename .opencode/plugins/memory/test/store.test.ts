import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openStore } from "../store.ts";

const home = () => mkdtempSync(join(tmpdir(), "strata-oc-store-"));

describe("store", () => {
  it("keeps exact bytes, survives being opened again, and lists keys in order", () => {
    const dir = home();
    const store = openStore(dir);
    const block = "<memory-frozen>\n- [fact] ünïcode and trailing space \n</memory-frozen>";
    store.set("fz:ses_1", block);
    store.set("ob:01B", "b");
    store.set("ob:01A", "a");
    const again = openStore(dir);
    expect(again.get("fz:ses_1")).toBe(block);
    expect(again.keys("ob:")).toEqual(["ob:01A", "ob:01B"]);
    again.delete("ob:01A");
    expect(again.keys("ob:")).toEqual(["ob:01B"]);
    expect(again.get("missing")).toBeNull();
    expect(readdirSync(again.dir).some((f) => f.endsWith(".tmp"))).toBe(false);
  });

  it("keeps a session id with any characters in one file of its own", () => {
    const store = openStore(home());
    store.set("fz:ses/../x", "1");
    expect(store.get("fz:ses/../x")).toBe("1");
    expect(store.keys("fz:")).toEqual(["fz:ses/../x"]);
  });
});
