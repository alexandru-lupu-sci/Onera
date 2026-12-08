"""Server-side APA 7th Edition publication figure renderer (300 DPI PNG & Vector SVG).

Entry point ``render_apa_figure(kind, data, fmt, include_title, title)`` renders
thread-safely via ``matplotlib.figure.Figure`` + explicit canvas classes
(never ``matplotlib.pyplot``) under ``_MPL_RENDER_LOCK`` with pure ``#FFFFFF``
backgrounds, open ``#000000`` spines, outward ticks, Title Case axis labels
with physical units, and an Okabe-Ito colorblind-safe palette.
"""

from __future__ import annotations

import base64
import io
import math
import threading
from typing import Any

import matplotlib
from matplotlib.backends.backend_agg import FigureCanvasAgg
from matplotlib.backends.backend_svg import FigureCanvasSVG
from matplotlib.figure import Figure
from matplotlib.patches import PathPatch
from matplotlib.path import Path as MplPath
from matplotlib.ticker import MaxNLocator
import numpy as np


# Guard Matplotlib canvas/rc_context state during concurrent FastAPI figure exports
_MPL_RENDER_LOCK = threading.RLock()

# Colorblind-safe Okabe-Ito derived palette + grayscale-distinct linestyles/markers
APA_COLORS: list[str] = [
    "#0072B2",  # Blue
    "#D55E00",  # Vermilion
    "#009E73",  # Bluish green
    "#334155",  # Dark slate
    "#CC79A7",  # Reddish purple
    "#E69F00",  # Orange
]
APA_LINESTYLES: list[Any] = [
    "-",
    "--",
    ":",
    "-.",
    (0, (5, 2, 1, 2)),
    (0, (3, 1, 1, 1)),
]
APA_MARKERS: list[str] = ["o", "s", "^", "D", "v", "P"]

_STAGE_TO_Y = {"W": 4, "REM": 3, "N1": 2, "N2": 1, "N3": 0}

_ACRONYM_TOKENS: dict[str, str] = {
    "swa": "SWA",
    "eeg": "EEG",
    "rem": "REM",
    "lzc": "LZC",
    "hrv": "HRV",
    "wpli": "dwPLI²",
    "dwpli": "dwPLI²",
    "dwpli2": "dwPLI²",
    "mvl": "MVL",
    "so": "SO",
    "emg": "EMG",
    "ecg": "ECG",
    "eog": "EOG",
    "psd": "PSD",
    "rmssd": "RMSSD",
    "bpm": "BPM",
}

_RC_PARAMS: dict[str, Any] = {
    "font.family": "sans-serif",
    "font.sans-serif": ["Arial", "Helvetica", "DejaVu Sans"],
    "font.size": 10.5,
    "axes.titlesize": 11.5,
    "axes.titleweight": "bold",
    "axes.labelsize": 11.0,
    "axes.labelweight": "normal",
    "xtick.labelsize": 10.0,
    "ytick.labelsize": 10.0,
    "legend.fontsize": 9.5,
    "axes.edgecolor": "#000000",
    "axes.linewidth": 1.0,
    # Preserve editable vector text rather than converting glyphs into vector paths
    "svg.fonttype": "none",
    "pdf.fonttype": 42,
}


def _title_case_band_name(name: str) -> str:
    """Format band names in Title Case while preserving scientific acronyms."""
    s = str(name or "").strip()
    if not s:
        return ""
    low = s.lower()
    if low == "slow spindles":
        return "Slow Spindles"
    if low == "fast spindles":
        return "Fast Spindles"
    words = s.split()
    out: list[str] = []
    for w in words:
        wl = w.lower()
        if wl in _ACRONYM_TOKENS:
            out.append(_ACRONYM_TOKENS[wl])
        elif "/" in w:
            parts = [_ACRONYM_TOKENS.get(p.lower(), p.capitalize()) for p in w.split("/")]
            out.append("/".join(parts))
        elif "-" in w:
            parts = [_ACRONYM_TOKENS.get(p.lower(), p.capitalize()) for p in w.split("-")]
            out.append("-".join(parts))
        else:
            out.append(w[0].upper() + w[1:])
    return " ".join(out)


def _apply_apa_style(
    ax: Any,
    *,
    show_right: bool = False,
    hgrid: bool = False,
    vgrid: bool = False,
    invert_spines_color: str = "#000000",
) -> None:
    """Apply clean APA 7th axes styling (white face, open top/right spines, outward ticks)."""
    ax.set_facecolor("#FFFFFF")
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(show_right)
    ax.spines["left"].set_color(invert_spines_color)
    ax.spines["left"].set_linewidth(1.0)
    ax.spines["bottom"].set_color(invert_spines_color)
    ax.spines["bottom"].set_linewidth(1.0)
    if show_right:
        ax.spines["right"].set_linewidth(1.0)
    ax.tick_params(
        axis="both",
        which="both",
        direction="out",
        length=4.0,
        width=1.0,
        colors="#000000",
        top=False,
        right=show_right,
    )
    ax.grid(False)
    if hgrid:
        ax.yaxis.grid(True, color="#E5E7EB", linewidth=0.6, linestyle="-", zorder=0)
        ax.set_axisbelow(True)
    if vgrid:
        ax.xaxis.grid(True, color="#E5E7EB", linewidth=0.6, linestyle="-", zorder=0)
        ax.set_axisbelow(True)


def _new_figure(figsize: tuple[float, float]) -> Figure:
    """Create a headless 300 DPI white-background Matplotlib Figure (dimensions in inches)."""
    return Figure(figsize=figsize, facecolor="#FFFFFF", dpi=300)


def _maybe_title(fig: Figure, ax: Any, include_title: bool, title: str, *, pad: float = 12.0, y: float = 0.98) -> None:
    """Apply an axes title or figure suptitle only when ``include_title`` is True."""
    if not include_title or not str(title or "").strip():
        return
    clean_t = str(title).strip()
    if ax is not None:
        ax.set_title(clean_t, fontsize=11.5, fontweight="bold", color="#000000", pad=pad)
    else:
        fig.suptitle(clean_t, fontsize=11.5, fontweight="bold", color="#000000", y=y)


def _place_top_legend_and_title(
    fig: Figure,
    ax: Any,
    handles: list[Any],
    labels: list[str],
    include_title: bool,
    title: str,
    *,
    max_cols: int = 3,
) -> int:
    """Place a borderless legend above the axes and offset any optional title above its rows.

    Reduces column count automatically for long labels (>28 or >42 chars) to prevent clipping.
    Returns the resulting legend row count ``n_rows``.
    """
    n_rows = 0
    if handles and labels:
        max_len = max((len(str(lb)) for lb in labels), default=0)
        eff_max_cols = min(max_cols, 2 if max_len > 28 else max_cols)
        if max_len > 42 and len(handles) > 1:
            eff_max_cols = 1
        ncol = max(1, min(eff_max_cols, len(handles)))
        n_rows = int(math.ceil(len(handles) / ncol))
        ax.legend(
            handles,
            labels,
            frameon=False,
            loc="lower center",
            bbox_to_anchor=(0.5, 1.03),
            ncol=ncol,
            borderaxespad=0.0,
            columnspacing=1.2,
            handlelength=2.0,
        )
    if include_title and str(title or "").strip():
        pad = 12.0 if n_rows == 0 else (20.0 + 16.0 * n_rows)
        _maybe_title(fig, ax, True, title, pad=pad)
    return n_rows


def _draw_markers_vlines(
    ax: Any,
    markers: list[dict[str, Any]] | None,
    x_key: str = "time_min",
    *,
    reserve_top_headroom: bool = True,
) -> None:
    """Draw dashed vertical event lines with greedy 3-row staggered top-headroom labels.

    Args:
        ax: Target Matplotlib axes.
        markers: Marker dicts supplying x coordinate under ``x_key`` (typically relative min).
        x_key: Dictionary key holding the numeric x-position.
        reserve_top_headroom: If True, expands ``ylim`` upward so labels sit above data curves.
    """
    if not markers:
        return

    parsed: list[tuple[float, bool, str]] = []
    for mk in markers:
        xv = mk.get(x_key)
        if xv is None:
            continue
        try:
            xf = float(xv)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(xf):
            continue
        is_exp = bool(mk.get("is_exp"))
        lbl = str(mk.get("dispLabel") or mk.get("short_text") or mk.get("desc") or mk.get("label") or "").strip()
        parsed.append((xf, is_exp, lbl))

    if not parsed:
        return

    parsed.sort(key=lambda item: item[0])
    x0, x1 = ax.get_xlim()
    xr = max(1e-6, abs(x1 - x0))
    fig = ax.get_figure()
    fig_w_in = float(fig.get_figwidth()) if fig is not None else 7.0
    # Approximate data-x width per character for 8.2pt bold sans-serif text
    char_dx = (0.072 / max(2.5, fig_w_in * 0.78)) * xr

    labeled_items: list[tuple[float, bool, str, int, str]] = []
    row_intervals: dict[int, list[tuple[float, float]]] = {0: [], 1: [], 2: []}

    for xf, is_exp, lbl in parsed:
        col = "#009E73" if is_exp else "#475569"
        ax.axvline(xf, color=col, linestyle="--", linewidth=1.1, alpha=0.85, zorder=2)
        if not lbl:
            continue
        align_right = xf > (min(x0, x1) + 0.78 * xr)
        ha = "right" if align_right else "left"
        txt_w = (len(lbl) + 1.5) * char_dx
        span = (xf - txt_w, xf + 0.3 * char_dx) if align_right else (xf - 0.3 * char_dx, xf + txt_w)

        chosen_row = 0
        for r_idx in range(3):
            if not any(not (span[1] < a or span[0] > b) for a, b in row_intervals[r_idx]):
                chosen_row = r_idx
                break
        else:
            chosen_row = len(labeled_items) % 3
        row_intervals[chosen_row].append(span)
        labeled_items.append((xf, is_exp, lbl, chosen_row, ha))

    if not labeled_items:
        return

    n_rows_used = max(item[3] for item in labeled_items) + 1
    ymin, ymax = ax.get_ylim()
    yr = max(1e-9, ymax - ymin)
    if reserve_top_headroom:
        extra_top = yr * (0.12 + 0.085 * n_rows_used)
        ymax_new = ymax + extra_top
        ax.set_ylim(ymin, ymax_new)
        ymin, ymax = ax.get_ylim()
        yr = max(1e-9, ymax - ymin)

    for xf, is_exp, lbl, r_idx, ha in labeled_items:
        col = "#009E73" if is_exp else "#475569"
        y_axes = 0.975 - r_idx * 0.085
        y_pos = ymin + yr * max(0.72, y_axes)
        text_str = f"{lbl} " if ha == "right" else f" {lbl}"
        ax.text(
            xf,
            y_pos,
            text_str,
            color=col,
            fontsize=8.2,
            fontweight="bold",
            va="top",
            ha=ha,
            clip_on=True,
            bbox=dict(facecolor="#FFFFFF", edgecolor="none", alpha=0.92, pad=1.0),
            zorder=6,
        )


