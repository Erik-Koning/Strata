import { describe, expect, it } from "vitest";
import { projectLabel } from "../components/chips.tsx";

describe("projectLabel", () => {
  it("reads the every-project scope as words, the way /memories and /audit show it", () => {
    expect(projectLabel("*")).toBe("all projects");
  });

  it("keeps a named project as it is", () => {
    expect(projectLabel("acme/web")).toBe("acme/web");
  });
});
