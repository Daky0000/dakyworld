import { useState } from "react";
import type { QualityReport } from "../lib/websiteQuality";

export function WebsiteQualityPanel({ report, run, locate, error }: { report: QualityReport | null; run: () => void; locate: (id: string) => void; error: string }) {
  const [filter, setFilter] = useState("All");
  return <section className="dx-stack" aria-label="Page quality checks">
    <p className="dx-hint">Check this rendered viewport for heading order, labels, image failures, local link targets, overflow, and text contrast on solid backgrounds.</p>
    <button type="button" className="dx-btn dx-soft" onClick={run}>Run page checks</button>
    {error && <p role="alert" className="dx-note warn">{error}</p>}
    {report && <>
      <p role="status" className="dx-hint">{report.issues.length} findings · {report.viewport}px viewport · {new Date(report.checkedAt).toLocaleTimeString()}{report.truncated ? " · Partial scan; limit reached" : ""}</p>
      <label className="dx-f">Finding category<select aria-label="Finding category" value={filter} onChange={e => setFilter(e.target.value)}>{["All", "Accessibility", "Layout", "Links", "SEO", "Media"].map(item => <option key={item}>{item}</option>)}</select></label>
      {report.issues.filter(issue => filter === "All" || issue.category === filter).map(issue => <div key={issue.id} className="dx-stack" style={{ borderBottom: "1px solid var(--editor-line)", paddingBottom: 12 }}>
        <strong className="dx-lt">{issue.category}</strong><p className="dx-hint">{issue.message}</p>
        {issue.fieldId && <button type="button" className="dx-btn dx-soft" onClick={() => locate(issue.fieldId!)}>Select element</button>}
      </div>)}
      {report.issues.length === 0 && <p className="dx-hint">No findings in these checks. Inspect other viewport sizes before publishing.</p>}
    </>}
    <p className="dx-hint">External link availability, background-image contrast, and assistive-technology behavior require separate review. These checks do not certify accessibility.</p>
  </section>;
}
