"use client";
// What the list's status line says, shared by the list and the "Add a memory" form, so a save is said in the same
// role=status line as Keep, Archive, Restore and Forget (rubric 3), whichever of them put it there.
import { createContext, type Dispatch, type ReactNode, type SetStateAction, useContext, useState } from "react";
import type { StatusChange } from "./status-note.ts";

export type Counts = { memories: number; summaries: number; events: number };
// What a forget removed, or which change happened (and whether it did).
export type Done = ({ kind: "forgot" } & Counts) | { kind: StatusChange; ok: boolean };

type Line = [Done | null, Dispatch<SetStateAction<Done | null>>];
const StatusLine = createContext<Line | null>(null);

export function StatusLineProvider({ children }: { children: ReactNode }) {
  const line = useState<Done | null>(null);
  return <StatusLine.Provider value={line}>{children}</StatusLine.Provider>;
}

// The shared line inside a provider; a line of the component's own outside one.
export function useStatusLine(): Line {
  const shared = useContext(StatusLine);
  const own = useState<Done | null>(null);
  return shared ?? own;
}
