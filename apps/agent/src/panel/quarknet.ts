/**
 * The QuarkNet pages of the local panel (spec 0093 FR4, FR4b): status, one scaler point, the
 * threshold scan, the HV plateau, the stored calibrations and, only in maintenance mode, the
 * command console. A thin layer over `QuarkNetOps`: this file validates what a browser sent,
 * calls one operation, and draws the result. It does no authentication of its own: `server.ts`
 * has already checked the Host header, the session cookie, the Origin and the CSRF token before a
 * request gets here, exactly as for the setup forms.
 *
 * Safety rules of this layer:
 *  - every POST is an allow-listed action with validated fields (unknown fields are refused);
 *  - the only free-form text that reaches the board is the console line, and only when
 *    `maintenanceMode` is on (the route is a 404 otherwise); the engine re-validates it;
 *  - `SA 1` (save to the board's memory) is sent only by the separate "save to board" form after a
 *    confirmation step, never by a calibration action;
 *  - every dynamic string (board replies, typed input, errors) goes through `esc`.
 * Long jobs run in the background; the page refreshes itself (meta refresh, no scripts) and
 * `GET /quarknet/progress.json` reports the same state.
 */
import type { v2 } from "@muonhub/shared";
import { HV_RANGE_V, parseVoltageInput } from "../quarknet/calibration/input.js";
import type { PlateauPoint } from "../quarknet/calibration/plateau.js";
import type { ThresholdSuggestion } from "../quarknet/calibration/threshold.js";
import { MAX_SCAN_POINTS, type DiscardedPoint } from "../quarknet/calibration/scan.js";
import { renderConsoleResult, renderScalerPoint } from "../quarknet/cli/render.js";
import { MAX_SCALER_SECONDS, QnOpsError, type HvView, type QnPanelOps } from "../quarknet/ops.js";
import { esc, page, quarknetBody } from "./html.js";

export interface PanelReply {
  status: number;
  type: string;
  body: string;
  /** Set for a 303 redirect after a state-changing form. */
  location?: string;
}

export interface QuarkNetPanelDeps {
  ops: QnPanelOps;
  /** A tap on every command written to the board (the agent's `onCommand`); returns the unsubscribe. */
  onCommand: (fn: (text: string) => void) => () => void;
  /** `maintenanceMode` of the agent configuration; read on every request. */
  maintenanceMode: () => boolean;
  now?: () => number;
}

class FormError extends Error {}

const LOG_KEEP = 300;
const LOG_SHOWN = 80;
const DEFAULT_SECONDS = "120";

type JobKind = "scalers" | "threshold" | "hv";

interface Job {
  kind: JobKind;
  state: "running" | "done" | "failed";
  startedAt: number;
  points: PlateauPoint[];
  discarded: DiscardedPoint[];
  scaler: PlateauPoint | null;
  suggestion: ThresholdSuggestion | null;
  channel: number;
  note: string | null;
  error: string | null;
}

// ── form helpers ───────────────────────────────────────────────────────────────────────────────

/** The fields of a form as a plain object; the CSRF token is checked by the server and dropped here. */
function fields(form: URLSearchParams, allowed: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of form.entries()) {
    if (k === "csrf") continue;
    if (!allowed.includes(k)) throw new FormError(`unexpected form field "${k.slice(0, 30)}"`);
    if (k in out) throw new FormError(`field "${k}" was sent twice`);
    out[k] = v;
  }
  return out;
}

function int(
  f: Record<string, string>,
  name: string,
  label: string,
  min: number,
  max: number,
): number {
  const raw = (f[name] ?? "").trim();
  if (!/^-?\d{1,6}$/.test(raw)) throw new FormError(`${label} must be a whole number`);
  const n = Number(raw);
  if (n < min || n > max) {
    throw new FormError(`${label} must be between ${String(min)} and ${String(max)}`);
  }
  return n;
}

// ── drawing ────────────────────────────────────────────────────────────────────────────────────

interface PlotPoint {
  x: number;
  y: number;
  sigma: number;
}

const W = 640;
const H = 300;
const M = { l: 64, r: 16, t: 14, b: 44 };

const niceNumber = (v: number): string =>
  Math.abs(v) >= 100 ? String(Math.round(v)) : String(Math.round(v * 100) / 100);