def _export_figure_bytes(fig: Figure, fmt: str) -> tuple[bytes, str]:
    """Serialize ``fig`` to 300 DPI PNG or vector SVG bytes and return ``(payload, mime_type)``."""
    fmt_norm = "svg" if str(fmt or "png").strip().lower() == "svg" else "png"
    buf = io.BytesIO()
    with _MPL_RENDER_LOCK, matplotlib.rc_context(_RC_PARAMS):
        if fmt_norm == "svg":
            # Instantiate non-pyplot canvas explicitly so savefig stays isolated from GUI backends
            FigureCanvasSVG(fig)
            fig.savefig(buf, format="svg", facecolor="#FFFFFF", bbox_inches="tight", pad_inches=0.16)
            return buf.getvalue(), "image/svg+xml"
        FigureCanvasAgg(fig)
        fig.savefig(buf, format="png", dpi=300, facecolor="#FFFFFF", bbox_inches="tight", pad_inches=0.16)
        return buf.getvalue(), "image/png"


def _render_empty(title: str, include_title: bool, msg: str = "No data available") -> Figure:
    """Render a minimal APA-styled placeholder figure displaying centered status text."""
    fig = _new_figure((6.8, 3.8))
    ax = fig.add_subplot(111)
    _apply_apa_style(ax)
    ax.text(0.5, 0.5, msg, transform=ax.transAxes, ha="center", va="center", color="#475569", fontsize=11)
    _maybe_title(fig, ax, include_title, title)
    return fig


def _render_hypno(data: dict[str, Any], include_title: bool, title: str) -> Figure:
    """Render a whole-night hypnogram (stages N3..W vs elapsed hours) with REM highlights and windows."""
    stages = data.get("stages") or []
    if not stages:
        return _render_empty(title, include_title, "No sleep staging data")
    fig = _new_figure((8.2, 3.9))
    ax = fig.add_subplot(111)
    _apply_apa_style(ax)

    epoch_hr = float(data.get("epoch_sec") or 30.0) / 3600.0
    xs: list[float] = []
    ys: list[float] = []
    for i, st in enumerate(stages):
        y_val = _STAGE_TO_Y.get(str(st), float("nan"))
        t0 = i * epoch_hr
        t1 = (i + 1) * epoch_hr
        xs.extend([t0, t1])
        ys.extend([y_val, y_val])

    for w_i, win in enumerate(data.get("windows") or []):
        t0 = float(win.get("t0_hr", 0.0))
        t1 = float(win.get("t1_hr", 0.0))
        ax.axvspan(t0, t1, color="#0072B2", alpha=0.08, label="Pre-Awakening Window" if w_i == 0 else None)

    ax.plot(xs, ys, color="#1E293B", linewidth=1.35, zorder=3)

    for i, st in enumerate(stages):
        if str(st) == "REM":
            t0 = i * epoch_hr
            t1 = (i + 1) * epoch_hr
            ax.plot([t0, t1], [3, 3], color="#D55E00", linewidth=2.6, zorder=4)

    markers = (
        data["display_markers"]
        if "display_markers" in data and data["display_markers"] is not None
        else (data.get("markers") or [])
    )
    has_short = any(str(mk.get("short_text") or mk.get("dispLabel") or mk.get("label") or "").strip() for mk in markers)

    ax.set_yticks([0, 1, 2, 3, 4])
    ax.set_yticklabels(["N3", "N2", "N1", "REM", "W"])
    ax.set_ylim(-0.4, 4.95 if has_short else 4.45)
    dur_hr = float(data.get("duration_hr") or (len(stages) * epoch_hr))
    ax.set_xlim(0.0, max(0.1, dur_hr))
    ax.set_xlabel("Elapsed Recording Time (hr)")
    ax.set_ylabel("Sleep Stage")

    seen_leg: set[str] = set()
    placed_x: list[float] = []
    for mk in markers:
        t_hr = mk.get("time_hr")
        if t_hr is None:
            continue
        tf = float(t_hr)
        is_aw = bool(mk.get("is_awake"))
        col = "#D55E00" if is_aw else "#0072B2"
        lbl_txt = str(mk.get("dispLabel") or mk.get("label") or "").strip()
        short = str(mk.get("short_text") or lbl_txt)
        ax.axvline(
            tf,
            color=col,
            linestyle="-" if is_aw else "--",
            linewidth=1.2 if is_aw else 1.0,
            alpha=0.88,
            label=lbl_txt if (lbl_txt and lbl_txt not in seen_leg) else None,
            zorder=5,
        )
        if lbl_txt:
            seen_leg.add(lbl_txt)
        if short:
            # Stagger marker tags vertically if close horizontally
            tier = sum(1 for px in placed_x if abs(px - tf) < max(0.04, dur_hr * 0.06)) % 2
            placed_x.append(tf)
            ax.text(
                tf,
                4.82 - tier * 0.34,
                short,
                color=col,
                fontsize=8.0,
                fontweight="bold",
                ha="center",
                va="top",
                bbox=dict(facecolor="#FFFFFF", edgecolor=col, linewidth=0.6, pad=0.9),
                zorder=6,
            )

    handles, labels = ax.get_legend_handles_labels()
    _place_top_legend_and_title(fig, ax, handles, labels, include_title, title, max_cols=3)
    return fig


def _resolve_peak_y(
    pk: dict[str, Any],
    ap_f: np.ndarray,
    ap_fit: np.ndarray,
    ap_bg: np.ndarray,
    curve_f: np.ndarray,
    curve_y: np.ndarray,
) -> float | None:
    """Resolve PSD y-coordinate (dB) for a detected aperiodic peak across schema variants."""
    if pk.get("peak_db") is not None:
        try:
            v = float(pk["peak_db"])
            if math.isfinite(v):
                return v
        except (TypeError, ValueError):
            pass
    if pk.get("cf_hz") is None:
        return None
    try:
        cf = float(pk["cf_hz"])
    except (TypeError, ValueError):
        return None
    if not math.isfinite(cf):
        return None
    if ap_f.size and ap_f.size == ap_fit.size and np.any(np.isfinite(ap_fit)):
        fin = np.isfinite(ap_f) & np.isfinite(ap_fit)
        if np.any(fin):
            return float(np.interp(cf, ap_f[fin], ap_fit[fin]))
    if ap_f.size and ap_f.size == ap_bg.size and pk.get("power_db") is not None:
        fin = np.isfinite(ap_f) & np.isfinite(ap_bg)
        try:
            pw = float(pk["power_db"])
            if np.any(fin) and math.isfinite(pw):
                return float(np.interp(cf, ap_f[fin], ap_bg[fin])) + pw
        except (TypeError, ValueError):
            pass
    if curve_f.size and curve_f.size == curve_y.size and np.any(np.isfinite(curve_y)):
        fin = np.isfinite(curve_f) & np.isfinite(curve_y)
        if np.any(fin):
            return float(np.interp(cf, curve_f[fin], curve_y[fin]))
    return None


