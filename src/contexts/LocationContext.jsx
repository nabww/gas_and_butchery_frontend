import { createContext, useContext, useEffect, useState } from "react";
import { listLocations } from "../lib/api";

const LocationContext = createContext(null);

export function LocationProvider({ children, staff }) {
  const [locations, setLocations] = useState([]);
  const [activeLocationId, setActiveLocationId] = useState(() => localStorage.getItem("activeLocationId") || "");
  const canViewAllLocations = staff?.role === "admin" || !!staff?.canSwitchLocation;
  const allowedIds = [staff?.locationId, ...(staff?.locationIds || [])].filter(Boolean).map(String);
  const accessKey = allowedIds.join(",");
  const canSwitchLocation = canViewAllLocations || allowedIds.some((id) => id !== String(staff?.locationId));
  const switchableLocations = locations.filter((loc) => loc.is_active && (canViewAllLocations || allowedIds.includes(String(loc.id))));
  // Shared tills must not retain a previous user's unauthorized shop selection.
  const safeLocationId = (!activeLocationId && canViewAllLocations) ||
    (activeLocationId && (canViewAllLocations || allowedIds.includes(String(activeLocationId))))
    ? activeLocationId : String(staff?.locationId || "");

  useEffect(() => {
    if (safeLocationId) localStorage.setItem("activeLocationId", safeLocationId);
    else localStorage.removeItem("activeLocationId");
    setActiveLocationId(safeLocationId);
  }, [safeLocationId, accessKey]);

  useEffect(() => {
    let cancelled = false;
    listLocations().then((data) => {
      if (!cancelled) setLocations(data || []);
    }).catch((err) => console.warn("Failed to load locations", err));
    return () => { cancelled = true; };
  }, [staff?.id, accessKey]);

  const setLocation = (id) => {
    if (!canSwitchLocation) return;
    if (!id ? !canViewAllLocations : !switchableLocations.some((loc) => String(loc.id) === String(id))) return;
    // Reload to clear offline/in-memory data belonging to the previous shop.
    if (id) localStorage.setItem("activeLocationId", id);
    else localStorage.removeItem("activeLocationId");
    if (String(id) !== String(safeLocationId)) window.location.reload();
    else setActiveLocationId(id);
  };

  return <LocationContext.Provider value={{ locations, switchableLocations, canSwitchLocation, canViewAllLocations,
    activeLocationId: safeLocationId, setActiveLocationId: setLocation }}>{children}</LocationContext.Provider>;
}

export function useActiveLocation() {
  const ctx = useContext(LocationContext);
  if (!ctx) throw new Error("useActiveLocation must be used within LocationProvider");
  return ctx;
}