/** An inline SVG: one marker (`class="pt"`) and one ±1 sigma bar (`class="eb"`) per measured point. */
export function plotSvg(
  points: readonly PlotPoint[],
  o: { title: string; xLabel: string; yLabel: string; color: string; markX?: number | null },
): string {
  if (points.length === 0) return `<p class="muted">No points measured yet.</p>`;
  const xs = points.map((p) => p.x);
  let x0 = Math.min(...xs);
  let x1 = Math.max(...xs);
  if (o.markX !== undefined && o.markX !== null) {
    x0 = Math.min(x0, o.markX);
    x1 = Math.max(x1, o.markX);
  }
  if (x1 - x0 < 1e-9) {
    x0 -= 1;
    x1 += 1;
  } else {
    const pad = (x1 - x0) * 0.05;
    x0 -= pad;
    x1 += pad;
  }
  const yMax = Math.max(...points.map((p) => p.y + p.sigma), 1e-9) * 1.08;
  const px = (x: number): number => M.l + ((x - x0) / (x1 - x0)) * (W - M.l - M.r);
  const py = (y: number): number => H - M.b - (y / yMax) * (H - M.t - M.b);
  const parts: string[] = [];
  for (let i = 0; i <= 4; i++) {
    const y = (yMax * i) / 4;
    parts.push(
      `<line x1="${String(M.l)}" x2="${String(W - M.r)}" y1="${py(y).toFixed(1)}" y2="${py(y).toFixed(1)}" stroke="#252C3B"/>`,
      `<text x="${String(M.l - 6)}" y="${(py(y) + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#9AA4B2">${esc(niceNumber(y))}</text>`,
    );
    const x = x0 + ((x1 - x0) * i) / 4;
    parts.push(
      `<text x="${px(x).toFixed(1)}" y="${String(H - M.b + 16)}" text-anchor="middle" font-size="11" fill="#9AA4B2">${esc(niceNumber(x))}</text>`,
    );
  }
  if (o.markX !== undefined && o.markX !== null) {
    parts.push(
      `<line class="sug" x1="${px(o.markX).toFixed(1)}" x2="${px(o.markX).toFixed(1)}" y1="${String(M.t)}" y2="${String(H - M.b)}" stroke="#F5B544" stroke-dasharray="5 4"/>`,
    );
  }
  for (const p of points) {
    const cx = px(p.x).toFixed(1);
    const top = py(p.y + p.sigma).toFixed(1);
    const bottom = py(Math.max(p.y - p.sigma, 0)).toFixed(1);
    parts.push(
      `<line class="eb" x1="${cx}" x2="${cx}" y1="${top}" y2="${bottom}" stroke="${o.color}"/>`,
      `<line class="cap" x1="${(px(p.x) - 4).toFixed(1)}" x2="${(px(p.x) + 4).toFixed(1)}" y1="${top}" y2="${top}" stroke="${o.color}"/>`,
      `<line class="cap" x1="${(px(p.x) - 4).toFixed(1)}" x2="${(px(p.x) + 4).toFixed(1)}" y1="${bottom}" y2="${bottom}" stroke="${o.color}"/>`,
      `<circle class="pt" cx="${cx}" cy="${py(p.y).toFixed(1)}" r="4" fill="${o.color}"><title>${esc(`${niceNumber(p.x)}: ${niceNumber(p.y)} ± ${niceNumber(p.sigma)}`)}</title></circle>`,
    );
  }
  parts.push(
    `<text x="${String((M.l + W - M.r) / 2)}" y="${String(H - 6)}" text-anchor="middle" font-size="12" fill="#E6EAF2">${esc(o.xLabel)}</text>`,
    `<text transform="translate(14 ${String((M.t + H - M.b) / 2)}) rotate(-90)" text-anchor="middle" font-size="12" fill="#E6EAF2">${esc(o.yLabel)}</text>`,
  );
  return `<svg class="plot" viewBox="0 0 ${String(W)} ${String(H)}" role="img" aria-label="${esc(o.title)}"><title>${esc(o.title)}</title>${parts.join("")}</svg>`;
}

const pm = (v: number, s: number): string => `${v.toFixed(1)} ± ${s.toFixed(1)}`;

function pointsTable(points: readonly PlateauPoint[], xName: string, channel: number): string {
  if (points.length === 0) return "";
  const rows = [...points]
    .sort((a, b) => a.x - b.x)
    .map(
      (p) =>
        `<tr><td>${esc(p.x)}</td><td>${esc(p.seconds.toFixed(1))} s</td><td>${esc(pm(p.ratePerMin, p.sigmaPerMin))}</td><td>${esc(pm(p.singlesPerMin[channel] ?? 0, p.singlesSigmaPerMin[channel] ?? 0))}</td><td>${p.accidentalPerMin === undefined ? "-" : esc(p.accidentalPerMin.toFixed(3))}</td><td>${esc(p.warnings.join("; "))}</td></tr>`,
    )
    .join("");
  return `<table><tr><th>${esc(xName)}</th><th>Interval</th><th>Coincidences per min</th><th>Channel ${esc(channel)} singles per min</th><th>Expected accidentals per min</th><th>Warnings</th></tr>${rows}</table>`;
}

const fmtTime = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

// ── the panel ──────────────────────────────────────────────────────────────────────────────────

export class QuarkNetPanel {
  private job: Job | null = null;
  private readonly log: string[] = [];
  private flash: { kind: "ok" | "err"; text: string } | null = null;
  private readonly now: () => number;
  private readonly off: () => void;

  constructor(private readonly d: QuarkNetPanelDeps) {
    this.now = d.now ?? Date.now;
    this.off = d.onCommand((text) => {
      this.log.push(`> ${text}`);
      if (this.log.length > LOG_KEEP) this.log.splice(0, this.log.length - LOG_KEEP);
    });
  }

  close(): void {
    this.off();
  }

  handles(path: string): boolean {
    return path === "/quarknet" || path.startsWith("/quarknet/");
  }