def _render_spectral_psd(data: dict[str, Any], include_title: bool, title: str) -> Figure:
    """Render single or multi-condition PSD curves (dB re 1 µV²/Hz vs Hz) with optional 1/f fit and bands."""
    curves_in = data.get("curves")
    single_curve = data.get("curve") or {}

    curves_list: list[dict[str, Any]] = []
    if isinstance(curves_in, list) and curves_in:
        curves_list = [c for c in curves_in if len(c.get("freqs") or []) > 0 and len(c.get("mean_db") or []) > 0]
    elif single_curve.get("freqs") and single_curve.get("mean_db"):
        psd_agg_str = str(data.get("psd_agg") or "")
        single_lbl = "Median PSD" if "median" in psd_agg_str.lower() else "Mean PSD"
        curves_list = [{
            "label": single_lbl,
            "freqs": single_curve.get("freqs"),
            "mean_db": single_curve.get("mean_db"),
            "err_db": single_curve.get("std_db") if single_curve.get("std_db") is not None else single_curve.get("err_db"),
        }]

    if not curves_list:
        return _render_empty(title, include_title, "No PSD data available")

    is_multi = isinstance(curves_in, list) and len(curves_in) > 0
    err_label = str(data.get("err_label") or ("±SEM" if is_multi else "±1 SD"))

    fig = _new_figure((7.2, 4.6))
    ax = fig.add_subplot(111)
    _apply_apa_style(ax)

    all_y_vals: list[float] = []
    f_min_all = float("inf")
    f_max_all = float("-inf")
    for ci, c in enumerate(curves_list):
        fr = np.asarray(c["freqs"], dtype=float)
        mn = np.array([float(v) if v is not None else np.nan for v in c["mean_db"]], dtype=float)
        er_raw = c.get("err_db")
        er = (
            np.array([float(v) if v is not None else np.nan for v in er_raw], dtype=float)
            if er_raw is not None
            else np.zeros_like(mn)
        )
        if er.shape != mn.shape:
            er = np.zeros_like(mn)
        f_min_all = min(f_min_all, float(fr[0]))
        f_max_all = max(f_max_all, float(fr[-1]))
        finite_m = np.isfinite(mn)
        if np.any(finite_m):
            lo_v = mn[finite_m] - np.where(np.isfinite(er[finite_m]), er[finite_m], 0.0)
            hi_v = mn[finite_m] + np.where(np.isfinite(er[finite_m]), er[finite_m], 0.0)
            all_y_vals.extend([float(np.min(lo_v)), float(np.max(hi_v))])

    ap = data.get("aperiodic")
    ap_f = np.asarray((ap or {}).get("freqs") or [], dtype=float) if ap else np.empty(0, dtype=float)
    ap_bg = np.asarray((ap or {}).get("aperiodic_db") or [], dtype=float) if ap else np.empty(0, dtype=float)
    ap_fit = np.asarray((ap or {}).get("full_fit_db") or [], dtype=float) if ap else np.empty(0, dtype=float)
    c0_f = np.asarray(curves_list[0]["freqs"], dtype=float)
    c0_y = np.array([float(v) if v is not None else np.nan for v in curves_list[0]["mean_db"]], dtype=float)
    resolved_peaks: list[tuple[float, float]] = []
    if ap and data.get("show_aperiodic"):
        if ap_bg.size and np.any(np.isfinite(ap_bg)):
            all_y_vals.extend([float(np.nanmin(ap_bg)), float(np.nanmax(ap_bg))])
        for pk in ap.get("peaks") or []:
            py_val = _resolve_peak_y(pk, ap_f, ap_fit, ap_bg, c0_f, c0_y)
            if py_val is not None and pk.get("cf_hz") is not None:
                px_val = float(pk["cf_hz"])
                if math.isfinite(px_val):
                    resolved_peaks.append((px_val, py_val))
                    all_y_vals.append(py_val)

    if not all_y_vals:
        all_y_vals = [-30.0, 20.0]
    dmin = min(all_y_vals)
    dmax = max(all_y_vals)
    dr = max(4.0, dmax - dmin)
    # Dedicated padded top band strip strictly above all curves & ribbons
    y_bot = dmin - 0.06 * dr
    y_top = dmax + 0.28 * dr
    ax.set_ylim(y_bot, y_top)
    ax.set_xlim(f_min_all, max(f_min_all + 1.0, f_max_all))

    # Band shading + collision-free 3-tier band labels inside dedicated top strip
    abbr_notes: list[str] = []
    if data.get("show_bands", True) and (data.get("bands") or []):
        f_span = max(1.0, f_max_all - f_min_all)
        fig_w_in = float(fig.get_figwidth())
        char_hz = (0.070 / max(2.5, fig_w_in * 0.78)) * f_span
        tier_y = [0.975, 0.905, 0.838]
        tier_spans: dict[int, list[tuple[float, float]]] = {0: [], 1: [], 2: []}

        raw_bands = [b for b in (data.get("bands") or []) if len(b) >= 3]
        for bi, b in enumerate(raw_bands):
            lo = max(f_min_all, float(b[0]))
            hi = min(f_max_all, float(b[1]))
            if hi <= lo:
                continue
            full_name = _title_case_band_name(str(b[2]))
            ax.axvspan(lo, hi, color=APA_COLORS[bi % len(APA_COLORS)], alpha=0.065, zorder=1)

            width_hz = hi - lo
            disp_name = full_name
            if width_hz <= 3.0 or "spindle" in full_name.lower():
                low_fn = full_name.lower()
                if "slow" in low_fn and "spindle" in low_fn:
                    disp_name = "S-Sp"
                    abbr_notes.append(f"S-Sp = Slow Spindles ({b[0]:g}–{b[1]:g} Hz)")
                elif "fast" in low_fn and "spindle" in low_fn:
                    disp_name = "F-Sp"
                    abbr_notes.append(f"F-Sp = Fast Spindles ({b[0]:g}–{b[1]:g} Hz)")
                elif "spindle" in low_fn:
                    disp_name = "Sp"
                    abbr_notes.append(f"Sp = Spindles ({b[0]:g}–{b[1]:g} Hz)")

            center_x = 0.5 * (lo + hi)
            lbl_w = (len(disp_name) + 1.2) * char_hz
            span = (center_x - 0.5 * lbl_w, center_x + 0.5 * lbl_w)

            # Check tiers 0, 1, 2 for collision-free placement
            chosen_tier = None
            for t_idx in range(len(tier_y)):
                if not any(not (span[1] <= a or span[0] >= b_span) for a, b_span in tier_spans[t_idx]):
                    chosen_tier = t_idx
                    break
            if chosen_tier is None and disp_name == full_name and len(full_name) > 4:
                # Fallback compact abbreviation
                short_code = full_name[:3].strip()
                abbr_notes.append(f"{short_code} = {full_name} ({b[0]:g}–{b[1]:g} Hz)")
                disp_name = short_code
                lbl_w = (len(disp_name) + 1.2) * char_hz
                span = (center_x - 0.5 * lbl_w, center_x + 0.5 * lbl_w)
                for t_idx in range(len(tier_y)):
                    if not any(not (span[1] <= a or span[0] >= b_span) for a, b_span in tier_spans[t_idx]):
                        chosen_tier = t_idx
                        break

            if chosen_tier is None:
                continue  # Skip only if genuinely impossible without overlap
            tier_spans[chosen_tier].append(span)
            # Blended xaxis transform pins band tags into the top axes fraction regardless of dB scale
            ax.text(
                center_x,
                tier_y[chosen_tier],
                disp_name,
                transform=ax.get_xaxis_transform(),
                ha="center",
                va="top",
                fontsize=8.0,
                fontweight="bold",
                color="#334155",
                bbox=dict(facecolor="#FFFFFF", edgecolor="none", alpha=0.80, pad=0.5),
                zorder=5,
            )

    # Plot curves + ribbons
    for ci, c in enumerate(curves_list):
        fr = np.asarray(c["freqs"], dtype=float)
        mn = np.array([float(v) if v is not None else np.nan for v in c["mean_db"]], dtype=float)
        er_raw = c.get("err_db")
        er = (
            np.array([float(v) if v is not None else np.nan for v in er_raw], dtype=float)
            if er_raw is not None
            else np.zeros_like(mn)
        )
        if er.shape != mn.shape:
            er = np.zeros_like(mn)
        col = APA_COLORS[ci % len(APA_COLORS)]
        ls = APA_LINESTYLES[ci % len(APA_LINESTYLES)]
        c_lbl = str(c.get("label") or f"Condition {ci + 1}")
        valid = np.isfinite(fr) & np.isfinite(mn) & np.isfinite(er)
        has_err = bool(np.any(valid & (er > 0)))
        if has_err:
            ax.fill_between(
                fr,
                mn - er,
                mn + er,
                where=valid,
                interpolate=False,
                color=col,
                alpha=0.16,
                label=(err_label if not is_multi else None),
                zorder=2,
            )
            if is_multi:
                c_lbl = f"{c_lbl} ({err_label})"
        ax.plot(fr, mn, color=col, linewidth=2.0, linestyle=ls, label=c_lbl, zorder=3 + ci)

    if ap and data.get("show_aperiodic"):
        if ap_f.size and ap_f.size == ap_bg.size:
            ax.plot(ap_f, ap_bg, color="#D55E00", linewidth=1.7, linestyle="--", label="1/f Aperiodic Fit", zorder=6)
        if resolved_peaks:
            px = [pt[0] for pt in resolved_peaks]
            py = [pt[1] for pt in resolved_peaks]
            ax.scatter(px, py, color="#009E73", marker="o", s=34, zorder=7, label="Periodic Peaks")

    ax.set_xlabel("Frequency (Hz)")
    ax.set_ylabel("Power Spectral Density (dB re 1 µV²/Hz)")

    handles, labels = ax.get_legend_handles_labels()
    _place_top_legend_and_title(fig, ax, handles, labels, include_title, title, max_cols=3)

    if abbr_notes:
        dedup_notes = list(dict.fromkeys(abbr_notes))
        fig.text(
            0.5,
            0.01,
            "Note. " + "; ".join(dedup_notes) + ".",
            ha="center",
            va="bottom",
            fontsize=8.2,
            color="#475569",
            style="italic",
        )
        fig.subplots_adjust(bottom=0.17)
    return fig


