import { describe, expect, it } from "vitest";
import { parseTranscript } from "../src/transcript.ts";

// Made up, in the redactor's shape: "ghp_" and 36 letters and digits.
const TOKEN = `ghp_${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
const line = (text: string) => JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: text } });

describe("parseTranscript", () => {
  it("redacts a secret that straddles the 8000-character cut, not just the part before it", () => {
    const text = `${"x".repeat(7970)} ${TOKEN} and more after it ${"y".repeat(200)}`;
    const [message] = parseTranscript(line(text));
    expect(message?.text.length).toBeLessThanOrEqual(8000);
    expect(message?.text).not.toContain("ghp_");
    expect(message?.text).not.toContain("abcdefghijklmnop");
    expect(message?.text).toContain("[REDACTED:github-token]");
  });

  it("redacts a secret in a short message and keeps the rest of the words", () => {
    const [message] = parseTranscript(line(`deploy with ${TOKEN} please`));
    expect(message?.text).toBe("deploy with [REDACTED:github-token] please");
  });

  it("still cuts a long message at 8000 characters", () => {
    const [message] = parseTranscript(line("z".repeat(9000)));
    expect(message?.text).toHaveLength(8000);
  });
});