  async get(path: string, query: URLSearchParams, csrf: string): Promise<PanelReply> {
    try {
      switch (path) {
        case "/quarknet":
          return await this.statusPage(csrf);
        case "/quarknet/scalers":
          return this.scalersPage(csrf);
        case "/quarknet/calibrate/threshold":
          return this.thresholdPage(csrf);
        case "/quarknet/calibrate/hv":
          return await this.hvPage(csrf);
        case "/quarknet/calibrations":
          return await this.calibrationsPage(csrf, query);
        case "/quarknet/progress.json":
          return this.progress();
        case "/quarknet/console":
          return this.d.maintenanceMode() ? this.consolePage(csrf, null, null) : this.notFound();
        default:
          return this.notFound();
      }
    } catch (e) {
      return this.failure(e, () => this.html(500, "QuarkNet", "<p>Something went wrong.</p>"));
    }
  }

  async post(path: string, form: URLSearchParams, csrf: string): Promise<PanelReply> {
    try {
      switch (path) {
        case "/quarknet/scalers":
          return await this.postScalers(form, csrf);
        case "/quarknet/calibrate/threshold":
          return await this.postThreshold(form, csrf);
        case "/quarknet/calibrate/hv":
          return await this.postHv(form, csrf);
        case "/quarknet/calibrations/apply":
          return await this.postApply(form, csrf);
        case "/quarknet/save-to-board":
          return await this.postSave(form, csrf);
        case "/quarknet/abort":
          fields(form, []);
          await this.d.ops.abort();
          return this.redirect("/quarknet");
        case "/quarknet/console":
          if (!this.d.maintenanceMode()) return this.notFound();
          return await this.postConsole(form, csrf);
        default:
          return this.notFound();
      }
    } catch (e) {
      return this.failure(e, null, path, csrf);
    }
  }

  // ── plumbing ─────────────────────────────────────────────────────────────────────────────────

  private notFound(): PanelReply {
    return { status: 404, type: "text/plain", body: "Not found" };
  }

  private redirect(to: string): PanelReply {
    return { status: 303, type: "text/plain", body: "", location: to };
  }

  private html(status: number, title: string, body: string, refresh = false): PanelReply {
    return { status, type: "text/html", body: page(title, `${this.subnav()}${body}`, refresh) };
  }

  private subnav(): string {
    const links = [
      ["/quarknet", "QuarkNet status"],
      ["/quarknet/scalers", "One scaler point"],
      ["/quarknet/calibrate/threshold", "Threshold scan"],
      ["/quarknet/calibrate/hv", "HV plateau"],
      ["/quarknet/calibrations", "Calibrations"],
      ...(this.d.maintenanceMode() ? [["/quarknet/console", "Console (maintenance)"]] : []),
    ];
    return `<p class="sub">${links.map(([h, t]) => `<a href="${esc(h)}">${esc(t)}</a>`).join("")}</p>`;
  }

  /** A bad form or a refused operation: the page of that form again, with the reason, and the right status. */
  private async failure(
    e: unknown,
    fallback: (() => PanelReply) | null,
    path = "",
    csrf = "",
  ): Promise<PanelReply> {
    if (!(e instanceof FormError) && !(e instanceof QnOpsError)) throw e;
    const status = e instanceof QnOpsError ? e.status : 400;
    const err = `<p class="err">${esc(e.message)}</p>`;
    const back =
      path === "/quarknet/calibrate/hv"
        ? await this.hvPage(csrf, e.message)
        : path === "/quarknet/calibrate/threshold"
          ? this.thresholdPage(csrf, e.message)
          : path === "/quarknet/scalers"
            ? this.scalersPage(csrf, e.message)
            : path === "/quarknet/console"
              ? this.consolePage(csrf, null, e.message)
              : null;
    if (back !== null) return { ...back, status };
    void fallback;
    return this.html(status, "QuarkNet", `${err}<p><a href="/quarknet">Back</a></p>`);
  }

  private logBlock(): string {
    const lines = this.log.slice(-LOG_SHOWN);
    return `<h2>Commands sent to the board</h2><pre class="log" aria-label="command log">${lines.length === 0 ? "(none yet)" : lines.map(esc).join("\n")}</pre>`;
  }