def _render_trajectory(data: dict[str, Any], include_title: bool, title: str, *, force_dual: bool = False) -> Figure:
    """Render pre-awakening band or ratio time courses (relative min in [-dur, 0]) with error ribbons."""
    xs = data.get("bin_centers_min") or []
    if not xs:
        return _render_empty(title, include_title, "No trajectory data available")
    xs_arr = np.asarray(xs, dtype=float)
    dur = max(0.25, float(data.get("total_dur_min") or 10.0))

    if force_dual:
        series_map = data.get("ratio_series") or {}
        keys = list(series_map.keys())
        sec_keys = [keys[1]] if len(keys) >= 2 else []
    else:
        series_map = data.get("band_series") or {}
        vis = data.get("visible_series")
        keys = [k for k in series_map.keys() if (not vis or k in vis)]
        sec_keys = [k for k in (data.get("secondary_keys") or []) if k in keys]

    if not keys:
        return _render_empty(title, include_title, "No active trajectory series")

    err_map = data.get("err_series") or {}
    err_label = str(data.get("err_label") or "")

    has_right = len(sec_keys) > 0 and any(k not in sec_keys for k in keys)
    fig = _new_figure((7.2, 4.4))
    ax = fig.add_subplot(111)
    _apply_apa_style(ax, show_right=has_right)
    ax2 = ax.twinx() if has_right else None
    if ax2 is not None:
        ax2.spines["top"].set_visible(False)
        ax2.spines["left"].set_visible(False)
        ax2.spines["bottom"].set_visible(False)
        ax2.spines["right"].set_color("#000000")
        ax2.spines["right"].set_linewidth(1.0)
        ax2.tick_params(axis="y", direction="out", length=4.0, width=1.0, colors="#000000")

    labels_map = data.get("series_labels") or {}
    lines_for_leg: list[Any] = []
    right_accent = "#D55E00"

    for ki, k in enumerate(keys):
        raw_vals = series_map.get(k) or []
        ys = np.array([float(v) if v is not None else np.nan for v in raw_vals], dtype=float)
        raw_err = err_map.get(k) or []
        es = np.array([float(v) if v is not None else 0.0 for v in raw_err], dtype=float) if len(raw_err) == len(ys) else None
        is_sec = has_right and (k in sec_keys)
        target_ax = ax2 if (is_sec and ax2 is not None) else ax
        col = ("#0072B2" if ki == 0 else "#D55E00") if force_dual else APA_COLORS[ki % len(APA_COLORS)]
        if is_sec:
            right_accent = col
        ls = APA_LINESTYLES[ki % len(APA_LINESTYLES)]
        mk = APA_MARKERS[ki % len(APA_MARKERS)]
        disp = str(labels_map.get(k, k))
        if not is_sec and not force_dual:
            disp = _title_case_band_name(disp) if disp in ("Slow spindles", "Fast spindles") else disp
        if is_sec and not force_dual:
            disp = f"{disp} (Right Axis)"
        if es is not None and err_label:
            disp = f"{disp} ({err_label})"

        if es is not None and np.any(np.isfinite(es) & (es > 0)):
            valid = np.isfinite(xs_arr) & np.isfinite(ys) & np.isfinite(es)
            if np.any(valid):
                target_ax.fill_between(
                    xs_arr,
                    ys - es,
                    ys + es,
                    where=valid,
                    interpolate=False,
                    color=col,
                    alpha=0.16,
                    zorder=2,
                )

        ln = target_ax.plot(
            xs_arr,
            ys,
            color=col,
            linestyle=ls,
            marker=mk,
            markersize=4.2,
            linewidth=1.85,
            label=disp,
            zorder=4,
        )[0]
        lines_for_leg.append(ln)

    if data.get("zero_line"):
        ax.axhline(0.0, color="#64748B", linestyle="--", linewidth=0.9, alpha=0.8, zorder=2)

    ax.set_xlim(-dur, 0.0)
    ax.set_xlabel("Time Relative to Awakening (min)")

    if force_dual:
        left_lbl = f"{keys[0]} Ratio" if keys else "SWA/Beta Ratio"
        right_lbl = f"{keys[1]} Ratio" if len(keys) >= 2 else "Alpha/Theta Ratio"
        ax.set_ylabel(left_lbl, color="#0072B2")
        ax.tick_params(axis="y", colors="#0072B2")
        if ax2 is not None:
            ax2.set_ylabel(right_lbl, color="#D55E00")
            ax2.tick_params(axis="y", colors="#D55E00")
    else:
        unit = str(data.get("unit") or "µV²")
        default_y = "Relative Power (%)" if unit == "%" else f"Absolute Power ({unit})"
        left_lbl = str(data.get("y_label") or default_y)
        ax.set_ylabel(left_lbl)
        if ax2 is not None and has_right:
            right_lbl = str(data.get("y2_label") or labels_map.get(sec_keys[0], sec_keys[0]))
            ax2.set_ylabel(right_lbl, color=right_accent)
            ax2.tick_params(axis="y", colors=right_accent)

    _draw_markers_vlines(ax, data.get("markers") or [], reserve_top_headroom=True)

    leg_labels = [l.get_label() for l in lines_for_leg]
    _place_top_legend_and_title(fig, ax, lines_for_leg, leg_labels, include_title, title, max_cols=3)
    return fig


def _render_micro_timeline(data: dict[str, Any], include_title: bool, title: str) -> Figure:
    """Render per-channel spindle and slow-oscillation raster bars across relative pre-awakening minutes."""
    chs = data.get("channels") or []
    if not chs:
        return _render_empty(title, include_title, "No micro-architecture events available")

    dur = max(0.25, float(data.get("total_dur_min") or 10.0))
    fig = _new_figure((7.6, max(3.8, 1.5 + 0.36 * len(chs))))
    ax = fig.add_subplot(111)
    _apply_apa_style(ax, hgrid=True)

    ch_to_y = {ch: i for i, ch in enumerate(chs)}
    for r0, r1 in data.get("rejected_intervals") or []:
        ax.axvspan(float(r0), float(r1), color="#94A3B8", alpha=0.18, hatch="///", linewidth=0)

    sp_labeled = False
    for ev in data.get("spindle_events") or []:
        yi = ch_to_y.get(ev.get("channel"))
        if yi is None:
            continue
        t0, t1 = float(ev["t0_min"]), float(ev["t1_min"])
        ax.plot(
            [t0, t1],
            [yi + 0.12, yi + 0.12],
            color="#0072B2",
            linewidth=3.4,
            solid_capstyle="butt",
            label="Sleep Spindle" if not sp_labeled else None,
            zorder=4,
        )
        sp_labeled = True

    sw_labeled = False
    for ev in data.get("sw_events") or []:
        yi = ch_to_y.get(ev.get("channel"))
        if yi is None:
            continue
        t0, t1 = float(ev["t0_min"]), float(ev["t1_min"])
        ax.plot(
            [t0, t1],
            [yi - 0.14, yi - 0.14],
            color="#D55E00",
            linewidth=3.4,
            solid_capstyle="butt",
            label="Slow Oscillation" if not sw_labeled else None,
            zorder=4,
        )
        sw_labeled = True

    ax.set_yticks(list(range(len(chs))))
    ax.set_yticklabels(chs)
    ax.set_ylim(-0.6, len(chs) - 0.35)
    ax.set_xlim(-dur, 0.0)
    ax.set_xlabel("Time Relative to Awakening (min)")
    ax.set_ylabel("EEG Channel")
    _draw_markers_vlines(ax, data.get("markers") or [], reserve_top_headroom=True)

    handles, labels = ax.get_legend_handles_labels()
    _place_top_legend_and_title(fig, ax, handles, labels, include_title, title, max_cols=3)
    return fig


def _render_coupling_polar(data: dict[str, Any], include_title: bool, title: str) -> Figure:
    """Render a circular SO-phase histogram for coupled spindles with MVL resultant vector arrow."""
    counts = np.asarray(data.get("bin_counts") or [], dtype=float)
    edges_deg = np.asarray(data.get("bin_edges_deg") or [], dtype=float)
    if counts.size == 0 or np.sum(counts) == 0:
        return _render_empty(title, include_title, "No coupled spindles available")

    fig = _new_figure((5.6, 5.5))
    ax = fig.add_subplot(111, projection="polar")
    ax.set_facecolor("#FFFFFF")
    # Standardized orientation: 0° = Top (SO Peak / Up-state), clockwise, ±180° = Bottom (SO Trough / Down-state)
    ax.set_theta_zero_location("N")
    ax.set_theta_direction(-1)

    if edges_deg.size == counts.size + 1:
        edges_rad = np.radians(edges_deg)
        widths = np.diff(edges_rad)
        centers = edges_rad[:-1] + 0.5 * widths
    else:
        widths = (2.0 * math.pi) / counts.size
        centers = np.linspace(-math.pi, math.pi, counts.size, endpoint=False) + 0.5 * widths

    ax.bar(
        centers,
        counts,
        width=widths * 0.92,
        color="#0072B2",
        alpha=0.68,
        edgecolor="#004C77",
        linewidth=0.7,
        zorder=3,
    )
    ax.grid(True, color="#CBD5E1", linewidth=0.7)
    ax.spines["polar"].set_color("#000000")
    ax.spines["polar"].set_linewidth(1.0)
    ax.set_xticks(np.radians([0, 90, 180, 270]))
    ax.set_xticklabels(["0°\n(SO Peak)", "+90°", "±180°\n(SO Trough)", "−90°"], fontsize=9.5, color="#000000")
    ax.tick_params(axis="x", pad=14)

    max_r = float(np.max(counts))
    r_top = max(1e-6, max_r * 1.15)
    ax.set_ylim(0.0, r_top)
    ax.set_rlabel_position(45)
    locator = MaxNLocator(nbins=4, prune="upper")
    r_ticks = [float(t) for t in locator.tick_values(0.0, r_top) if 0.0 < t <= max_r * 1.03]
    if r_ticks:
        ax.set_yticks(r_ticks)
    ax.tick_params(axis="y", colors="#475569", labelsize=8.5, pad=3)

    mvl = data.get("mvl")
    pref_deg = data.get("preferred_phase_deg")
    rayleigh_p = data.get("rayleigh_p")
    total_n = int(round(float(np.sum(counts))))
    if mvl is not None and pref_deg is not None and math.isfinite(float(mvl)) and math.isfinite(float(pref_deg)):
        # Keep resultant vector length strictly proportional to MVL in [0, 1] without flooring
        mvl_f = max(0.0, min(1.0, float(mvl)))
        r_vec = mvl_f * max_r
        th_rad = math.radians(float(pref_deg))
        if r_vec > 0.0:
            head_len = max(0.25, min(0.6, mvl_f * 1.4))
            head_wid = 0.5 * head_len
            ax.annotate(
                "",
                xy=(th_rad, r_vec),
                xytext=(0.0, 0.0),
                arrowprops=dict(
                    arrowstyle=f"-|>,head_length={head_len:.2f},head_width={head_wid:.2f}",
                    color="#D55E00",
                    lw=2.2,
                ),
                zorder=5,
            )
        stats_parts = [f"MVL = {mvl_f:.3f}", f"Pref. Phase = {float(pref_deg):.1f}°"]
        if rayleigh_p is not None:
            try:
                rp_f = float(rayleigh_p)
                if math.isfinite(rp_f):
                    stats_parts.append("p < .001" if rp_f < 0.001 else f"p = {rp_f:.3f}".replace("0.", "."))
            except (TypeError, ValueError):
                pass
        if total_n > 0:
            stats_parts.append(f"N = {total_n}")
        ax.text(
            0.5,
            -0.23,
            " | ".join(stats_parts),
            transform=ax.transAxes,
            ha="center",
            va="top",
            fontsize=8.6,
            fontweight="normal",
            color="#334155",
        )

    fig.subplots_adjust(
        left=0.17,
        right=0.83,
        top=0.84 if include_title else 0.89,
        bottom=0.22,
    )
    _maybe_title(fig, ax, include_title, title, pad=22.0)
    return fig


