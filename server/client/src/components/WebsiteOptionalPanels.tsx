import { lazy, Suspense, type ComponentProps, type ReactNode } from "react";
const Versions = lazy(() => import("./WebsiteVersions").then(module => ({ default: module.WebsiteVersions })));
const Assistant = lazy(() => import("./WebsiteAssistant").then(module => ({ default: module.WebsiteAssistant })));
const Quality = lazy(() => import("./WebsiteQualityPanel").then(module => ({ default: module.WebsiteQualityPanel })));
function Loading({ children }: { children: ReactNode }) {
  return <Suspense fallback={<p role="status" className="dx-hint dx-pad">Loading panel…</p>}>{children}</Suspense>;
}
export function WebsiteVersions(props: ComponentProps<typeof Versions>) { return <Loading><Versions {...props} /></Loading>; }
export function WebsiteAssistant(props: ComponentProps<typeof Assistant>) { return <Loading><Assistant {...props} /></Loading>; }
export function WebsiteQualityPanel(props: ComponentProps<typeof Quality>) { return <Loading><Quality {...props} /></Loading>; }
