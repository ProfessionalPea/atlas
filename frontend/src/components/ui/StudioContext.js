import { createContext } from "react";

// Portals keep React context even when a drawer renders outside the app shell.
export const StudioContext = createContext(false);
export const RecentContext = createContext(null);