def _render_rem_raster(data: dict[str, Any], include_title: bool, title: str) -> Figure:
    """Render an EOG voltage trace (µV vs relative min) with phasic REM spans and saccade markers."""
    trace = data.get("trace") or {}
    t_arr = np.asarray(trace.get("times_min") or [], dtype=float)
    v_arr = np.asarray(trace.get("values_uv") or [], dtype=float)
    if t_arr.size == 0 or v_arr.size == 0:
        return _render_empty(title, include_title, "No EOG trace available")

    dur = max(0.25, float(data.get("total_dur_min") or 10.0))
    fig = _new_figure((7.4, 4.2))
    ax = fig.add_subplot(111)
    _apply_apa_style(ax)

    for p_i, (p0, p1) in enumerate(data.get("phasic_spans_min") or []):
        ax.axvspan(float(p0), float(p1), color="#D55E00", alpha=0.10, label="Phasic REM" if p_i == 0 else None, zorder=1)
    for r0, r1 in data.get("rejected_intervals") or []:
        ax.axvspan(float(r0), float(r1), color="#94A3B8", alpha=0.18, hatch="///", linewidth=0, zorder=1)

    eog_lbl = str(trace.get("label") or "EOG Trace")
    ax.plot(t_arr, v_arr, color="#334155", linewidth=0.9, label=eog_lbl, zorder=3)

    events = data.get("events") or []
    if events:
        ex = [float(ev["time_min"]) for ev in events if "time_min" in ev]
        ymax_v = float(np.nanmax(np.abs(v_arr))) if np.any(np.isfinite(v_arr)) else 100.0
        ey = [ymax_v * 1.06] * len(ex)
        ax.scatter(ex, ey, color="#D55E00", marker="v", s=26, label="Detected REM", zorder=5)
        ymin_cur, ymax_cur = ax.get_ylim()
        ax.set_ylim(ymin_cur, max(ymax_cur, ymax_v * 1.18))

    ax.set_xlim(-dur, 0.0)
    ax.set_xlabel("Time Relative to Awakening (min)")
    ax.set_ylabel("EOG Amplitude (µV)")
    _draw_markers_vlines(ax, data.get("markers") or [], reserve_top_headroom=True)

    handles, labels = ax.get_legend_handles_labels()
    _place_top_legend_and_title(fig, ax, handles, labels, include_title, title, max_cols=4)
    return fig


def _finite_float_or_nan(val: Any) -> float:
    """Convert ``val`` to a finite float or ``nan`` when missing or non-finite."""
    if val is None:
        return float("nan")
    try:
        v = float(val)
        return v if math.isfinite(v) else float("nan")
    except (TypeError, ValueError):
        return float("nan")


def _finite_err_or_zero(val: Any) -> float:
    """Convert non-negative finite error ``val`` to float, clamping invalid/negative inputs to ``0.0``."""
    if val is None:
        return 0.0
    try:
        v = float(val)
        return v if (math.isfinite(v) and v >= 0.0) else 0.0
    except (TypeError, ValueError):
        return 0.0


def _add_err_note_if_any(fig: Figure, data: dict[str, Any], has_err: bool, bottom_margin: float = 0.16) -> None:
    """Append an italicized APA figure note naming the error-bar statistic when error bars are drawn."""
    if not has_err:
        return
    err_lbl = str(data.get("err_label") or "±SEM")
    fig.text(
        0.5,
        0.01,
        f"Note. Error bars indicate {err_lbl}.",
        ha="center",
        va="bottom",
        fontsize=8.2,
        color="#475569",
        style="italic",
    )
    fig.subplots_adjust(bottom=bottom_margin)


def _render_comp_bar(data: dict[str, Any], include_title: bool, title: str) -> Figure:
    """Render paired LZC and Spectral Entropy normalized bars ([0, 1]) by condition or channel."""
    groups = data.get("groups")
    if isinstance(groups, list) and groups:
        # Multi-condition grouped comparison of LZC & Spectral Entropy
        conds = [str(g.get("label", "")) for g in groups]
        lzc = np.array([_finite_float_or_nan(g.get("lzc")) for g in groups], dtype=float)
        lzc_err = np.array([_finite_err_or_zero(g.get("lzc_err")) for g in groups], dtype=float)
        spec_en = np.array([_finite_float_or_nan(g.get("spectral_entropy")) for g in groups], dtype=float)
        spec_err = np.array([_finite_err_or_zero(g.get("spectral_entropy_err")) for g in groups], dtype=float)
        x = np.arange(len(conds), dtype=float)
        w = 0.34
        fig = _new_figure((max(6.2, 1.45 * len(conds) + 2.2), 4.2))
        ax = fig.add_subplot(111)
        _apply_apa_style(ax, hgrid=True)
        m1 = np.isfinite(lzc)
        m2 = np.isfinite(spec_en)
        if not np.any(m1) and not np.any(m2):
            return _render_empty(title, include_title, "No valid complexity data available")
        has_e1 = bool(np.any(m1 & (lzc_err > 0)))
        has_e2 = bool(np.any(m2 & (spec_err > 0)))
        if np.any(m1):
            ax.bar(
                x[m1] - w / 2, lzc[m1], yerr=lzc_err[m1] if has_e1 else None,
                capsize=3, width=w, color="#0072B2", edgecolor="#000000", linewidth=0.6,
                label="LZC (Normalized)", zorder=3,
            )
        if np.any(m2):
            ax.bar(
                x[m2] + w / 2, spec_en[m2], yerr=spec_err[m2] if has_e2 else None,
                capsize=3, width=w, color="#009E73", edgecolor="#000000", linewidth=0.6,
                hatch="//", label="Spectral Entropy", zorder=3,
            )
        ax.set_xticks(x)
        ax.set_xticklabels(conds, rotation=20 if len(conds) > 4 else 0, ha="right" if len(conds) > 4 else "center")
        tops = list((lzc[m1] + lzc_err[m1]).tolist()) + list((spec_en[m2] + spec_err[m2]).tolist()) + [0.8]
        ax.set_ylim(0.0, min(1.18, max(1.02, max(tops) * 1.12)))
        ax.set_xlabel("Condition")
        ax.set_ylabel("Normalized Index (0–1)")
        handles, labels = ax.get_legend_handles_labels()
        _place_top_legend_and_title(fig, ax, handles, labels, include_title, title, max_cols=2)
        _add_err_note_if_any(fig, data, has_e1 or has_e2, bottom_margin=0.22 if len(conds) > 4 else 0.17)
        return fig

    items = data.get("per_channel") or []
    if not items:
        return _render_empty(title, include_title, "No complexity data available")

    chs = [str(it.get("channel", "")) for it in items]
    lzc = np.array([_finite_float_or_nan(it.get("lzc")) for it in items], dtype=float)
    spec_en = np.array([_finite_float_or_nan(it.get("spectral_entropy")) for it in items], dtype=float)
    lzc_err = np.array([_finite_err_or_zero(it.get("lzc_err")) for it in items], dtype=float)
    spec_err = np.array([_finite_err_or_zero(it.get("spectral_entropy_err")) for it in items], dtype=float)
    m1 = np.isfinite(lzc)
    m2 = np.isfinite(spec_en)
    if not np.any(m1) and not np.any(m2):
        return _render_empty(title, include_title, "No valid complexity data available")
    x = np.arange(len(chs), dtype=float)
    w = 0.36

    fig = _new_figure((max(6.2, 0.55 * len(chs) + 1.8), 4.2))
    ax = fig.add_subplot(111)
    _apply_apa_style(ax, hgrid=True)

    has_e1 = bool(np.any(m1 & (lzc_err > 0)))
    has_e2 = bool(np.any(m2 & (spec_err > 0)))
    if np.any(m1):
        ax.bar(
            x[m1] - w / 2, lzc[m1], yerr=lzc_err[m1] if has_e1 else None,
            capsize=2.5, width=w, color="#0072B2", edgecolor="#000000", linewidth=0.6,
            label="LZC (Normalized)", zorder=3,
        )
    if np.any(m2):
        ax.bar(
            x[m2] + w / 2, spec_en[m2], yerr=spec_err[m2] if has_e2 else None,
            capsize=2.5, width=w, color="#009E73", edgecolor="#000000", linewidth=0.6,
            hatch="//", label="Spectral Entropy", zorder=3,
        )

    ax.set_xticks(x)
    ax.set_xticklabels(chs, rotation=35 if len(chs) > 8 else 0, ha="right" if len(chs) > 8 else "center")
    tops = list((lzc[m1] + lzc_err[m1]).tolist()) + list((spec_en[m2] + spec_err[m2]).tolist()) + [0.8]
    ax.set_ylim(0.0, min(1.18, max(1.02, max(tops) * 1.12)))
    ax.set_xlabel("EEG Channel")
    ax.set_ylabel("Normalized Index (0–1)")
    handles, labels = ax.get_legend_handles_labels()
    _place_top_legend_and_title(fig, ax, handles, labels, include_title, title, max_cols=2)
    _add_err_note_if_any(fig, data, has_e1 or has_e2, bottom_margin=0.22 if len(chs) > 8 else 0.17)
    return fig


