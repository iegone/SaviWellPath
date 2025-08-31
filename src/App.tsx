import { useEffect, useMemo, useState } from "react";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import dayjs from "dayjs";

/* ================= Helpers ================= */
const deg2rad = (x: number) => (x * Math.PI) / 180;
const rad2deg = (x: number) => (x * 180) / Math.PI;
const norm360 = (d: number) => ((d % 360) + 360) % 360;
const roundTo = (x: number, d: number) => {
  const f = Math.pow(10, d);
  return Math.round(x * f) / f;
};

// ثوابت العرض
const DEC_LEN = 2; // TVD/NS/EW/VS
const DEC_ANG = 2; // Inc/Azi/Closure
const DEC_DLS = 2; // DLS

/* ================= Types ================= */
type JobInfo = {
  company: string;
  client: string;
  field: string;
  facility: string;
  wellRig: string;
  surveyName: string;
  dateISO: string;
};

type AzRef = "MAG" | "TRUE" | "GRID";

type ReportParams = {
  azRef: AzRef;
  decl_deg: number;
  gridConv_deg: number;
  scaleFactor: number;
  vsAz_grid_deg: number;
  dfe_m: number;
  gl_m: number;

  coordMode: "grid" | "latlon";
  northing?: number;
  easting?: number;
  lat?: number;
  lon?: number;

  stepRound: boolean;
  stepDecimals: number;
  roundCum?: boolean;
};

type StationIn = { md: string; inc: string; azm: string };
type StationOut = {
  tvd?: number;
  ns?: number;
  ew?: number;
  vs?: number;
  dls?: number;
  closureAzi?: number;
  azmGrid?: number;
};
type Row = StationIn & StationOut;

/* ================= Conversions ================= */
function inputAzToGrid(inputDeg: number, p: ReportParams): number {
  let trueDeg = inputDeg;
  if (p.azRef === "MAG") trueDeg = inputDeg + p.decl_deg;
  else if (p.azRef === "GRID") return norm360(inputDeg);
  return norm360(trueDeg - p.gridConv_deg);
}

function vsFromNE(n: number, e: number, vsAz_grid_deg: number) {
  const a = deg2rad(vsAz_grid_deg);
  return n * Math.cos(a) + e * Math.sin(a);
}

