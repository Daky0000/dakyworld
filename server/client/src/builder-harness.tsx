import { DemoAnalyticsModal } from "./components/DemoAnalyticsModal";
import { AgentRequests } from "./pages/AgentRequests";
import type { Demo } from "./lib/types";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, MemoryRouter, Route, Routes, useLocation, Link, createBrowserRouter, RouterProvider } from "react-router-dom";
import { AuthProvider } from "./lib/auth";
import { WebsiteEditor } from "./pages/WebsiteEditor";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WebsiteImageFraming } from "./components/WebsiteImageFraming";
import { WebsitePresetPicker, WebsitePresetRollout, WebsitePresetSettings } from "./components/WebsiteBrandPresets";
import { PublishProgress, type PublishJobStatus } from "./components/PublishStatus";
import { WebsiteStyleTab } from "./components/WebsiteStyleTab";
import type { BrandPreset } from "./lib/websiteBrandPresets";
import "./index.css";
import { InteractionHarness } from "./interaction-harness";
import { WebsiteWelcomeFlow } from "./components/WebsiteWelcomeFlow";
import { WebsiteDeployPanel } from "./components/WebsiteDeployPanel";
import { PublishingHarness } from "./publishing-harness";

function Harness() {
  const [style, setStyle] = useState("");
  const [simple, setSimple] = useState(true);
  const [presets, setPresets] = useState<BrandPreset[]>([{ id: "primary", name: "Primary button", target: "button", styles: { "background-color": "#3157ff", padding: "12px 24px" } }]);
  const [state, setState] = useState<PublishJobStatus["state"]>("VERIFYING");
  return <main className="mx-auto max-w-5xl space-y-6 p-6">
    <h1 className="text-2xl font-semibold">Website builder · editing controls</h1>
    <div className="grid gap-6 md:grid-cols-2"><section className="rounded-xl border border-line bg-white p-4"><h2 className="mb-3 text-lg">Client editing</h2><label><input type="checkbox" checked={!simple} onChange={e => setSimple(!e.target.checked)} /> Designer controls</label><WebsitePresetPicker presets={presets} kind="button" tag="a" style={style} onApply={setStyle} /><div className="website-editor dx-editor"><WebsiteStyleTab style={style} sourceStyle="" inheritedStyle="" computed={{}} facts={{ kind: "button", tag: "a", display: "inline-block", parentDisplay: "block", position: "static" }} device="desktop" readOnly={false} designer={!simple} onChange={(next) => setStyle(next)} onCommit={() => {}} /></div><output data-testid="style" className="block break-words text-xs">{style}</output></section>
    <section className="rounded-xl border border-line bg-white p-4"><h2 className="mb-3 text-lg">Image framing</h2><WebsiteImageFraming src="/builder-fixture.svg" style={style} onApply={setStyle} /></section></div>
    <label>Publishing state<select aria-label="Publishing state" value={state} onChange={e => setState(e.target.value as PublishJobStatus["state"])}>{["QUEUED", "VERIFYING", "COMPLETED", "VERIFY_FAILED", "COMMIT_FAILED", "RECONCILIATION_REQUIRED"].map(value => <option key={value}>{value}</option>)}</select></label>
    <PublishProgress status={{ id: "job", state, label: state, verifyUrl: "https://example.com/", attempts: 0, lastError: null, deployedInSeconds: null }} />
    <WebsitePresetSettings presets={presets} onChange={setPresets} />
    <WebsitePresetRollout siteId="demo" presets={presets} disabled={false} />
  </main>;
}
/** Where the welcome flow sent somebody, for checks/browser/welcomeFlow.mjs. */
function Landed() {
  const location = useLocation();
  return <p data-testid="landed">{location.pathname + location.search}</p>;
}

function EditorRoutes() {
  return <AuthProvider><Routes>
    <Route path="/website/pages/:pageId" element={<div style={{ height: "100dvh" }}><WebsiteEditor /></div>} />
    <Route path="*" element={<Link to="/website/pages/one">Open editor</Link>} />
  </Routes></AuthProvider>;
}
const historyHarness = new URLSearchParams(location.search).has("browserHistory") ? createBrowserRouter([{ path: "*", element: <EditorRoutes /> }]) : null;
function EditorHarness() { return historyHarness ? <RouterProvider router={historyHarness} /> : <MemoryRouter initialEntries={["/website/pages/one"]}><EditorRoutes /></MemoryRouter>; }

createRoot(document.getElementById("root")!).render(<React.StrictMode><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{new URLSearchParams(location.search).has("agentRequests") ? <main className="mx-auto max-w-6xl p-6"><AgentRequests /></main> : new URLSearchParams(location.search).has("analytics") ? <DemoAnalyticsModal demo={{ id: "geo-demo", title: "Geo fixture", businessName: "Fixture" } as Demo} open onClose={() => {}} /> : new URLSearchParams(location.search).has("welcome") ? <MemoryRouter initialEntries={["/website/welcome"]}><AuthProvider><Routes><Route path="/website/welcome" element={<WebsiteWelcomeFlow />} /><Route path="*" element={<Landed />} /></Routes></AuthProvider></MemoryRouter> : new URLSearchParams(location.search).has("publishing") ? <main className="mx-auto max-w-4xl p-6"><PublishingHarness /></main> : new URLSearchParams(location.search).has("deploy") ? <main className="mx-auto max-w-3xl p-6"><WebsiteDeployPanel siteId="demo" /></main> : new URLSearchParams(location.search).has("editor") ? <EditorHarness /> : <BrowserRouter>{new URLSearchParams(location.search).has("interaction") ? <InteractionHarness /> : <Harness />}</BrowserRouter>}</QueryClientProvider></React.StrictMode>);