def _render_diverging_bar(data: dict[str, Any], include_title: bool, title: str) -> Figure:
    """Render a symmetric zero-centered horizontal bar chart for hemispheric or AP asymmetry indices."""
    items = [
        it for it in (data.get("items") or [])
        if math.isfinite(_finite_float_or_nan(it.get("value")))
    ]
    if not items:
        return _render_empty(title, include_title, "No gradient values available")

    labels = [str(it.get("label", "")) for it in items]
    vals = [float(it["value"]) for it in items]
    errs = [_finite_err_or_zero(it.get("err")) for it in items]
    y = np.arange(len(labels))
    colors = ["#009E73" if v >= 0 else "#0072B2" for v in vals]

    fig = _new_figure((6.4, max(3.2, 1.4 + 0.42 * len(labels))))
    ax = fig.add_subplot(111)
    _apply_apa_style(ax, vgrid=True)

    has_err = any(e > 0 for e in errs)
    ax.axvline(0.0, color="#000000", linewidth=1.0, zorder=2)
    ax.barh(
        y,
        vals,
        xerr=errs if has_err else None,
        capsize=3,
        height=0.58,
        color=colors,
        edgecolor="#000000",
        linewidth=0.6,
        zorder=3,
    )
    ax.set_yticks(y)
    ax.set_yticklabels(labels)
    ax.invert_yaxis()
    max_abs = max(0.05, max(abs(v) + abs(e) for v, e in zip(vals, errs)) * 1.2)
    ax.set_xlim(-max_abs, max_abs)
    ax.set_xlabel(str(data.get("x_label") or "Log Power Index"))
    ax.set_ylabel(str(data.get("y_label") or "Pair / Region"))
    _maybe_title(fig, ax, include_title, title)
    _add_err_note_if_any(fig, data, has_err, bottom_margin=0.19)
    return fig


def _render_wpli_matrix(data: dict[str, Any], include_title: bool, title: str) -> Figure:
    """Render single-panel or multi-panel debiased squared wPLI connectivity matrices in [0, 1]."""
    panels = data.get("panels")
    if isinstance(panels, list) and panels:
        valid_panels = [p for p in panels if (p.get("channels") or []) and np.asarray(p.get("matrix") or []).ndim == 2]
        if not valid_panels:
            return _render_empty(title, include_title, "No dwPLI² matrix available")
        n_p = len(valid_panels)
        n_ch = len(valid_panels[0]["channels"])
        fig_w = max(5.2 * n_p, (0.34 * n_ch + 2.2) * n_p)
        fig_h = max(4.6, 0.34 * n_ch + 1.9)
        fig = _new_figure((fig_w, fig_h))
        axes = fig.subplots(1, n_p, squeeze=False)[0]
        for pi, p in enumerate(valid_panels):
            ax = axes[pi]
            chs = p["channels"]
            mat = np.asarray(p["matrix"], dtype=float)
            n = len(chs)
            is_diff = bool(p.get("diverging"))
            cmap = "RdBu_r" if is_diff else str(p.get("cmap") or "cividis")
            if is_diff:
                m_abs = float(p.get("vmax") or (np.nanmax(np.abs(mat)) if np.any(np.isfinite(mat)) else 0.1))
                m_abs = max(0.02, m_abs)
                vmin, vmax = -m_abs, m_abs
            else:
                vmin = float(p.get("vmin", 0.0))
                vmax = max(0.05, float(p.get("vmax") or (np.nanmax(mat) if np.any(np.isfinite(mat)) else 1.0)))
            ax.set_facecolor("#FFFFFF")
            im = ax.imshow(mat, cmap=cmap, vmin=vmin, vmax=vmax, aspect="equal")
            ax.set_xticks(np.arange(n))
            ax.set_yticks(np.arange(n))
            ax.set_xticklabels(chs, rotation=45, ha="right", fontsize=8.5)
            ax.set_yticklabels(chs if pi == 0 else [], fontsize=8.5)
            for sp in ax.spines.values():
                sp.set_color("#000000")
                sp.set_linewidth(1.0)
            ax.tick_params(axis="both", direction="out", length=3.5, width=0.9, colors="#000000")
            p_title = str(p.get("label") or "").strip()
            if p_title:
                ax.set_title(p_title, fontsize=10.5, fontweight="bold", color="#000000", pad=8)
            cbar = fig.colorbar(im, ax=ax, fraction=0.046, pad=0.04, shrink=0.82)
            cbar.outline.set_edgecolor("#000000")
            cbar.outline.set_linewidth(0.85)
            cbar.ax.tick_params(direction="out", colors="#000000", labelsize=8.5)
            band = _title_case_band_name(str(p.get("band") or data.get("band") or ""))
            cbar_lbl = str(p.get("cbar_label") or (f"Δ {band} dwPLI²" if is_diff else (f"{band} dwPLI²" if band else "dwPLI²")))
            cbar.set_label(cbar_lbl, fontsize=9.2)
        fig.subplots_adjust(wspace=0.28)
        _maybe_title(fig, None, include_title, title, y=0.98)
        return fig

    chs = data.get("channels") or []
    mat = np.asarray(data.get("matrix") or [], dtype=float)
    if not chs or mat.ndim != 2 or mat.shape[0] == 0:
        return _render_empty(title, include_title, "No dwPLI² matrix available")

    n = len(chs)
    fig = _new_figure((max(5.4, 0.42 * n + 2.0), max(4.8, 0.40 * n + 1.6)))
    ax = fig.add_subplot(111)
    ax.set_facecolor("#FFFFFF")
    is_diff = bool(data.get("diverging"))
    if is_diff:
        m_abs = max(0.02, float(data.get("vmax") or (np.nanmax(np.abs(mat)) if np.any(np.isfinite(mat)) else 0.1)))
        vmin, vmax = -m_abs, m_abs
        cmap_name = "RdBu_r"
    else:
        vmin = float(data.get("vmin", 0.0))
        vmax = max(0.1, float(data.get("vmax") or (np.nanmax(mat) if np.any(np.isfinite(mat)) else 1.0)))
        cmap_name = str(data.get("cmap") or "cividis")

    im = ax.imshow(mat, cmap=cmap_name, vmin=vmin, vmax=vmax, aspect="equal")
    ax.set_xticks(np.arange(n))
    ax.set_yticks(np.arange(n))
    ax.set_xticklabels(chs, rotation=45, ha="right", fontsize=9.0)
    ax.set_yticklabels(chs, fontsize=9.0)
    for sp in ax.spines.values():
        sp.set_color("#000000")
        sp.set_linewidth(1.0)
    ax.tick_params(axis="both", direction="out", length=3.5, width=0.9, colors="#000000")

    cbar = fig.colorbar(im, ax=ax, fraction=0.046, pad=0.04)
    cbar.outline.set_edgecolor("#000000")
    cbar.outline.set_linewidth(0.9)
    cbar.ax.tick_params(direction="out", colors="#000000", labelsize=9.0)
    band = _title_case_band_name(str(data.get("band") or ""))
    default_cbar = f"Δ {band} dwPLI²" if is_diff else (f"{band} dwPLI²" if band else "Debiased Squared wPLI (dwPLI²)")
    cbar.set_label(str(data.get("cbar_label") or default_cbar), fontsize=10.0)
    _maybe_title(fig, ax, include_title, title)
    return fig


def _render_topomap_grid(data: dict[str, Any], include_title: bool, title: str) -> Figure:
    """Render a row-by-band scalp topography grid decoded from uint8 base64 payloads inside the head mask."""
    rows = data.get("rows") or []
    geom = data.get("geometry") or {}
    if not rows or not geom:
        return _render_empty(title, include_title, "No topomap data available")

    first_valid = next((r for r in rows if r.get("bands")), None)
    if not first_valid:
        return _render_empty(title, include_title, "No clean topomap epochs available")

    n_rows = len(rows)
    col_titles = [_title_case_band_name(str(b.get("name") or "")) for b in first_valid["bands"]]
    n_cols = len(col_titles)
    res = int(geom.get("res") or 64)
    default_cmap = str(data.get("cmap") or "viridis")
    default_unit = str(data.get("unit") or "")

    fig = _new_figure((max(4.5, 2.35 * n_cols), max(2.9, 2.35 * n_rows + 0.45)))
    axes = fig.subplots(n_rows, n_cols, squeeze=False)

    head_pts = np.asarray(geom.get("head") or [], dtype=float)
    sensors = geom.get("sensors") or []

    for ri, row in enumerate(rows):
        row_bands = row.get("bands") or []
        row_cmap = str(row.get("cmap") or default_cmap)
        row_unit = str(row.get("unit") if row.get("unit") is not None else default_unit)
        for ci in range(n_cols):
            ax = axes[ri, ci]
            ax.set_facecolor("#FFFFFF")
            ax.set_xticks([])
            ax.set_yticks([])
            for sp in ax.spines.values():
                sp.set_visible(False)

            if ri == 0 and ci < len(col_titles) and col_titles[ci]:
                ax.set_title(col_titles[ci], fontsize=10.5, fontweight="bold", color="#000000", pad=6)
            if ci == 0 and row.get("label"):
                ax.set_ylabel(str(row["label"]), fontsize=9.2, fontweight="bold", color="#000000", labelpad=8)

            if ci >= len(row_bands) or not row_bands[ci] or not row_bands[ci].get("grid_u8_b64"):
                if len(row_bands) == 0:
                    if ci == n_cols // 2:
                        ax.text(
                            0.5,
                            0.5,
                            row.get("empty_msg") or "No clean epochs",
                            transform=ax.transAxes,
                            ha="center",
                            va="center",
                            fontsize=8.8,
                            color="#64748B",
                            style="italic",
                            clip_on=False,
                        )
                else:
                    ax.text(
                        0.5,
                        0.5,
                        row.get("empty_msg") or "No clean epochs",
                        transform=ax.transAxes,
                        ha="center",
                        va="center",
                        fontsize=8.5,
                        color="#64748B",
                    )
                continue

            b = row_bands[ci]
            u8 = np.frombuffer(base64.b64decode(b["grid_u8_b64"]), dtype=np.uint8).reshape((res, res))
            vmin = float(b.get("vmin", 0.0))
            vmax = float(b.get("vmax", 1.0))
            vals_grid = vmin + (u8.astype(float) / 255.0) * max(1e-9, vmax - vmin)

            cell_cmap = str(b.get("cmap") or row_cmap)
            # Invert y extent to align origin='upper' raster grids with normalized 2D montage coordinates
            im = ax.imshow(
                vals_grid,
                cmap=cell_cmap,
                vmin=vmin,
                vmax=vmax,
                extent=(0.0, 1.0, 1.0, 0.0),
                interpolation="bicubic",
                origin="upper",
                zorder=1,
            )

            clip_patch = None
            if head_pts.size >= 6:
                clip_path = MplPath(head_pts)
                clip_patch = PathPatch(clip_path, transform=ax.transData, facecolor="none", edgecolor="none")
                ax.add_patch(clip_patch)
                im.set_clip_path(clip_patch)

            xs_c = np.linspace(0.0, 1.0, res)
            ys_c = np.linspace(0.0, 1.0, res)
            cs = ax.contour(xs_c, ys_c, vals_grid, levels=5, colors="#1E293B", linewidths=0.45, alpha=0.55, zorder=2)
            if clip_patch is not None:
                # Matplotlib 3.8+ clips QuadContourSet directly; older releases require iterating collections
                if hasattr(cs, "set_clip_path"):
                    cs.set_clip_path(clip_patch)
                else:
                    for coll in getattr(cs, "collections", []):
                        coll.set_clip_path(clip_patch)

            for part_key in ("head", "nose", "ear_left", "ear_right"):
                pts = np.asarray(geom.get(part_key) or [], dtype=float)
                if pts.size >= 4:
                    ax.plot(pts[:, 0], pts[:, 1], color="#000000", linewidth=1.1, zorder=4)

            if sensors:
                sx = [float(s["x"]) for s in sensors]
                sy = [float(s["y"]) for s in sensors]
                ax.scatter(sx, sy, s=9, color="#000000", zorder=5)

            ax.set_xlim(-0.04, 1.04)
            # Match inverted raster y-extent above while leaving 4% margin for ear/nose outlines
            ax.set_ylim(1.04, -0.04)
            ax.set_aspect("equal")

            cbar = fig.colorbar(im, ax=ax, fraction=0.046, pad=0.04, shrink=0.78)
            cbar.outline.set_edgecolor("#000000")
            cbar.outline.set_linewidth(0.8)
            cbar.ax.tick_params(direction="out", labelsize=8.0, colors="#000000")
            if ci == n_cols - 1 and row_unit:
                cbar.set_label(row_unit, fontsize=8.5)

    fig.subplots_adjust(wspace=0.35, hspace=0.28)
    _maybe_title(fig, None, include_title, title, y=0.98)
    return fig