/* ================= Paste Parser ================= */
function parsePasted(text: string): StationIn[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out: StationIn[] = [];
  for (const line of lines) {
    let cells = line
      .split(/\t|,|;/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (cells.length < 3) {
      const nums = line.match(/-?\d+(?:[\.,]\d+)?/g) ?? [];
      cells = nums.map((s) => s.replace(",", "."));
    }
    const [md, inc, azm] = cells.slice(0, 3);
    const isNum = (s?: string) => s != null && /^-?\d+(\.\d+)?$/.test(s);
    if (!isNum(md) || !isNum(inc) || !isNum(azm)) continue;
    out.push({ md, inc, azm });
  }
  return out;
}

/* ================= Compute (Minimum Curvature) ================= */
function computeAll(rows: Row[], p: ReportParams): Row[] {
  const out: Row[] = [];
  let cumN = 0,
    cumE = 0,
    cumTVD = 0;

  for (let i = 0; i < rows.length; i++) {
    const rin = rows[i];
    const md = parseFloat(rin.md);
    const inc = parseFloat(rin.inc);
    const azIn = parseFloat(rin.azm);
    const row: Row = { ...rin };

    if (![md, inc, azIn].some(isFinite)) {
      out.push(row);
      continue;
    }

    const azGrid = inputAzToGrid(azIn, p);
    row.azmGrid = azGrid;

    if (i === 0) {
      row.tvd = 0;
      row.ns = 0;
      row.ew = 0;
      row.vs = 0;
      row.dls = 0;
      row.closureAzi = undefined;
      out.push(row);
      continue;
    }

    const md1 = parseFloat(rows[i - 1].md);
    const inc1 = parseFloat(rows[i - 1].inc);
    const azIn1 = parseFloat(rows[i - 1].azm);
    if (![md1, inc1, azIn1].every(isFinite)) {
      out.push(row);
      continue;
    }

    const a1g = deg2rad(inputAzToGrid(azIn1, p));
    const a2g = deg2rad(azGrid);
    const i1 = deg2rad(inc1);
    const i2 = deg2rad(inc);
    const dmd = Math.max(0, md - md1);

    const cosT =
      Math.cos(i1) * Math.cos(i2) +
      Math.sin(i1) * Math.sin(i2) * Math.cos(a2g - a1g);
    const theta = Math.acos(Math.min(1, Math.max(-1, cosT)));
    const rf = theta < 1e-12 ? 1 : (2 / theta) * Math.tan(theta / 2);

    let dN =
      (dmd / 2) *
      (Math.sin(i1) * Math.cos(a1g) + Math.sin(i2) * Math.cos(a2g)) *
      rf;
    let dE =
      (dmd / 2) *
      (Math.sin(i1) * Math.sin(a1g) + Math.sin(i2) * Math.sin(a2g)) *
      rf;
    let dV = (dmd / 2) * (Math.cos(i1) + Math.cos(i2)) * rf;

    // Scale factor على الأفقية فقط
    if (isFinite(p.scaleFactor) && p.scaleFactor > 0) {
      dN *= p.scaleFactor;
      dE *= p.scaleFactor;
    }

    // Step rounding قبل التراكم (اختياري)
    if (p.stepRound) {
      const d = Math.max(0, Math.floor(p.stepDecimals));
      dN = roundTo(dN, d);
      dE = roundTo(dE, d);
      dV = roundTo(dV, d); // احذف لو مش عايز تقريب TVD
    }

    // تراكم
    cumN += dN;
    cumE += dE;
    cumTVD += dV;

    // تقريب التراكم (اختياري)
    if (p.roundCum) {
      const d = Math.max(0, Math.floor(p.stepDecimals));
      cumN = roundTo(cumN, d);
      cumE = roundTo(cumE, d);
    }

    row.tvd = cumTVD;
    row.ns = cumN;
    row.ew = cumE;
    row.vs = vsFromNE(cumN, cumE, p.vsAz_grid_deg);
    row.dls = dmd > 0 ? rad2deg(theta / dmd) * 30 : 0;
    row.closureAzi = norm360(rad2deg(Math.atan2(cumE, cumN)));

    out.push(row);
  }
  return out;
}

/* ================= UI ================= */
export default function App() {
  const CRS = "PSD93 / UTM Zone 40N";

  const [job, setJob] = useState<JobInfo>({
    company: "VERTICAL OILFIELD SERVICES",
    client: "OQ",
    field: "BISAT",
    facility: "BST-RW",
    wellRig: "BST-322 H1 RIG-205",
    surveyName: "BST-322H1 (Drop Down OUT RUN RUN 1) (0-665m)",
    dateISO: "2024-11-24",
  });

  const [params, setParams] = useState<ReportParams>({
    azRef: "TRUE",
    decl_deg: 0,
    gridConv_deg: 0.444,
    scaleFactor: 0.9996,
    vsAz_grid_deg: 297.85,
    dfe_m: 70.23,
    gl_m: 61.09,
    coordMode: "grid",
    northing: 2581753.49,
    easting: 375944.139,
    stepRound: true,
    stepDecimals: 2, // جرّب 2؛ لو احتجت دقة أعلى استخدم 3
    roundCum: true,
  });

  /* --------- جدول: إدارة الصف الأخير --------- */
  const isEmptyRow = (r: Row) =>
    !r?.md?.trim() && !r?.inc?.trim() && !r?.azm?.trim();

  function normalizeRows(arr: Row[]): Row[] {
    const copy = arr.map((r) => ({ ...r }));

    // شيل أي صفوف فاضية متتالية في الذيل واترك واحد فقط
    while (
      copy.length > 1 &&
      isEmptyRow(copy[copy.length - 1]) &&
      isEmptyRow(copy[copy.length - 2])
    ) {
      copy.pop();
    }
    // لو آخر صف مش فاضي، أضف صف فاضي واحد
    if (!isEmptyRow(copy[copy.length - 1])) {
      copy.push({ md: "", inc: "", azm: "" });
    }
    if (copy.length === 0) copy.push({ md: "", inc: "", azm: "" });
    return copy;
  }

  const [rows, setRows] = useState<Row[]>([{ md: "", inc: "", azm: "" }]);
  const computed = useMemo(() => computeAll(rows, params), [rows, params]);

  const fmt = (x?: number, d = DEC_LEN) =>
    typeof x === "number" && isFinite(x) ? x.toFixed(d) : "";
  const fmtAng = (x?: number) => fmt(x, DEC_ANG);
  const fmtDLS = (x?: number) => fmt(x, DEC_DLS);

  /* --------- عناصر إدخال + ستايل --------- */
  const inputBase: React.CSSProperties = {
    width: "100%",
    padding: "10px 12px",
    borderRadius: 12,
    border: "1px solid #dcdcdc",
    background: "#fff",
    outline: "none",
  };

  const text = (v: string, on: (x: string) => void) => (
    <input value={v} onChange={(e) => on(e.target.value)} style={inputBase} />
  );

  const num = (v: number | undefined, on: (x: number) => void) => (
    <input
      value={v ?? ""}
      onChange={(e) => on(Number(e.target.value))}
      style={inputBase}
    />
  );

  const td: React.CSSProperties = {
    borderBottom: "1px solid #eee",
    padding: 10,
    textAlign: "center",
    background: "#fff",
  };
  const th: React.CSSProperties = {
    position: "sticky",
    top: 0,
    zIndex: 1,
    background: "#fafafa",
    borderBottom: "1px solid #e6e6e6",
    padding: 12,
    fontWeight: 600,
  };

  /* --------- إدخال خلية --------- */
  const onCell = (i: number, key: keyof StationIn, val: string) => {
    setRows((prev) => {
      const next = prev.map((r) => ({ ...r }));
      if (!next[i]) next[i] = { md: "", inc: "", azm: "" };
      next[i][key] = val;
      return normalizeRows(next);
    });
  };

  /* --------- لصق متعدد --------- */
  const handlePaste =
    (i: number) => (e: React.ClipboardEvent<HTMLInputElement>) => {
      const text = e.clipboardData.getData("text");
      if (
        !text ||
        (!text.includes("\n") && !text.includes("\t") && !text.includes(","))
      )
        return;
      e.preventDefault();
      const blocks = parsePasted(text);
      if (!blocks.length) return;

      setRows((prev) => {
        const next = prev.map((r) => ({ ...r }));
        let rowIndex = i;
        for (const b of blocks) {
          if (!next[rowIndex]) next[rowIndex] = { md: "", inc: "", azm: "" };
          next[rowIndex].md = b.md;
          next[rowIndex].inc = b.inc;
          next[rowIndex].azm = b.azm;
          rowIndex++;
        }
        return normalizeRows(next);
      });
    };

  /* --------- PDF --------- */
  const exportPdf = () => {
    const doc = new jsPDF({ unit: "pt", compress: true });
    doc.setFont("helvetica", "bold");
    doc.setFontSize(16);
    doc.text("Savi WillPath – Survey Report", 40, 46);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    const dateStr = dayjs(job.dateISO).format("DD MMMM YYYY");
    doc.text(`Company: ${job.company}`, 40, 68);
    doc.text(`Client: ${job.client}`, 300, 68);
    doc.text(`Field: ${job.field}`, 40, 84);
    doc.text(`Facility: ${job.facility}`, 300, 84);
    doc.text(`Well/Rig: ${job.wellRig}`, 40, 100);
    doc.text(`Survey: ${job.surveyName}`, 40, 116);
    doc.text(`CRS: ${CRS}`, 40, 132);
    doc.text(`Date: ${dateStr}`, 300, 132);
    doc.text(
      `Az Ref: ${params.azRef} | Decl: ${params.decl_deg}° | GC: ${params.gridConv_deg}° | Scale: ${params.scaleFactor}`,
      40,
      148
    );
    doc.text(
      `VS Az (Grid): ${params.vsAz_grid_deg}° | DFE: ${params.dfe_m} m | GL: ${params.gl_m} m`,
      40,
      164
    );

    autoTable(doc, {
      startY: 192,
      styles: { font: "helvetica", fontSize: 9, cellPadding: 3 },
      headStyles: { fillColor: [238, 238, 238], textColor: 20 },
      bodyStyles: { textColor: 30 },
      alternateRowStyles: { fillColor: [250, 250, 250] },
      head: [
        [
          "MD (m)",
          "Inc deg",
          "Azi deg",
          "TVD (m)",
          "NS (m)",
          "EW (m)",
          "VS (m)",
          "DLS (deg/30 (m))",
          "Closure Azi deg",
        ],
      ],
      body: computed
        .filter(
          (_r, i) =>
            rows[i].md.trim() !== "" ||
            rows[i].inc.trim() !== "" ||
            rows[i].azm.trim() !== ""
        )
        .map((_r, i) => {
          const r = computed[i];
          const md = parseFloat(rows[i].md);
          const inc = parseFloat(rows[i].inc);
          const az = parseFloat(rows[i].azm);
          return [
            isFinite(md) ? md.toFixed(DEC_LEN) : "",
            isFinite(inc) ? inc.toFixed(DEC_ANG) : "",
            isFinite(az) ? az.toFixed(DEC_ANG) : "",
            fmt(r.tvd),
            fmt(r.ns),
            fmt(r.ew),
            fmt(r.vs),
            fmtDLS(r.dls),
            fmtAng(r.closureAzi),
          ];
        }),
    });

    const W = doc.internal.pageSize.getWidth(),
      H = doc.internal.pageSize.getHeight();
    doc.setFontSize(8);
    doc.text(`Generated: ${dayjs().format("YYYY-MM-DD HH:mm")}`, 40, H - 20);
    doc.text(`Page ${doc.getNumberOfPages()}`, W - 60, H - 20);
    doc.save("savi-willpath-report.pdf");
  };

  /* ---------- UI Layout ---------- */
  const Card: React.FC<{ title?: string; children: React.ReactNode }> = ({
    title,
    children,
  }) => (
    <section
      style={{
        background: "#fff",
        border: "1px solid #eee",
        borderRadius: 16,
        padding: 16,
        boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
      }}
    >
      {title && (
        <h3 style={{ margin: "0 0 12px 0", fontSize: 16, fontWeight: 700 }}>
          {title}
        </h3>
      )}
      {children}
    </section>
  );

  return (
    <div
      style={{
        fontFamily: "ui-sans-serif, system-ui",
        background: "#f6f7fb",
        minHeight: "100vh",
      }}
    >
      <header
        style={{
          position: "sticky",
          top: 0,
          zIndex: 10,
          background: "#111827",
          color: "#fff",
          padding: "12px 20px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ fontWeight: 700 }}>Savi WillPath</div>
        <button
          onClick={exportPdf}
          style={{
            background: "#22c55e",
            color: "#052e16",
            padding: "8px 14px",
            border: "none",
            borderRadius: 10,
            cursor: "pointer",
            fontWeight: 600,
          }}
        >
          Export PDF
        </button>
      </header>

      <main
        style={{
          maxWidth: 1200,
          margin: "20px auto",
          padding: "0 16px",
          display: "grid",
          gap: 16,
        }}
      >
        <Card title="Job Information">
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
              gap: 12,
            }}
          >
            <label>
              Company{text(job.company, (v) => setJob({ ...job, company: v }))}
            </label>
            <label>
              Client{text(job.client, (v) => setJob({ ...job, client: v }))}
            </label>
            <label>
              Field{text(job.field, (v) => setJob({ ...job, field: v }))}
            </label>
            <label>
              Facility
              {text(job.facility, (v) => setJob({ ...job, facility: v }))}
            </label>
            <label>
              Well & Rig
              {text(job.wellRig, (v) => setJob({ ...job, wellRig: v }))}
            </label>
            <label>
              Survey Name
              {text(job.surveyName, (v) => setJob({ ...job, surveyName: v }))}
            </label>
            <label>
              Date
              <input
                type="date"
                value={job.dateISO}
                onChange={(e) => setJob({ ...job, dateISO: e.target.value })}
                style={inputBase}
              />
            </label>
            <label>
              CRS (fixed)
              <input
                value={CRS}
                readOnly
                style={{ ...inputBase, background: "#f3f4f6" }}
              />
            </label>
          </div>
        </Card>

        <Card title="Report Parameters (Well-Seeker style)">
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
              gap: 12,
            }}
          >
            <label>
              North Ref
              <select
                value={params.azRef}
                onChange={(e) =>
                  setParams({ ...params, azRef: e.target.value as AzRef })
                }
                style={inputBase}
              >
                <option value="MAG">MAG</option>
                <option value="TRUE">TRUE</option>
                <option value="GRID">GRID</option>
              </select>
            </label>
            <label>
              Declination (°)
              {num(params.decl_deg, (x) =>
                setParams({ ...params, decl_deg: x })
              )}
            </label>
            <label>
              Grid Convergence (°)
              {num(params.gridConv_deg, (x) =>
                setParams({ ...params, gridConv_deg: x })
              )}
            </label>
            <label>
              Scale Factor
              {num(params.scaleFactor, (x) =>
                setParams({ ...params, scaleFactor: x })
              )}
            </label>
            <label>
              VS Azimuth (Grid °)
              {num(params.vsAz_grid_deg, (x) =>
                setParams({ ...params, vsAz_grid_deg: x })
              )}
            </label>
            <label>
              DFE Elevation (m)
              {num(params.dfe_m, (x) => setParams({ ...params, dfe_m: x }))}
            </label>
            <label>
              GL Elevation (m)
              {num(params.gl_m, (x) => setParams({ ...params, gl_m: x }))}
            </label>
          </div>
        </Card>

        <Card title="Computation">
          <div
            style={{
              display: "flex",
              gap: 16,
              alignItems: "center",
              flexWrap: "wrap",
            }}
          >
            <label
              style={{ display: "inline-flex", alignItems: "center", gap: 8 }}
            >
              <input
                type="checkbox"
                checked={params.stepRound}
                onChange={(e) =>
                  setParams({ ...params, stepRound: e.target.checked })
                }
              />{" "}
              Step rounding
            </label>
            <label>
              Step decimals
              <input
                type="number"
                min={0}
                max={6}
                value={params.stepDecimals}
                onChange={(e) =>
                  setParams({ ...params, stepDecimals: Number(e.target.value) })
                }
                style={{ ...inputBase, width: 110, display: "block" }}
              />
            </label>
            <label
              style={{ display: "inline-flex", alignItems: "center", gap: 8 }}
            >
              <input
                type="checkbox"
                checked={params.roundCum ?? false}
                onChange={(e) =>
                  setParams({ ...params, roundCum: e.target.checked })
                }
              />{" "}
              Cumulative rounding
            </label>
          </div>
        </Card>

        <Card title="Coordinates">
          <div
            style={{
              display: "flex",
              gap: 16,
              alignItems: "center",
              marginBottom: 12,
            }}
          >
            <label
              style={{ display: "inline-flex", gap: 8, alignItems: "center" }}
            >
              <input
                type="radio"
                checked={params.coordMode === "grid"}
                onChange={() => setParams({ ...params, coordMode: "grid" })}
              />{" "}
              Map Northing/Easting
            </label>
            <label
              style={{ display: "inline-flex", gap: 8, alignItems: "center" }}
            >
              <input
                type="radio"
                checked={params.coordMode === "latlon"}
                onChange={() => setParams({ ...params, coordMode: "latlon" })}
              />{" "}
              Latitude/Longitude
            </label>
          </div>
          {params.coordMode === "grid" ? (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(220px, 1fr))",
                gap: 12,
              }}
            >
              <label>
                Map Northing (m)
                {num(params.northing, (x) =>
                  setParams({ ...params, northing: x })
                )}
              </label>
              <label>
                Map Easting (m)
                {num(params.easting, (x) =>
                  setParams({ ...params, easting: x })
                )}
              </label>
            </div>
          ) : (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(220px, 1fr))",
                gap: 12,
              }}
            >
              <label>
                Latitude (°)
                {num(params.lat, (x) => setParams({ ...params, lat: x }))}
              </label>
              <label>
                Longitude (°)
                {num(params.lon, (x) => setParams({ ...params, lon: x }))}
              </label>
            </div>
          )}
        </Card>

        <Card title="Survey Stations">
          <div
            style={{
              overflowX: "auto",
              borderRadius: 12,
              border: "1px solid #eee",
            }}
          >
            <table
              style={{
                borderCollapse: "separate",
                borderSpacing: 0,
                width: "100%",
                fontSize: 14,
              }}
            >
              <thead>
                <tr>
                  {[
                    "MD (m)",
                    "Inc deg",
                    "Azi deg",
                    "TVD (m)",
                    "NS (m)",
                    "EW (m)",
                    "VS (m)",
                    "DLS (deg/30 (m))",
                    "Closure Azi deg",
                  ].map((h) => (
                    <th key={h} style={th}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {computed.map((r, i) => (
                  <tr
                    key={i}
                    style={{ background: i % 2 ? "#fcfcfc" : "#fff" }}
                  >
                    <td style={td}>
                      <input
                        value={rows[i]?.md ?? ""}
                        onChange={(e) => onCell(i, "md", e.target.value)}
                        onPaste={handlePaste(i)}
                        style={{ ...inputBase, padding: "8px 10px" }}
                      />
                    </td>
                    <td style={td}>
                      <input
                        value={rows[i]?.inc ?? ""}
                        onChange={(e) => onCell(i, "inc", e.target.value)}
                        onPaste={handlePaste(i)}
                        style={{ ...inputBase, padding: "8px 10px" }}
                      />
                    </td>
                    <td style={td}>
                      <input
                        value={rows[i]?.azm ?? ""}
                        onChange={(e) => onCell(i, "azm", e.target.value)}
                        onPaste={handlePaste(i)}
                        style={{ ...inputBase, padding: "8px 10px" }}
                      />
                    </td>

                    <td style={td}>{fmt(r.tvd)}</td>
                    <td style={td}>{fmt(r.ns)}</td>
                    <td style={td}>{fmt(r.ew)}</td>
                    <td style={td}>{fmt(r.vs)}</td>
                    <td style={td}>{fmtDLS(r.dls)}</td>
                    <td style={td}>{fmtAng(r.closureAzi)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div
            style={{
              display: "flex",
              gap: 10,
              marginTop: 12,
              flexWrap: "wrap",
            }}
          >
            <button
              onClick={() => setRows([{ md: "", inc: "", azm: "" }])}
              style={{
                background: "#fff",
                border: "1px solid #e5e7eb",
                padding: "10px 14px",
                borderRadius: 10,
                cursor: "pointer",
              }}
            >
              Clear Table
            </button>
            <button
              onClick={exportPdf}
              style={{
                background: "#111827",
                color: "#fff",
                border: "none",
                padding: "10px 14px",
                borderRadius: 10,
                cursor: "pointer",
              }}
            >
              Export PDF
            </button>
          </div>

          <p style={{ fontSize: 12, color: "#6b7280", marginTop: 10 }}>
            للصق متعدد: انسخ 3 أعمدة (MD/Inc/Azi) من Excel/CSV ثم الصق في أي
            خلية من الأعمدة الثلاثة.
          </p>
        </Card>
      </main>
    </div>
  );
}
