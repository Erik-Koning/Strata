import { NAMESPACE } from "./namespace.ts";

// The sign-in states the harness makes (.a6g/harness.json auth.states): one account each, made under the run's
// namespace by the auth project through the app's own sign-up (e2e/auth.setup.ts). The app has one kind of person,
// and each sees only their own memory, so there are two of that kind: the access tests need one opening another's.
export const STATES = ["member", "member2"] as const;
export type State = (typeof STATES)[number];

export interface SeedUser {
  state: State;
  name: string;
  email: string;
  password: string;
}

// Made-up people on a reserved domain (.test, RFC 2606): never a real address. The email carries the namespace and
// names the run; the display name stays fixed so the pages read the same ("Harness's memory") on every run.
export const seedUser = (state: State): SeedUser => ({
  state,
  name: state === "member" ? "Harness Member" : "Harness Neighbour",
  email: `${NAMESPACE}-${state}@strata.test`,
  // A made-up account in the team's own database: derived from the namespace, 10 characters or more, no real credential.
  password: `${NAMESPACE}-${state}-harness-pw`,
});

// Where the auth project saves each state; git ignores the folder.
export const stateFile = (state: State): string => `e2e/.auth/${state}.json`;