def _configure_spectrogram_xaxis(ax: Any, t0: float, t1: float) -> None:
    """Snap near-integer left edge (e.g., -9.98 -> -10) and guarantee clean -10..0 ticks."""
    x_left = round(t0) if (t0 < 0 and abs(t0 - round(t0)) < 0.18) else t0
    x_right = 0.0 if abs(t1) < 0.1 else t1
    ax.set_xlim(x_left, x_right)
    span = abs(x_right - x_left)
    if span >= 8.0 and abs(x_left - round(x_left)) < 1e-6:
        step = 2 if span <= 12.5 else (5 if span >= 18 else 2)
        start_int = int(round(x_left))
        ticks = list(range(start_int, 1, step))
        if 0 not in ticks:
            ticks.append(0)
        ax.set_xticks(ticks)


def _render_single_spectrogram_ax(
    fig: Figure,
    ax: Any,
    panel: dict[str, Any],
    *,
    default_cmap: str,
    default_cbar_label: str,
) -> None:
    """Decode and render one STFT spectrogram panel (Hz vs relative min) onto ``ax`` with artifact hatches."""
    n_f = int(panel.get("n_freq") or 0)
    n_t = int(panel.get("n_time") or 0)
    b64 = panel.get("matrix_u8_b64") or ""
    if n_f <= 0 or n_t <= 0 or not b64:
        _apply_apa_style(ax)
        ax.text(0.5, 0.5, "No spectrogram data", transform=ax.transAxes, ha="center", va="center", color="#475569")
        return

    u8 = np.frombuffer(base64.b64decode(b64), dtype=np.uint8).reshape((n_f, n_t))
    vmin = float(panel.get("vmin", -20.0))
    vmax = float(panel.get("vmax", 20.0))
    db_mat = vmin + (u8.astype(float) / 255.0) * max(1e-9, vmax - vmin)

    t0 = float(panel.get("t_min", -10.0))
    t1 = float(panel.get("t_max", 0.0))
    f0 = float(panel.get("f_min", 0.5))
    f1 = float(panel.get("f_max", 25.0))
    cmap_name = str(panel.get("cmap") or default_cmap)

    _apply_apa_style(ax)
    im = ax.imshow(
        db_mat,
        cmap=cmap_name,
        vmin=vmin,
        vmax=vmax,
        extent=(t0, t1, f0, f1),
        origin="lower",
        aspect="auto",
        interpolation="bilinear",
        zorder=1,
    )

    for r0, r1 in panel.get("rejected_intervals") or []:
        ax.axvspan(float(r0), float(r1), facecolor="none", edgecolor="#000000", alpha=0.55, hatch="///", linewidth=0.5, zorder=2)

    _configure_spectrogram_xaxis(ax, t0, t1)
    ax.set_ylim(f0, f1)
    _draw_markers_vlines(ax, panel.get("events") or [], x_key="time_min", reserve_top_headroom=False)

    ax.set_xlabel("Time Relative to Awakening (min)")
    ax.set_ylabel("Frequency (Hz)")

    cbar = fig.colorbar(im, ax=ax, fraction=0.04, pad=0.03)
    cbar.outline.set_edgecolor("#000000")
    cbar.outline.set_linewidth(0.9)
    cbar.ax.tick_params(direction="out", colors="#000000", labelsize=9.0)
    cbar.set_label(str(panel.get("cbar_label") or default_cbar_label), fontsize=9.8)


def _render_spectrogram(data: dict[str, Any], include_title: bool, title: str) -> Figure:
    """Render stacked condition/contrast STFT spectrograms or a single-awakening spectrogram."""
    panels = data.get("panels")
    if isinstance(panels, list) and panels:
        valid_panels = [p for p in panels if int(p.get("n_freq") or 0) > 0 and int(p.get("n_time") or 0) > 0 and p.get("matrix_u8_b64")]
        if not valid_panels:
            return _render_empty(title, include_title, "No spectrogram data available")
        n_p = len(valid_panels)
        fig = _new_figure((7.4, 3.35 * n_p + 0.35))
        axes = fig.subplots(n_p, 1, squeeze=False)[:, 0]
        for pi, p in enumerate(valid_panels):
            ax = axes[pi]
            is_diff = bool(p.get("is_diff"))
            d_cmap = "RdBu_r" if is_diff else str(data.get("cmap") or "RdBu_r")
            d_lbl = "Δ Power Spectral Density (dB)" if is_diff else "Power Spectral Density (dB re 1 µV²/Hz)"
            _render_single_spectrogram_ax(fig, ax, p, default_cmap=d_cmap, default_cbar_label=d_lbl)
            p_lbl = str(p.get("label") or "").strip()
            if p_lbl:
                ax.set_title(p_lbl, fontsize=10.2, fontweight="bold", color="#000000", pad=8)
            if pi < n_p - 1:
                ax.set_xlabel("")
        fig.subplots_adjust(hspace=0.38)
        _maybe_title(fig, None, include_title, title, y=0.99)
        return fig

    n_f = int(data.get("n_freq") or 0)
    n_t = int(data.get("n_time") or 0)
    b64 = data.get("matrix_u8_b64") or ""
    if n_f <= 0 or n_t <= 0 or not b64:
        return _render_empty(title, include_title, "No spectrogram data available")

    fig = _new_figure((7.6, 4.1))
    ax = fig.add_subplot(111)
    is_diff = bool(data.get("is_diff"))
    d_lbl = "Δ Power Spectral Density (dB)" if is_diff else "Power Spectral Density (dB re 1 µV²/Hz)"
    _render_single_spectrogram_ax(
        fig,
        ax,
        data,
        default_cmap=str(data.get("cmap") or "RdBu_r"),
        default_cbar_label=str(data.get("cbar_label") or d_lbl),
    )
    _maybe_title(fig, ax, include_title, title)
    return fig


def _render_phys_trace(data: dict[str, Any], include_title: bool, title: str, *, default_ylabel: str, color: str) -> Figure:
    """Render single or multi-condition autonomic time-course lines (ECG, EMG, or respiration)."""
    series_list = data.get("series")
    dur = max(0.25, float(data.get("total_dur_min") or 10.0))

    if isinstance(series_list, list) and series_list:
        valid_s = [s for s in series_list if len(s.get("times_min") or []) > 0 and np.any(np.isfinite(np.array([float(v) if v is not None else np.nan for v in (s.get("values") or [])], dtype=float)))]
        if not valid_s:
            return _render_empty(title, include_title, "No physiological trace available")
        fig = _new_figure((6.8, 3.9))
        ax = fig.add_subplot(111)
        _apply_apa_style(ax)
        err_label = str(data.get("err_label") or "")
        for si, s in enumerate(valid_s):
            t_arr = np.asarray(s.get("times_min") or [], dtype=float)
            v_arr = np.array([float(v) if v is not None else np.nan for v in (s.get("values") or [])], dtype=float)
            e_raw = s.get("err") or []
            e_arr = np.array([float(v) if v is not None else 0.0 for v in e_raw], dtype=float) if len(e_raw) == len(v_arr) else None
            col = APA_COLORS[si % len(APA_COLORS)]
            ls = APA_LINESTYLES[si % len(APA_LINESTYLES)]
            lbl = str(s.get("label") or f"Condition {si + 1}")
            if e_arr is not None and err_label:
                lbl = f"{lbl} ({err_label})"
            if e_arr is not None and np.any(np.isfinite(e_arr) & (e_arr > 0)):
                m = np.isfinite(t_arr) & np.isfinite(v_arr) & np.isfinite(e_arr)
                if np.any(m):
                    ax.fill_between(
                        t_arr,
                        v_arr - e_arr,
                        v_arr + e_arr,
                        where=m,
                        interpolate=False,
                        color=col,
                        alpha=0.16,
                        zorder=2,
                    )
            ax.plot(t_arr, v_arr, color=col, linestyle=ls, linewidth=1.7, label=lbl, zorder=3 + si)

        ax.set_xlim(-dur, 0.0)
        ax.set_xlabel("Time Relative to Awakening (min)")
        ax.set_ylabel(str(data.get("y_label") or default_ylabel))
        _draw_markers_vlines(ax, data.get("markers") or [], reserve_top_headroom=True)
        handles, labels = ax.get_legend_handles_labels()
        _place_top_legend_and_title(fig, ax, handles, labels, include_title, title, max_cols=2)
        return fig

    t_arr = np.asarray(data.get("times_min") or [], dtype=float)
    raw_vals = data.get("values") or []
    v_arr = np.array([float(v) if v is not None else np.nan for v in raw_vals], dtype=float)
    if t_arr.size == 0 or not np.any(np.isfinite(v_arr)):
        return _render_empty(title, include_title, "No physiological trace available")

    e_raw = data.get("err") or []
    e_arr = np.array([float(v) if v is not None else 0.0 for v in e_raw], dtype=float) if len(e_raw) == len(v_arr) else None
    fig = _new_figure((6.6, 3.8))
    ax = fig.add_subplot(111)
    _apply_apa_style(ax)

    if e_arr is not None and np.any(np.isfinite(e_arr) & (e_arr > 0)):
        m = np.isfinite(t_arr) & np.isfinite(v_arr) & np.isfinite(e_arr)
        if np.any(m):
            ax.fill_between(
                t_arr,
                v_arr - e_arr,
                v_arr + e_arr,
                where=m,
                interpolate=False,
                color=color,
                alpha=0.16,
                zorder=2,
            )

    lbl = str(data.get("label") or default_ylabel)
    ax.plot(t_arr, v_arr, color=color, linewidth=1.7, zorder=3, label=lbl)
    ax.set_xlim(-dur, 0.0)
    ax.set_xlabel("Time Relative to Awakening (min)")
    ax.set_ylabel(str(data.get("y_label") or default_ylabel))
    _draw_markers_vlines(ax, data.get("markers") or [], reserve_top_headroom=True)

    handles, labels = ax.get_legend_handles_labels()
    _place_top_legend_and_title(fig, ax, handles, labels, include_title, title, max_cols=2)
    return fig