  private csrfField(csrf: string): string {
    return `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  }

  private flashBlock(error?: string): string {
    const f = this.flash;
    this.flash = null;
    return `${error === undefined ? "" : `<p class="err">${esc(error)}</p>`}${f === null ? "" : `<p class="${f.kind}">${esc(f.text)}</p>`}`;
  }

  private jobBlock(kind: JobKind, csrf: string): string {
    const j = this.job;
    if (j === null || j.kind !== kind) return "";
    const abort = `<form method="post" action="/quarknet/abort">${this.csrfField(csrf)}<button class="danger">Abort</button></form>`;
    if (j.state === "running") {
      return `<p class="warn">Running since ${esc(fmtTime(j.startedAt))}: ${esc(j.points.length)} point(s) so far. This page refreshes every 5 seconds.</p>${abort}`;
    }
    const note = j.note === null ? "" : `<p>${esc(j.note)}</p>`;
    const discarded = j.discarded
      .map((d) => `<li class="warn">Point at ${esc(d.x)} discarded: ${esc(d.reason)}</li>`)
      .join("");
    return `${j.state === "failed" ? `<p class="err">${esc(j.error ?? "failed")}</p>` : '<p class="ok">Finished.</p>'}${note}${discarded === "" ? "" : `<ul>${discarded}</ul>`}`;
  }

  private running(kind: JobKind): boolean {
    return this.job?.kind === kind && this.job.state === "running";
  }

  private launch(
    kind: JobKind,
    channel: number,
    run: (
      job: Job,
      h: {
        onCommand: () => void;
        onPoint: (p: PlateauPoint) => void;
        onDiscard: (d: DiscardedPoint) => void;
      },
    ) => Promise<void>,
  ): void {
    if (this.job?.state === "running") {
      throw new QnOpsError(409, `a ${this.job.kind} job is already running`);
    }
    const job: Job = {
      kind,
      state: "running",
      startedAt: this.now(),
      points: [],
      discarded: [],
      scaler: null,
      suggestion: null,
      channel,
      note: null,
      error: null,
    };
    this.job = job;
    run(job, {
      onCommand: () => undefined,
      onPoint: (p) => job.points.push(p),
      onDiscard: (d) => job.discarded.push(d),
    }).then(
      () => {
        if (job.state === "running") job.state = "done";
      },
      (e: unknown) => {
        job.state = "failed";
        job.error = e instanceof Error ? e.message : String(e);
      },
    );
  }

  private progress(): PanelReply {
    const j = this.job;
    const body = {
      job:
        j === null
          ? null
          : {
              kind: j.kind,
              state: j.state,
              startedAt: j.startedAt,
              points: [...j.points, ...(j.scaler === null ? [] : [j.scaler])].map((p) => ({
                x: p.x,
                coincidences: p.coincidences,
                ratePerMin: p.ratePerMin,
                sigmaPerMin: p.sigmaPerMin,
              })),
              discarded: j.discarded,
              note: j.note,
              error: j.error,
            },
      log: this.log.slice(-LOG_SHOWN),
    };
    return { status: 200, type: "application/json", body: JSON.stringify(body) };
  }

  // ── status ───────────────────────────────────────────────────────────────────────────────────

  private async statusPage(csrf: string): Promise<PanelReply> {
    const s = await this.d.ops.status();
    let calibrations: v2.Calibration[] = [];
    let calibrationsError: string | null = null;
    try {
      calibrations = await this.d.ops.calibrations();
    } catch (e) {
      // the page still renders, but never says "none stored" when the store could not be read
      calibrationsError = e instanceof Error ? e.message : String(e);
    }
    const c = s.session?.config;
    const config =
      c === undefined
        ? "<p>No session is running (the board is not configured yet).</p>"
        : `<h2>Configuration</h2><table>
<tr><th>Channels</th><td>${esc([...c.activeChannels].sort((a, b) => a - b).join(", "))}</td></tr>
<tr><th>Coincidence</th><td>${esc(c.fold)}-fold, gate ${esc(c.gateTicks * 10)} ns (${esc(c.gateTicks)} ticks)</td></tr>
<tr><th>Thresholds</th><td>${esc(
            [...c.activeChannels]
              .sort((a, b) => a - b)
              .map(
                (ch) =>
                  `ch${String(ch)} ${String(c.thresholdsMv[String(ch) as "0" | "1" | "2" | "3"])} mV`,
              )
              .join(", "),
          )}</td></tr>
<tr><th>Status line every</th><td>${esc(c.statusIntervalMin)} min</td></tr><tr><th>Origin</th><td>${esc(c.origin)}</td></tr></table>`;
    const ls = s.lastScalers;
    const scalers =
      ls === null
        ? "<p>No scaler line has arrived yet.</p>"
        : `<h2>Last scaler interval</h2><p>${esc(fmtTime(ls.interval.startMs))} to ${esc(fmtTime(ls.interval.endMs))}${ls.ratesPerMin === null ? " (running totals: no rates)" : ""}</p><table><tr><th>Counter</th><th>Counts</th><th>Rate per minute ± sqrt(N)/T</th></tr>${["S0", "S1", "S2", "S3", "S4"].map((n, i) => `<tr><td>${n}</td><td>${esc(ls.interval.s[i] ?? 0)}</td><td>${ls.ratesPerMin === null ? "-" : esc(pm(ls.ratesPerMin[i] ?? 0, ls.sigmaPerMin?.[i] ?? 0))}</td></tr>`).join("")}</table>`;
    const last = calibrations[calibrations.length - 1];
    const lastCal =
      calibrationsError !== null
        ? `<p class="warn">Could not read the calibrations: ${esc(calibrationsError)}</p>`
        : last === undefined
          ? "<p>Last calibration: none stored.</p>"
          : `<p>Last calibration: version ${esc(last.version)} from ${esc(fmtTime(last.validFrom))} (${esc(Object.keys(last.parameters).join(", "))}). <a href="/quarknet/calibrations">Calibrations</a></p>`;
    const save = `<h2>Board memory</h2><p class="muted">Stores the board's current settings in its own memory (<code>SA 1</code>). Never done automatically.</p><form method="post" action="/quarknet/save-to-board">${this.csrfField(csrf)}<button>Save to board...</button></form>`;
    return this.html(
      200,
      "QuarkNet",
      `${this.flashBlock()}${quarknetBody(s)}${config}${scalers}${lastCal}${save}`,
      false,
    );
  }

