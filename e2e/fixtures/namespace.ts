// The run's namespace: A6G_NAMESPACE, which the factory sets per run (b12 for a builder's branch, verify-… and pages-…
// for its own; playwright.config.ts makes one for a local run). Every account a run makes is named after it, so a run
// finds its own records, never another run's or the seed's, and never changes what it didn't make.
export const NAMESPACE: string = (process.env.A6G_NAMESPACE ?? "local").toLowerCase().replace(/[^a-z0-9-]+/g, "-");

// An id of the run's own, for what has to be unique across the whole database (an event's id, say).
export const named = (what: string): string => `${NAMESPACE}-${what}`;

// The project the run's memories live under. Each account is a boundary of its own (the app shows a person only
// their own memory), so inside it the names stay fixed and the page checks compare the same picture run after run.
export const PROJECT = "strata/harness";