def _render_group_biomarker(data: dict[str, Any], include_title: bool, title: str) -> Figure:
    """Render APA 7th condition bar/mean plot with deterministic participant dots and optional paired lines."""
    conds = data.get("conditions") or []
    if not conds:
        return _render_empty(title, include_title, "No biomarker group data available")

    n_c = len(conds)
    fig = _new_figure((max(5.8, 1.55 * n_c + 2.2), 4.4))
    ax = fig.add_subplot(111)
    _apply_apa_style(ax, hgrid=True)

    xs = np.arange(n_c, dtype=float)
    means = np.array([_finite_float_or_nan(c.get("mean")) for c in conds], dtype=float)
    errs = np.array([_finite_err_or_zero(c.get("err")) for c in conds], dtype=float)
    fin_bar = np.isfinite(means)
    colors = [APA_COLORS[i % len(APA_COLORS)] for i in range(n_c)]
    has_err = bool(np.any(fin_bar & (errs > 0)))

    if np.any(fin_bar):
        ax.bar(
            xs[fin_bar],
            means[fin_bar],
            width=0.52,
            color=[colors[i] for i in np.flatnonzero(fin_bar)],
            alpha=0.28,
            edgecolor=[colors[i] for i in np.flatnonzero(fin_bar)],
            linewidth=1.3,
            zorder=2,
        )
        if has_err:
            ax.errorbar(
                xs[fin_bar],
                means[fin_bar],
                yerr=errs[fin_bar],
                fmt="none",
                ecolor="#000000",
                elinewidth=1.4,
                capsize=5,
                capthick=1.2,
                zorder=5,
            )

    # Compute deterministic jitter positions per participant per condition
    dot_coords: dict[tuple[int, str], tuple[float, float]] = {}
    for ci, c in enumerate(conds):
        pts = c.get("points") or []
        n_pts = len(pts)
        for pi, pt in enumerate(pts):
            val = pt.get("value")
            if val is None or not math.isfinite(float(val)):
                continue
            # Deterministic index fan keeps jitter reproducible across PNG/SVG exports and paired links
            jitter = ((pi - (n_pts - 1) / 2.0) / max(1, n_pts)) * 0.24 if n_pts > 1 else 0.0
            px = float(ci) + jitter
            py = float(val)
            dot_coords[(ci, str(pt.get("participant", pi)))] = (px, py)

    # Subtle paired connecting lines when enabled and the same participant appears in multiple conditions
    if data.get("show_paired", True):
        for link in data.get("paired_links") or []:
            subj = str(link.get("participant") or "")
            pts_xy = [dot_coords.get((ci, subj)) for ci in range(n_c) if (ci, subj) in dot_coords]
            if len(pts_xy) >= 2:
                ax.plot(
                    [p[0] for p in pts_xy],
                    [p[1] for p in pts_xy],
                    color="#94A3B8",
                    linewidth=0.85,
                    alpha=0.45,
                    zorder=3,
                )

    for ci, c in enumerate(conds):
        col = colors[ci]
        pts = c.get("points") or []
        xs_c: list[float] = []
        ys_c: list[float] = []
        for pi, pt in enumerate(pts):
            xy = dot_coords.get((ci, str(pt.get("participant", pi))))
            if xy is not None:
                xs_c.append(xy[0])
                ys_c.append(xy[1])
        if xs_c:
            ax.scatter(
                xs_c,
                ys_c,
                s=30,
                color=col,
                edgecolors="#FFFFFF",
                linewidths=0.7,
                alpha=0.92,
                zorder=4,
            )

    within_subj = bool(data.get("within_subject"))
    tick_labels = []
    for c in conds:
        lbl = str(c.get("label") or "")
        np_c = int(c.get("n_participants") or 0)
        na_c = int(c.get("n_awakenings") or 0)
        if within_subj:
            tick_labels.append(f"{lbl}\n(n = {na_c} aw)" if na_c > 0 else lbl)
        elif np_c > 0:
            tick_labels.append(f"{lbl}\n(n = {np_c} subj, {na_c} aw)")
        elif na_c > 0:
            tick_labels.append(f"{lbl}\n(n = {na_c} aw)")
        else:
            tick_labels.append(lbl)

    ax.set_xticks(xs)
    ax.set_xticklabels(tick_labels, fontsize=9.2)
    ax.set_ylabel(str(data.get("y_label") or "Biomarker Value"))
    ax.set_xlabel(str(data.get("x_label") or "Condition"))
    if data.get("zero_line"):
        ax.axhline(0.0, color="#64748B", linestyle="--", linewidth=0.9, zorder=1)

    _maybe_title(fig, ax, include_title, title, pad=14.0)
    _add_err_note_if_any(fig, data, has_err, bottom_margin=0.20)
    return fig


def render_apa_figure(
    kind: str,
    data: dict[str, Any],
    fmt: str = "png",
    include_title: bool = False,
    title: str = "",
) -> tuple[bytes, str]:
    """Render any publication Onera figure in APA 7th style and return ``(bytes, mime_type)``.

    Args:
        kind: Plot discriminator (``hypno``, ``spectral_psd``, ``group_psd``, ``traj_bands``,
            ``comp_traj``, ``group_trajectory``, ``traj_ratios``, ``micro_timeline``,
            ``coupling_polar``, ``rem_raster``, ``comp_bar``, ``asym_pairs``, ``asym_ap``,
            ``wpli_matrix``, ``group_wpli``, ``whole_topo``, ``dyn_topo``, ``group_topomap``,
            ``spectrogram``, ``group_spectrogram``, ``group_biomarker``, ``phys_ecg``,
            ``phys_emg``, ``phys_resp``).
        data: Precomputed JSON plot payload produced by the backend or group engine.
        fmt: ``"png"`` (300 DPI) or ``"svg"``.
        include_title: Whether to embed a figure or axes title.
        title: Optional title text used when ``include_title`` is True.

    Raises:
        ValueError: If ``kind`` is not a supported figure type.
    """
    k = str(kind or "").strip().lower()
    d = data or {}

    with _MPL_RENDER_LOCK, matplotlib.rc_context(_RC_PARAMS):
        if k == "hypno":
            fig = _render_hypno(d, include_title, title)
        elif k in ("spectral_psd", "group_psd"):
            fig = _render_spectral_psd(d, include_title, title)
        elif k in ("traj_bands", "comp_traj", "group_trajectory"):
            fig = _render_trajectory(d, include_title, title, force_dual=False)
        elif k == "traj_ratios":
            fig = _render_trajectory(d, include_title, title, force_dual=True)
        elif k == "micro_timeline":
            fig = _render_micro_timeline(d, include_title, title)
        elif k == "coupling_polar":
            fig = _render_coupling_polar(d, include_title, title)
        elif k == "rem_raster":
            fig = _render_rem_raster(d, include_title, title)
        elif k == "comp_bar":
            fig = _render_comp_bar(d, include_title, title)
        elif k in ("asym_pairs", "asym_ap"):
            fig = _render_diverging_bar(d, include_title, title)
        elif k in ("wpli_matrix", "group_wpli"):
            fig = _render_wpli_matrix(d, include_title, title)
        elif k in ("whole_topo", "dyn_topo", "group_topomap"):
            fig = _render_topomap_grid(d, include_title, title)
        elif k in ("spectrogram", "group_spectrogram"):
            fig = _render_spectrogram(d, include_title, title)
        elif k == "group_biomarker":
            fig = _render_group_biomarker(d, include_title, title)
        elif k == "phys_ecg":
            fig = _render_phys_trace(d, include_title, title, default_ylabel="Heart Rate (BPM)", color="#D55E00")
        elif k == "phys_emg":
            fig = _render_phys_trace(d, include_title, title, default_ylabel="Chin EMG RMS (µV)", color="#0072B2")
        elif k == "phys_resp":
            fig = _render_phys_trace(d, include_title, title, default_ylabel="Breathing Rate (breaths/min)", color="#009E73")
        else:
            raise ValueError(f"Unsupported APA figure kind: {kind}")

        return _export_figure_bytes(fig, fmt)