  private async postSave(form: URLSearchParams, csrf: string): Promise<PanelReply> {
    const f = fields(form, ["confirm"]);
    if (f.confirm === undefined) {
      return this.html(
        200,
        "Save to board",
        `<p>This sends <code>SA 1</code>: the board keeps its present settings in its own memory, and uses them after a power cycle. Confirm only when the settings shown on the <a href="/quarknet">status page</a> are the ones to keep.</p>
<form method="post" action="/quarknet/save-to-board">${this.csrfField(csrf)}<input type="hidden" name="confirm" value="yes"><button>Yes, send SA 1</button></form><p><a href="/quarknet">Cancel</a></p>`,
      );
    }
    if (f.confirm !== "yes") throw new FormError('confirm must be "yes"');
    const r = await this.d.ops.saveToBoard();
    return this.html(
      200,
      "Saved to board",
      `<p class="ok">Done.</p><pre>${r.commands.map((c) => esc(`> ${c}`)).join("\n")}</pre>${this.logBlock()}`,
    );
  }

  // ── scalers ──────────────────────────────────────────────────────────────────────────────────

  private scalersPage(csrf: string, error?: string): PanelReply {
    const j = this.job?.kind === "scalers" ? this.job : null;
    const result =
      j?.scaler == null ? "" : `<h2>Result</h2><pre>${esc(renderScalerPoint(j.scaler))}</pre>`;
    return this.html(
      200,
      "One scaler point",
      `${this.flashBlock(error)}<p>One <code>RB</code> ... <code>DS</code> measurement of the present configuration: counts since the reset, in hex and decimal, with the rate per minute and sqrt(N)/T.</p>
<form method="post" action="/quarknet/scalers">${this.csrfField(csrf)}
<label>Seconds (1 to ${esc(MAX_SCALER_SECONDS)}) <input name="seconds" inputmode="numeric" value="${DEFAULT_SECONDS}" required></label>
<button>Measure</button></form>${this.jobBlock("scalers", csrf)}${result}${this.logBlock()}`,
      this.running("scalers"),
    );
  }

  private async postScalers(form: URLSearchParams, csrf: string): Promise<PanelReply> {
    const f = fields(form, ["seconds"]);
    const seconds = int(f, "seconds", "Seconds", 1, MAX_SCALER_SECONDS);
    await this.requireNoHv();
    void csrf;
    this.launch("scalers", 0, async (job) => {
      const r = await this.d.ops.scalers(seconds);
      job.scaler = r.point;
      if (!r.restore.ok)
        job.note = r.restore.error ?? "the previous configuration was not restored";
    });
    return this.redirect("/quarknet/scalers");
  }

  private async requireNoHv(): Promise<void> {
    if ((await this.d.ops.hvView()) !== null) {
      throw new QnOpsError(409, "an HV plateau session is open: finish or discard it first");
    }
  }

  // ── threshold scan ───────────────────────────────────────────────────────────────────────────

  private thresholdPage(csrf: string, error?: string): PanelReply {
    const j = this.job?.kind === "threshold" ? this.job : null;
    const ch = j?.channel ?? 0;
    const plot =
      j === null
        ? ""
        : `<h2>Coincidence rate against threshold</h2>${plotSvg(
            j.points.map((p) => ({ x: p.x, y: p.ratePerMin, sigma: p.sigmaPerMin })),
            {
              title: `Coincidence rate per minute against the threshold of channel ${String(ch)}, with one sigma error bars`,
              xLabel: `Threshold of channel ${String(ch)} (mV)`,
              yLabel: "Coincidences per minute",
              color: "#4CC9F0",
              markX: j.suggestion?.x ?? null,
            },
          )}${pointsTable(j.points, "Threshold (mV)", ch)}${
            j.suggestion === null
              ? ""
              : `<p>${j.suggestion.x === null ? "No suggestion." : `Suggestion: ${esc(j.suggestion.x)} mV.`} ${esc(j.suggestion.reason)}</p>${j.suggestion.warnings.map((w) => `<p class="warn">${esc(w)}</p>`).join("")}`
          }`;
    return this.html(
      200,
      "Threshold scan",
      `${this.flashBlock(error)}<p>Steps the threshold of one channel (<code>TL</code>) and measures a point at each step. The board's configuration is restored at the end.</p>
<form method="post" action="/quarknet/calibrate/threshold">${this.csrfField(csrf)}
<label>Channel (0 to 3) <input name="channel" inputmode="numeric" value="0" required></label>
<label>From (mV) <input name="fromMv" inputmode="numeric" value="100" required></label>
<label>To (mV) <input name="toMv" inputmode="numeric" value="500" required></label>
<label>Step (mV) <input name="stepMv" inputmode="numeric" value="50" required></label>
<label>Seconds per point <input name="seconds" inputmode="numeric" value="${DEFAULT_SECONDS}" required></label>
<button>Start the scan</button></form>${this.jobBlock("threshold", csrf)}${plot}${this.logBlock()}`,
      this.running("threshold"),
    );
  }

