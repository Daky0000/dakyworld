import { useMemo, useState } from "react";
import type { SiteFieldRow } from "./types";
export type LayerPreference = { name?: string; locked?: boolean };
export function useLayerOrganization(key: string, fields: SiteFieldRow[]) {
  const [preferences, setPreferences] = useState<Record<string, LayerPreference>>(() => {
    try { return JSON.parse(localStorage.getItem(key) ?? "{}"); } catch { return {}; }
  });
  const locked = useMemo(() => {
    const byId = new Map(fields.map(field => [field.id, field]));
    const result = new Set<string>();
    for (const field of fields) {
      let id: string | undefined = field.id;
      const visited = new Set<string>();
      while (id && !visited.has(id)) {
        visited.add(id);
        if (preferences[id]?.locked) { result.add(field.id); break; }
        id = byId.get(id)?.parentId;
      }
    }
    return result;
  }, [fields, preferences]);
  const update = (id: string, patch: LayerPreference) => setPreferences(current => {
    const next = { ...current, [id]: { ...current[id], ...patch } };
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Personal organization is optional. */ }
    return next;
  });
  return { preferences, locked, update };
}
