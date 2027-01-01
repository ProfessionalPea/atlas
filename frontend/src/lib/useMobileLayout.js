import { useSyncExternalStore } from "react";

const query = "(max-width: 767px)";
const subscribe = callback => {
  const media = window.matchMedia(query);
  media.addEventListener("change", callback);
  return () => media.removeEventListener("change", callback);
};
const getSnapshot = () => typeof window !== "undefined" && window.matchMedia(query).matches;
export default function useMobileLayout() {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