  private async postThreshold(form: URLSearchParams, csrf: string): Promise<PanelReply> {
    const f = fields(form, ["channel", "fromMv", "toMv", "stepMv", "seconds"]);
    const channel = int(f, "channel", "Channel", 0, 3);
    const fromMv = int(f, "fromMv", "From", 0, 4095);
    const toMv = int(f, "toMv", "To", 0, 4095);
    const stepMv = int(f, "stepMv", "Step", 1, 4095);
    const seconds = int(f, "seconds", "Seconds per point", 1, MAX_SCALER_SECONDS);
    if (toMv < fromMv) throw new FormError("To (mV) must not be below From (mV)");
    const n = Math.floor((toMv - fromMv) / stepMv) + 1;
    if (n > MAX_SCAN_POINTS) {
      throw new FormError(
        `too many points (${String(n)}, at most ${String(MAX_SCAN_POINTS)}): widen the step`,
      );
    }
    await this.requireNoHv();
    void csrf;
    this.launch("threshold", channel, async (job, h) => {
      const r = await this.d.ops.thresholdScan(
        { channel, fromMv, toMv, stepMv, seconds },
        { onPoint: h.onPoint, onDiscard: h.onDiscard },
      );
      job.suggestion = r.suggestion;
      const parts = [`Scan ${r.stopped}.`];
      if (!r.restore.ok)
        parts.push(r.restore.error ?? "the previous configuration was not restored");
      job.note = parts.join(" ");
    });
    return this.redirect("/quarknet/calibrate/threshold");
  }

  // ── HV plateau ───────────────────────────────────────────────────────────────────────────────

  private async hvPage(csrf: string, error?: string): Promise<PanelReply> {
    const view = await this.d.ops.hvView();
    const flash = this.flashBlock(error);
    if (view === null) {
      return this.html(
        200,
        "HV plateau",
        `${flash}<p>Finds where the coincidence rate stops rising as the high voltage of one counter goes up. Procedure from the QuarkNet manual:</p>
<ol><li>Keep the reference (trigger) counter at a constant voltage of 0.7 to 0.9 V.</li>
<li>Vary the tested counter from ${esc(HV_RANGE_V.min)} to ${esc(HV_RANGE_V.max)} V in steps of 0.1 V.</li>
<li>Measure each voltage at the power distribution box with a multimeter and type what it reads.</li></ol>
<form method="post" action="/quarknet/calibrate/hv">${this.csrfField(csrf)}<input type="hidden" name="action" value="start">
<label>Tested channel (0 to 3) <input name="channel" inputmode="numeric" value="1" required></label>
<label>Reference channel (0 to 3) <input name="referenceChannel" inputmode="numeric" value="0" required></label>
<label>Seconds per point (the manual suggests 2 to 3 minutes) <input name="seconds" inputmode="numeric" value="${DEFAULT_SECONDS}" required></label>
<label><input type="checkbox" name="thresholds300" value="on" checked> Set all thresholds to 300 mV first (<code>TL 4 300</code>, the manual's default)</label>
<button>Open the plateau session</button></form>${this.logBlock()}`,
      );
    }
    return this.html(
      200,
      "HV plateau",
      `${flash}${this.hvSession(view, csrf)}${this.logBlock()}`,
      this.running("hv"),
    );
  }

