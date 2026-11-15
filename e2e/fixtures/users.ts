import { NAMESPACE } from "./namespace.ts";

// The sign-in states the harness makes (.a6g/harness.json auth.states): one account each, made under the run's
// namespace by the auth project through the app's own sign-up (e2e/auth.setup.ts). The app has one kind of person,
// and each sees only their own memory, so the states are three of that kind, by what they're for:
//
//   member   the one the page checks photograph. Furnished once by the auth project and never written to by a spec,
//            so /connect, /audit and the overview show the same picture run after run.
//   member2  a neighbour with a record of their own: what the access tests try to reach from another account.
//   tester   furnished like the member, for the specs that make and remove records (keys, memories, audit rows).
export const STATES = ["member", "member2", "tester"] as const;
export type State = (typeof STATES)[number];

// The states a spec may write to. The member's account is the page checks' picture; a spec reads it at most.
export const WRITABLE: readonly State[] = ["member2", "tester"];

export interface SeedUser {
  state: State;
  name: string;
  email: string;
  password: string;
}

const NAMES: Record<State, string> = {
  member: "Harness Member",
  member2: "Harness Neighbour",
  tester: "Harness Tester",
};

// Made-up people on a reserved domain (.test, RFC 2606): never a real address. The email carries the namespace and
// names the run (the cleanup project finds a run's accounts by it); the display name stays fixed so the pages read the
// same ("Harness's memory") on every run.
export const seedUser = (state: State): SeedUser => ({
  state,
  name: NAMES[state],
  email: `${NAMESPACE}-${state}@strata.test`,
  // A made-up account in the team's own database: derived from the namespace, 10 characters or more, no real credential.
  password: `${NAMESPACE}-${state}-harness-pw`,
});

// Where the auth project saves each state; git ignores the folder. One fixed path per state, shared by the suite's
// auth project and the page checks' (a6g pages), on purpose: the suite's cleanup removes them all when it's through
// (e2e/cleanup.teardown.ts says why a saved state must not outlive the app process that made it).
export const stateFile = (state: State): string => `e2e/.auth/${state}.json`;
