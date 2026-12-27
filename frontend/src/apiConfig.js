// Single source of truth for the backend URL. Every module must import from here so
// tunnel URL changes only need to be made in one place.
export const NGROK_URL = "https://skeptic-resample-caution.ngrok-free.dev";

export const SAME_ORIGIN_API = import.meta.env?.VITE_ATLAS_SAME_ORIGIN === "true" || window.location.port === "3000";
export const API_BASE = SAME_ORIGIN_API ? "" : window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1"
  ? "http://localhost:3000"
  : (import.meta.env?.VITE_API_BASE_URL || NGROK_URL);