  private hvSession(v: HvView, csrf: string): string {
    const run = this.running("hv");
    const measure = run
      ? this.jobBlock("hv", csrf)
      : `${this.jobBlock("hv", csrf)}<form method="post" action="/quarknet/calibrate/hv">${this.csrfField(csrf)}<input type="hidden" name="action" value="measure">
<p>Set the potentiometer of channel ${esc(v.channel)}, keep channel ${esc(v.referenceChannel)} at 0.7 to 0.9 V, read the multimeter at the power distribution box, and type it.</p>
<label>Voltage (for example 0.85, 0,85 or 850 mV) <input name="voltage" autocomplete="off" required></label>
<button>Measure (${esc(v.seconds)} s)</button></form>`;
    const sug = v.suggestion;
    const finish =
      v.points.length === 0 || run
        ? ""
        : `<h2>Operating point</h2><p>${sug === null ? "No plateau found yet: it needs at least 0.2 V of flat curve (fitted slope, with its uncertainty, below 5 % per 0.1 V) and no higher point above it. If the coincidences are still rising, measure at higher voltages." : `Suggested: <b>${esc(sug.x)} V</b>. ${esc(sug.reason)}`}</p>
<form method="post" action="/quarknet/calibrate/hv">${this.csrfField(csrf)}
${sug === null ? "" : '<button name="action" value="accept">Accept the suggestion</button> '}<button name="action" value="undo">Undo the last point</button> <button name="action" value="discard" class="danger">Discard the plateau</button></form>
<form method="post" action="/quarknet/calibrate/hv">${this.csrfField(csrf)}<input type="hidden" name="action" value="override">
<label>Or use your own voltage <input name="volts" autocomplete="off" required></label><button>Override and save</button></form>`;
    const discarded = v.discarded
      .map((d) => `<li class="warn">Point at ${esc(d.x)} V discarded: ${esc(d.reason)}</li>`)
      .join("");
    const ch = v.channel;
    return `<p>Plateau of channel ${esc(ch)} against reference channel ${esc(v.referenceChannel)}, ${esc(v.seconds)} s per point.</p>${measure}
<h2>Coincidence rate</h2>${plotSvg(
      v.points.map((p) => ({ x: p.x, y: p.ratePerMin, sigma: p.sigmaPerMin })),
      {
        title: `Coincidence rate per minute against the high voltage of channel ${String(ch)}, with one sigma error bars`,
        xLabel: `High voltage of channel ${String(ch)} (V)`,
        yLabel: "Coincidences per minute",
        color: "#4CC9F0",
        markX: sug?.x ?? null,
      },
    )}
<h2>Singles rate of channel ${esc(ch)}</h2>${plotSvg(
      v.points.map((p) => ({
        x: p.x,
        y: p.singlesPerMin[ch] ?? 0,
        sigma: p.singlesSigmaPerMin[ch] ?? 0,
      })),
      {
        title: `Singles rate per minute of channel ${String(ch)} against its high voltage, with one sigma error bars`,
        xLabel: `High voltage of channel ${String(ch)} (V)`,
        yLabel: "Singles per minute",
        color: "#F5B544",
        markX: sug?.x ?? null,
      },
    )}${pointsTable(v.points, "Voltage (V)", ch)}${discarded === "" ? "" : `<ul>${discarded}</ul>`}${finish}`;
  }

  private async postHv(form: URLSearchParams, csrf: string): Promise<PanelReply> {
    const action = form.get("action") ?? "";
    switch (action) {
      case "start": {
        const f = fields(form, [
          "action",
          "channel",
          "referenceChannel",
          "seconds",
          "thresholds300",
        ]);
        const channel = int(f, "channel", "Tested channel", 0, 3);
        const referenceChannel = int(f, "referenceChannel", "Reference channel", 0, 3);
        const seconds = int(f, "seconds", "Seconds per point", 1, MAX_SCALER_SECONDS);
        if (channel === referenceChannel) {
          throw new FormError("the reference channel must differ from the tested channel");
        }
        if (f.thresholds300 !== undefined && f.thresholds300 !== "on") {
          throw new FormError("invalid value for the thresholds option");
        }
        await this.d.ops.hvStart({
          channel,
          referenceChannel,
          seconds,
          ...(f.thresholds300 === "on" ? { setAllThresholdsMv: 300 } : {}),
        });
        return this.redirect("/quarknet/calibrate/hv");
      }
      case "measure": {
        const f = fields(form, ["action", "voltage"]);
        const input = f.voltage ?? "";
        const parsed = parseVoltageInput(input);
        if (!parsed.ok) throw new FormError(parsed.reason);
        const view = await this.d.ops.hvView();
        if (view === null) throw new QnOpsError(409, "no HV plateau session is open");
        this.launch("hv", view.channel, async (job) => {
          const r = await this.d.ops.hvMeasure(input);
          if (!r.ok)
            throw new Error(`${r.kind === "discarded" ? "Point discarded: " : ""}${r.reason}`);
          job.points.push(r.point);
          job.note = `Measured ${String(r.point.x)} V.`;
        });
        return this.redirect("/quarknet/calibrate/hv");
      }
      case "undo": {
        fields(form, ["action"]);
        if (this.running("hv")) throw new QnOpsError(409, "a measurement is running");
        await this.d.ops.hvRemoveLast();
        return this.redirect("/quarknet/calibrate/hv");
      }
      case "accept":
      case "discard": {
        fields(form, ["action"]);
        await this.finishHv(action === "accept" ? { action: "accept" } : { action: "discard" });
        return this.redirect("/quarknet/calibrate/hv");
      }
      case "override": {
        const f = fields(form, ["action", "volts"]);
        await this.finishHv({ action: "override", volts: f.volts ?? "" });
        return this.redirect("/quarknet/calibrate/hv");
      }
      default:
        void csrf;
        throw new FormError("unknown action");
    }
  }

  private async finishHv(
    req: { action: "accept" } | { action: "discard" } | { action: "override"; volts: string },
  ): Promise<void> {
    if (this.running("hv")) throw new QnOpsError(409, "a measurement is running: wait or abort it");
    const r = await this.d.ops.hvFinish(req);
    const restore = r.restore.ok
      ? ""
      : ` ${r.restore.error ?? "The previous configuration was not restored."}`;
    this.flash =
      r.calibration === null
        ? {
            kind: r.restore.ok ? "ok" : "err",
            text: `Plateau discarded: nothing was saved.${restore}`,
          }
        : {
            kind: r.restore.ok ? "ok" : "err",
            text: `Saved calibration version ${String(r.calibration.version)}. Set the potentiometer by hand and check it with the multimeter: the software cannot change the high voltage.${restore}`,
          };
  }

