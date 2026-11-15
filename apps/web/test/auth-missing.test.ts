import { describe, expect, it } from "vitest";
import { missing } from "../app/(auth)/missing.ts";

const signUp = ["name", "email"] as const;
const signIn = ["email", "password"] as const;

// The form names only what's empty, and focus goes to the first empty field.
describe("missing", () => {
  it("names only the name when the email is filled", () => {
    expect(missing({ name: "", email: "a@example.test" }, [...signUp])).toEqual({
      error: "Enter your name.",
      field: "name",
    });
  });

  it("names only the email when the name is filled", () => {
    expect(missing({ name: "Ada", email: "" }, [...signUp])).toEqual({ error: "Enter your email.", field: "email" });
  });

  it("names both, and starts at the name, when both are empty", () => {
    expect(missing({ name: "", email: "" }, [...signUp])).toEqual({
      error: "Enter your name and your email.",
      field: "name",
    });
  });

  it("names the password on sign-in when only it is empty", () => {
    expect(missing({ email: "a@example.test", password: "" }, [...signIn])).toEqual({
      error: "Enter your password.",
      field: "password",
    });
  });

  it("is null when nothing is missing", () => {
    expect(missing({ email: "a@example.test", password: "x" }, [...signIn])).toBeNull();
  });
});