  // ── calibrations ─────────────────────────────────────────────────────────────────────────────

  private async calibrationsPage(csrf: string, q: URLSearchParams): Promise<PanelReply> {
    const list = await this.d.ops.calibrations();
    const version = (name: string): number | null => {
      const raw = q.get(name);
      if (raw === null || raw === "") return null;
      if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1) {
        throw new QnOpsError(400, `${name} must be a calibration version number`);
      }
      return Number(raw);
    };
    const a = version("a");
    const b = version("b");
    const value = (p: v2.CalibrationParameter | undefined): string =>
      p === undefined
        ? "-"
        : `${String(p.value)} ${p.unit}${p.uncertainty === undefined ? "" : ` ± ${String(p.uncertainty)}`} (${p.origin})`;
    const rows = list
      .map((c) => {
        const params = Object.entries(c.parameters)
          .map(([n, p]) => `${esc(n)} = ${esc(value(p))}`)
          .join("<br>");
        return `<tr><td>${esc(c.version)}</td><td>${esc(fmtTime(c.validFrom))}</td><td>${params}</td><td>${c.note === undefined ? "" : esc(c.note)}</td>
<td><form method="post" action="/quarknet/calibrations/apply">${this.csrfField(csrf)}<input type="hidden" name="version" value="${esc(c.version)}"><button>Apply</button></form></td></tr>`;
      })
      .join("");
    let compare = "";
    if (a !== null && b !== null) {
      const ca = list.find((c) => c.version === a);
      const cb = list.find((c) => c.version === b);
      if (ca === undefined || cb === undefined) {
        throw new QnOpsError(404, "one of the versions to compare does not exist");
      }
      const names = [
        ...new Set([...Object.keys(ca.parameters), ...Object.keys(cb.parameters)]),
      ].sort();
      compare = `<h2>Version ${esc(a)} and version ${esc(b)}</h2><table><tr><th>Parameter</th><th>Version ${esc(a)}</th><th>Version ${esc(b)}</th></tr>${names.map((n) => `<tr><td>${esc(n)}</td><td>${esc(value(ca.parameters[n]))}</td><td>${esc(value(cb.parameters[n]))}</td></tr>`).join("")}</table>`;
    }
    const options = list
      .map((c) => `<option value="${esc(c.version)}">Version ${esc(c.version)}</option>`)
      .join("");
    const picker =
      list.length < 2
        ? ""
        : `<h2>Compare</h2><form method="get" action="/quarknet/calibrations"><label>First <select name="a">${options}</select></label> <label>Second <select name="b">${options}</select></label> <button>Compare</button></form>`;
    return this.html(
      200,
      "Calibrations",
      `${this.flashBlock()}${list.length === 0 ? "<p>No calibrations are stored for this device.</p>" : `<table><tr><th>Version</th><th>Valid from</th><th>Parameters</th><th>Note</th><th></th></tr>${rows}</table>`}${picker}${compare}
<p class="muted">Applying sets the stored thresholds on the board and starts a new session. High voltages are never set by software: they are shown as a reminder.</p>`,
    );
  }

  private async postApply(form: URLSearchParams, csrf: string): Promise<PanelReply> {
    const f = fields(form, ["version"]);
    const version = int(f, "version", "Version", 1, 999_999);
    const r = await this.d.ops.applyCalibration(version);
    void csrf;
    return this.html(
      200,
      "Calibration applied",
      `<p class="ok">Applied version ${esc(r.version)}: ${esc(
        Object.entries(r.thresholdsMv)
          .map(([ch, mv]) => `channel ${ch} ${String(mv)} mV`)
          .join(", "),
      )}.</p>${r.newSession === null ? "" : `<p>A new session started: ${esc(r.newSession)}.</p>`}${r.notes.map((n) => `<p class="warn">${esc(n)}</p>`).join("")}<p><a href="/quarknet">Status</a></p>${this.logBlock()}`,
    );
  }

  // ── console (maintenance mode) ───────────────────────────────────────────────────────────────

  private consolePage(csrf: string, result: string | null, error: string | null): PanelReply {
    return this.html(
      200,
      "Console (maintenance mode)",
      `${error === null ? "" : `<p class="err">${esc(error)}</p>`}<p class="warn">Maintenance mode: the line is sent to the board as typed (printable ASCII, one line, at most 64 characters). A command that changes the board's configuration starts a new session.</p>
<form method="post" action="/quarknet/console">${this.csrfField(csrf)}
<label>Command <input name="line" maxlength="64" autocomplete="off" required></label><button>Send</button></form>
${result === null ? "" : `<h2>Result</h2><pre>${esc(result)}</pre>`}${this.logBlock()}`,
    );
  }

  private async postConsole(form: URLSearchParams, csrf: string): Promise<PanelReply> {
    const f = fields(form, ["line"]);
    const r = await this.d.ops.console(f.line ?? "");
    return this.consolePage(csrf, renderConsoleResult(r), null);
  }
}
