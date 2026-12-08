"""Thread-safe hypnogram image renderer for Onera SleepScorer (Themed PNG & APA 7th PNG/SVG).

All figures are rendered via matplotlib.figure.Figure + FigureCanvasAgg / FigureCanvasSVG
(never matplotlib.pyplot) with strict clean-hypnogram rendering: no review dots,
epoch numbers, focus rings, confidence shading, or consensus markers.
"""

from __future__ import annotations

import io
import math
import re
import threading
from pathlib import Path
from typing import Any

import matplotlib
from matplotlib.backends.backend_agg import FigureCanvasAgg
from matplotlib.backends.backend_svg import FigureCanvasSVG
from matplotlib.figure import Figure
from matplotlib.lines import Line2D

from onera_common.eeg_shared import parse_stage_and_ma

# Serialize Figure rendering because rc_context mutates process-global rcParams and Agg/SVG internals.
_MPL_RENDER_LOCK = threading.Lock()

_THEME_PALETTES: dict[str, dict[str, Any]] = {
    "apa": {
        "bg": "#FFFFFF",
        "axes_bg": "#FFFFFF",
        "spine": "#000000",
        "spine_lw": 1.0,
        "tick": "#000000",
        "text": "#000000",
        "subtext": "#000000",
        "title": "#000000",
        "grid": None,
        "trace": "#111827",
        "trace_lw": 1.4,
        "rem": "#D55E00",
        "rem_lw": 2.8,
        "art": "#6B7280",
        "ev_lights_style": ("#009E73", "--", "v"),
        "ev_styles": [
            ("#0072B2", "-.", "D"),
            ("#D55E00", ":", "v"),
            ("#CC79A7", (0, (4, 1.5, 1, 1.5, 1, 1.5)), "D"),
            ("#475569", (0, (6, 2)), "v"),
            ("#009E73", (0, (1.5, 1.5)), "D"),
            ("#56B4E9", "--", "v"),
        ],
        "ma": "#1E293B",
        "empty_fg": "#475569",
    },
    "light": {
        "bg": "#FFFFFF",
        "axes_bg": "#FFFFFF",
        "spine": "#94A3B8",
        "spine_lw": 0.9,
        "tick": "#475569",
        "text": "#2C3440",
        "subtext": "#5E6775",
        "title": "#1E242C",
        "grid": "#E2E7EE",
        "trace": "#36516D",
        "trace_lw": 1.5,
        "rem": "#D55E00",
        "rem_lw": 2.9,
        "art": "#C8646C",
        "ev_lights_style": ("#3D9964", "--", "v"),
        "ev_styles": [
            ("#2B78C5", "-.", "D"),
            ("#C85A64", ":", "v"),
            ("#0F766E", (0, (4, 1.5, 1, 1.5, 1, 1.5)), "D"),
            ("#5B6B7F", (0, (6, 2)), "v"),
            ("#3D9964", (0, (1.5, 1.5)), "D"),
            ("#C96A2B", "--", "v"),
        ],
        "ma": "#0F766E",
        "empty_fg": "#5E6775",
    },
    "night": {
        "bg": "#0F1520",
        "axes_bg": "#0F1520",
        "spine": "#3D4F6B",
        "spine_lw": 0.9,
        "tick": "#758398",
        "text": "#A3B0C2",
        "subtext": "#8C9CB2",
        "title": "#E8EDF5",
        "grid": "#1E2A3D",
        "trace": "#9DB9D9",
        "trace_lw": 1.5,
        "rem": "#E88D55",
        "rem_lw": 2.9,
        "art": "#C96873",
        "ev_lights_style": ("#68B08C", "--", "v"),
        "ev_styles": [
            ("#6EA4DE", "-.", "D"),
            ("#E07A86", ":", "v"),
            ("#38B2A6", (0, (4, 1.5, 1, 1.5, 1, 1.5)), "D"),
            ("#94A3B8", (0, (6, 2)), "v"),
            ("#68B08C", (0, (1.5, 1.5)), "D"),
            ("#E09760", "--", "v"),
        ],
        "ma": "#38B2A6",
        "empty_fg": "#A3B0C2",
    },
    "dark": {
        "bg": "#000000",
        "axes_bg": "#000000",
        "spine": "#2E3440",
        "spine_lw": 0.9,
        "tick": "#6B7280",
        "text": "#B0B7C3",
        "subtext": "#848B96",
        "title": "#D8DEE9",
        "grid": "#181B22",
        "trace": "#CBD5E1",
        "trace_lw": 1.5,
        "rem": "#E0824A",
        "rem_lw": 2.9,
        "art": "#AD6168",
        "ev_lights_style": ("#558F6E", "--", "v"),
        "ev_styles": [
            ("#6A8EB3", "-.", "D"),
            ("#C46D76", ":", "v"),
            ("#38B2A6", (0, (4, 1.5, 1, 1.5, 1, 1.5)), "D"),
            ("#8E99A8", (0, (6, 2)), "v"),
            ("#558F6E", (0, (1.5, 1.5)), "D"),
            ("#C98552", "--", "v"),
        ],
        "ma": "#38B2A6",
        "empty_fg": "#9DA4B0",
    },
}

_BASE_RC: dict[str, Any] = {
    "font.family": "sans-serif",
    "font.sans-serif": ["Arial", "Helvetica", "DejaVu Sans"],
    "font.size": 10.5,
    "axes.titlesize": 11.5,
    "axes.titleweight": "bold",
    "axes.labelsize": 11.0,
    "axes.labelweight": "normal",
    "xtick.labelsize": 10.0,
    "ytick.labelsize": 10.0,
    # Preserve editable <text> nodes in APA 7th SVG exports instead of outlining glyphs as paths.
    "svg.fonttype": "none",
    "pdf.fonttype": 42,
}


def normalize_theme(theme: str | None) -> str:
    """Normalize SleepScorer theme key to ``"light"``, ``"night"``, or ``"dark"`` (fallback ``"light"``)."""
    t = str(theme or "light").strip().lower()
    if t in ("light", "night", "dark"):
        return t
    return "light"


def build_hypnogram_image_filename(
    stem: str,
    *,
    style: str = "theme",
    theme: str = "light",
    fmt: str = "png",
) -> str:
    """Build a filesystem-safe hypnogram export filename from ``stem``.

    Strips directory prefixes and Windows-illegal characters (falling back to
    ``"recording"``). ``style="apa"`` yields ``<stem>_hypnogram_APA7.<png|svg>``;
    non-APA styles always emit ``<stem>_hypnogram_<theme>.png``.
    """
    raw_name = Path(str(stem or "recording").strip() or "recording").name
    clean_stem = "".join(
        ch for ch in raw_name if ch not in ('"', "'", "/", "\\", ":", "*", "?", "<", ">", "|")
    ).strip()
    if not clean_stem:
        clean_stem = "recording"

    norm_style = "apa" if str(style or "theme").strip().lower() == "apa" else "theme"
    if norm_style == "apa":
        ext = "svg" if str(fmt or "png").strip().lower() == "svg" else "png"
        return f"{clean_stem}_hypnogram_APA7.{ext}"
    norm_theme = normalize_theme(theme)
    return f"{clean_stem}_hypnogram_{norm_theme}.png"


def _canon_stage(raw_stage: object) -> str:
    """Normalize a stage token (stripping ``+MA`` and mapping legacy ``N4->S4``) to canonical code or ``"UNS"``."""
    canon, _ = parse_stage_and_ma(raw_stage)
    if canon is not None:
        return canon
    s = re.sub(r"\s*\+\s*MA\s*$", "", str(raw_stage or "").strip(), flags=re.IGNORECASE).strip().upper()
    if s == "N4":
        return "S4"
    return "UNS"


def _resolve_stage_axis(use_rk: bool) -> tuple[dict[str, int], list[int], list[str]]:
    """Return ``(stage_to_y, y_ticks, y_labels)`` bottom-to-top for AASM or R&K (excluding ``ART``/``UNS``)."""
    if use_rk:
        stage_to_y = {"S4": 0, "N3": 1, "N2": 2, "N1": 3, "REM": 4, "W": 5}
        y_ticks = [0, 1, 2, 3, 4, 5]
        y_labels = ["S4", "S3", "S2", "S1", "REM", "W"]
        return stage_to_y, y_ticks, y_labels
    stage_to_y = {"S4": 0, "N3": 0, "N2": 1, "N1": 2, "REM": 3, "W": 4}
    y_ticks = [0, 1, 2, 3, 4]
    y_labels = ["N3", "N2", "N1", "REM", "W"]
    return stage_to_y, y_ticks, y_labels


def _choose_elapsed_ticks(dur_hr: float) -> list[float]:
    """Select clean elapsed-hour X ticks for ``dur_hr`` (h), capped around <= 10 ticks (min ``[0.0]``)."""
    if dur_hr <= 0.5:
        step = 0.1
    else:
        step = 4.0
        for cand in (0.25, 0.5, 1.0, 2.0, 3.0, 4.0):
            if dur_hr / cand <= 10.0:
                step = cand
                break
    ticks: list[float] = []
    k = 0
    while True:
        val = round(k * step, 6)
        if val > dur_hr + 1e-6:
            break
        ticks.append(val)
        k += 1
    return ticks or [0.0]


def _format_elapsed_hr(val: float) -> str:
    """Format elapsed hours ``val`` (h) as ``"0h"``, ``"2h"``, or trimmed decimal ``"1.5h"``."""
    if abs(val) < 1e-9:
        return "0h"
    if abs(val - round(val)) < 1e-6:
        return f"{int(round(val))}h"
    return f"{val:.2f}".rstrip("0").rstrip(".") + "h"


def _format_clock_hm(sec_since_midnight: float) -> str:
    """Format seconds since midnight (modulo 86400 s for overnight wrap) as 24-hour ``HH:MM``."""
    total_sec = int(round(sec_since_midnight)) % 86400
    hh = total_sec // 3600
    mm = (total_sec % 3600) // 60
    return f"{hh:02d}:{mm:02d}"


def _prepare_clean_events(
    events: list[dict[str, Any]] | None,
    dur_hr: float,
    epoch_sec: float,
    *,
    selected_markers: list[str] | None = None,
) -> list[tuple[float, bool, str]]:
    """Filter, convert timestamps to hours, and thin events to keep exports legible.

    Resolves event time in order ``t_sec`` (s) -> ``time_hr`` (h) -> 1-based
    ``x_ep`` (epochs of ``epoch_sec`` s), clamps to ``[0, dur_hr]``, filters by
    ``selected_markers`` (``None`` keeps all, ``[]`` keeps none), and when
    ``>250`` events exist thins dense labels (``>40`` occurrences) while keeping
    all lights/awake markers. Returns sorted ``[(t_hr, is_lights, label)]``.
    """
    if not events:
        return []
    allowed: set[str] | None = None
    if selected_markers is not None:
        allowed = {str(m).strip() for m in selected_markers if str(m).strip()}
        if not allowed:
            return []
    parsed: list[tuple[float, bool, str]] = []
    for ev in events:
        t_hr: float | None = None
        if ev.get("t_sec") is not None:
            try:
                t_hr = float(ev["t_sec"]) / 3600.0
            except (TypeError, ValueError):
                t_hr = None
        elif ev.get("time_hr") is not None:
            try:
                t_hr = float(ev["time_hr"])
            except (TypeError, ValueError):
                t_hr = None
        elif ev.get("x_ep") is not None:
            try:
                t_hr = (float(ev["x_ep"]) - 1.0) * (epoch_sec / 3600.0)
            except (TypeError, ValueError):
                t_hr = None
        if t_hr is None or not math.isfinite(t_hr) or t_hr < 0.0 or t_hr > dur_hr + 1e-6:
            continue
        is_lights = bool(ev.get("is_lights") or ev.get("is_awake"))
        lbl = str(ev.get("desc") or ev.get("dispLabel") or ev.get("label") or "").strip()
        if allowed is not None and lbl not in allowed:
            continue
        parsed.append((min(dur_hr, max(0.0, t_hr)), is_lights, lbl))

    if not parsed:
        return []
    parsed.sort(key=lambda item: item[0])
    if len(parsed) <= 250:
        return parsed

    counts: dict[str, int] = {}
    for _, _, lbl in parsed:
        counts[lbl] = counts.get(lbl, 0) + 1

    kept: list[tuple[float, bool, str]] = []
    last_kept_t: dict[str, float] = {}
    min_gap_hr = max(dur_hr / 60.0, 0.03)
    for t_hr, is_lights, lbl in parsed:
        if is_lights or counts.get(lbl, 0) <= 40:
            kept.append((t_hr, is_lights, lbl))
            continue
        prev_t = last_kept_t.get(lbl, -1e9)
        if (t_hr - prev_t) >= min_gap_hr:
            kept.append((t_hr, is_lights, lbl))
            last_kept_t[lbl] = t_hr
    return kept


def _assign_event_styles(
    events: list[tuple[float, bool, str]],
    palette: dict[str, Any],
) -> tuple[list[str], dict[str, tuple[str, Any, str]]]:
    """Assign distinct ``(color, linestyle, marker)`` per label in first-seen order.

    Reserves ``palette["ev_lights_style"]`` for the first lights/awake label only
    so distinct lights markers stay visually separable.
    """
    unique_labels: list[str] = []
    label_is_lights: dict[str, bool] = {}
    for _, is_lights, lbl in events:
        if lbl not in label_is_lights:
            unique_labels.append(lbl)
            label_is_lights[lbl] = bool(is_lights)
        elif is_lights:
            label_is_lights[lbl] = True

    label_styles: dict[str, tuple[str, Any, str]] = {}
    used_cols: set[str] = set()
    lights_style: tuple[str, Any, str] = palette["ev_lights_style"]

    for lbl in unique_labels:
        if label_is_lights[lbl]:
            label_styles[lbl] = lights_style
            used_cols.add(lights_style[0])
            # Reserve the dedicated lights style for the first lights label so multiple lights markers differ.
            break

    style_cycle: list[tuple[str, Any, str]] = list(palette["ev_styles"])
    cycle_idx = 0
    for lbl in unique_labels:
        if lbl in label_styles:
            continue
        chosen = next((st for st in style_cycle if st[0] not in used_cols), None)
        if chosen is None:
            chosen = style_cycle[cycle_idx % len(style_cycle)]
            cycle_idx += 1
        label_styles[lbl] = chosen
        used_cols.add(chosen[0])
    return unique_labels, label_styles


def _draw_event_markers(
    ax: Any,
    events: list[tuple[float, bool, str]],
    *,
    top_y: int,
    palette: dict[str, Any],
) -> list[Line2D]:
    """Draw color/linestyle vertical lines and top pins (at ``top_y + 0.22``), returning legend handles."""
    if not events:
        return []

    unique_labels, label_styles = _assign_event_styles(events, palette)
    times_by_lbl: dict[str, list[float]] = {lbl: [] for lbl in unique_labels}
    for t_hr, _, lbl in events:
        times_by_lbl[lbl].append(t_hr)

    ev_pin_y = top_y + 0.22
    handles: list[Line2D] = []
    for lbl in unique_labels:
        ts_list = times_by_lbl.get(lbl)
        if not ts_list:
            continue
        col, ls, mk = label_styles[lbl]
        ax.vlines(
            ts_list,
            ymin=-0.36,
            ymax=ev_pin_y,
            colors=col,
            linestyles=ls,
            linewidth=1.0,
            alpha=0.78,
            zorder=2,
        )
        ax.plot(
            ts_list,
            [ev_pin_y] * len(ts_list),
            linestyle="None",
            marker=mk,
            markersize=4.6,
            color=col,
            markeredgecolor=palette["axes_bg"],
            markeredgewidth=0.55,
            zorder=5,
            clip_on=True,
        )
        if lbl:
            handles.append(
                Line2D(
                    [],
                    [],
                    color=col,
                    linestyle=ls,
                    linewidth=1.35,
                    marker=mk,
                    markersize=4.6,
                    markeredgecolor=palette["axes_bg"],
                    markeredgewidth=0.45,
                    label=lbl,
                )
            )
    return handles


def _configure_axes(
    ax: Any,
    *,
    palette: dict[str, Any],
    is_apa: bool,
    y_ticks: list[int],
    y_labels: list[str],
    top_y: int,
    has_events: bool = False,
    has_ma_rail: bool = False,
    dur_hr: float,
    start_time_sec: float | None,
) -> None:
    """Style spines, ticks, optional grid, tiered Y headroom, and elapsed/clock X ticks."""
    ax.set_facecolor(palette["axes_bg"])
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.spines["left"].set_color(palette["spine"])
    ax.spines["left"].set_linewidth(palette["spine_lw"])
    ax.spines["bottom"].set_color(palette["spine"])
    ax.spines["bottom"].set_linewidth(palette["spine_lw"])

    ax.tick_params(
        axis="both",
        which="both",
        direction="out",
        length=4.0,
        width=palette["spine_lw"],
        color=palette["tick"],
        labelcolor=palette["text"],
        top=False,
        right=False,
    )
    ax.grid(False)
    if not is_apa and palette["grid"]:
        ax.yaxis.grid(True, color=palette["grid"], linewidth=0.65, linestyle="-", zorder=0)
        ax.set_axisbelow(True)

    ax.set_yticks(y_ticks)
    ax.set_yticklabels(y_labels)
    # Tiered headroom keeps top event pins (top_y + 0.22) cleanly below the +MA tick rail.
    if has_events and has_ma_rail:
        y_top = top_y + 0.72
    elif has_ma_rail:
        y_top = top_y + 0.56
    elif has_events:
        y_top = top_y + 0.36
    else:
        y_top = top_y + 0.28
    ax.set_ylim(-0.42, y_top)
    ax.set_xlim(0.0, max(0.1, dur_hr))

    ticks = _choose_elapsed_ticks(dur_hr)
    has_clock = start_time_sec is not None and math.isfinite(float(start_time_sec))
    ax.set_xticks(ticks)
    if has_clock:
        assert start_time_sec is not None
        tick_labels = [
            f"{_format_elapsed_hr(t)}\n{_format_clock_hm(float(start_time_sec) + t * 3600.0)}"
            for t in ticks
        ]
        ax.set_xlabel("Elapsed Time (h) / Clock Time (24h)", color=palette["text"], labelpad=6.0)
    else:
        tick_labels = [_format_elapsed_hr(t) for t in ticks]
        ax.set_xlabel("Elapsed Time (h)", color=palette["text"], labelpad=6.0)
    ax.set_xticklabels(tick_labels)
    ax.set_ylabel("Sleep Stage", color=palette["text"], labelpad=6.0)


def _export_bytes(fig: Figure, *, fmt: str, bg: str) -> tuple[bytes, str]:
    """Thread-safely render ``fig`` to 300 DPI PNG or SVG bytes and return ``(bytes, mime_type)``."""
    fmt_norm = "svg" if str(fmt or "png").strip().lower() == "svg" else "png"
    buf = io.BytesIO()
    with _MPL_RENDER_LOCK, matplotlib.rc_context(_BASE_RC):
        if fmt_norm == "svg":
            FigureCanvasSVG(fig)
            fig.savefig(buf, format="svg", facecolor=bg, bbox_inches="tight", pad_inches=0.16)
            return buf.getvalue(), "image/svg+xml"
        FigureCanvasAgg(fig)
        fig.savefig(buf, format="png", dpi=300, facecolor=bg, bbox_inches="tight", pad_inches=0.16)
        return buf.getvalue(), "image/png"


def _render_hypnogram_empty_figure(
    palette: dict[str, Any],
    *,
    is_apa: bool,
    y_ticks: list[int],
    y_labels: list[str],
    top_y: int,
    dur_hr: float,
    start_time_sec: float | None,
    include_title: bool,
    title: str,
    out_fmt: str,
) -> tuple[bytes, str]:
    """Render an 8.6x3.6 in placeholder figure when all epochs are ``UNS``/``ART``; returns ``(bytes, mime)``."""
    fig = Figure(figsize=(8.6, 3.6), facecolor=palette["bg"], dpi=300)
    ax = fig.add_subplot(111)
    _configure_axes(
        ax,
        palette=palette,
        is_apa=is_apa,
        y_ticks=y_ticks,
        y_labels=y_labels,
        top_y=top_y,
        has_events=False,
        has_ma_rail=False,
        dur_hr=max(1.0, dur_hr),
        start_time_sec=start_time_sec,
    )
    ax.text(
        0.5,
        0.5,
        "No scored sleep stage data available",
        transform=ax.transAxes,
        ha="center",
        va="center",
        color=palette["empty_fg"],
        fontsize=11.0,
    )
    if include_title and str(title or "").strip():
        ax.set_title(str(title).strip(), fontsize=11.5, fontweight="bold", color=palette["title"], pad=10.0)
    return _export_bytes(fig, fmt=out_fmt, bg=palette["bg"])


def _compute_stage_runs(
    canon_stages: list[str],
    ep_hr: float,
    stage_to_y: dict[str, int],
    first_valid_y: float,
    highlight_rem: bool,
) -> tuple[list[tuple[list[float], list[float]]], list[tuple[float, float, float]], list[tuple[float, float]]]:
    """Build step runs over ``[idx * ep_hr, (idx + 1) * ep_hr]`` h, breaking on ``UNS`` and bridging ``ART``.

    Returns ``(solid_runs, art_spans, rem_spans)`` where contiguous ``REM``
    epochs are merged into ``(t0_hr, t1_hr)`` spans.
    """
    solid_runs: list[tuple[list[float], list[float]]] = []
    cur_x: list[float] = []
    cur_y: list[float] = []
    art_spans: list[tuple[float, float, float]] = []
    rem_spans: list[tuple[float, float]] = []
    last_y: float | None = None
    in_run = False
    need_lift = False

    def _flush_run() -> None:
        nonlocal cur_x, cur_y
        if cur_x:
            solid_runs.append((cur_x, cur_y))
            cur_x = []
            cur_y = []

    for idx, cs in enumerate(canon_stages):
        t0 = idx * ep_hr
        t1 = (idx + 1) * ep_hr
        if cs == "UNS":
            _flush_run()
            in_run = False
            need_lift = False
            continue
        if cs == "ART":
            _flush_run()
            bridge_y = last_y if last_y is not None else first_valid_y
            art_spans.append((t0, t1, bridge_y))
            last_y = bridge_y
            # Keep in_run=True with need_lift=True so the next scored epoch draws a vertical riser from bridge_y.
            in_run = True
            need_lift = True
            continue

        yv = float(stage_to_y[cs])
        if not in_run or need_lift:
            _flush_run()
            if in_run and need_lift and last_y is not None:
                cur_x = [t0, t0, t1]
                cur_y = [last_y, yv, yv]
            else:
                cur_x = [t0, t1]
                cur_y = [yv, yv]
            in_run = True
            need_lift = False
        else:
            if yv != last_y:
                cur_x.append(t0)
                cur_y.append(yv)
            cur_x.append(t1)
            cur_y.append(yv)
        last_y = yv

        if highlight_rem and cs == "REM":
            if rem_spans and abs(rem_spans[-1][1] - t0) <= 1e-9:
                rem_spans[-1] = (rem_spans[-1][0], t1)
            else:
                rem_spans.append((t0, t1))

    _flush_run()
    return solid_runs, art_spans, rem_spans


def _add_hypnogram_legend(
    ax: Any,
    *,
    palette: dict[str, Any],
    is_apa: bool,
    highlight_rem: bool,
    rem_spans: list[tuple[float, float]],
    has_ma_rail: bool,
    event_handles: list[Line2D],
) -> int:
    """Attach a wrapped top legend when ``+MA`` ticks or event markers are visible (including REM if highlighted)."""
    # Omit the legend when only REM highlights are active since REM is already labeled on the Y-axis.
    if not (event_handles or has_ma_rail):
        return 0
    legend_handles: list[Line2D] = []
    if highlight_rem and rem_spans:
        legend_handles.append(
            Line2D(
                [],
                [],
                color=palette["rem"],
                linewidth=palette["rem_lw"],
                solid_capstyle="butt",
                label="REM",
            )
        )
    if has_ma_rail:
        legend_handles.append(
            Line2D(
                [],
                [],
                color=palette["ma"],
                marker="|",
                linestyle="None",
                markersize=7.5,
                markeredgewidth=1.4,
                label="Micro-arousal (+MA)" if is_apa else "+MA",
            )
        )
    legend_handles.extend(event_handles)

    # Approximate horizontal legend width in points on a 9-inch figure to wrap cleanly across 1-3 rows.
    est_w = sum(40.0 + len(str(h.get_label())) * 4.9 for h in legend_handles)
    if est_w <= 540.0:
        ncol = len(legend_handles)
    elif est_w <= 1040.0:
        ncol = math.ceil(len(legend_handles) / 2)
    else:
        ncol = max(2, math.ceil(len(legend_handles) / 3))
    n_legend_rows = math.ceil(len(legend_handles) / max(1, ncol))

    ax.legend(
        handles=legend_handles,
        frameon=False,
        loc="lower center",
        bbox_to_anchor=(0.5, 1.02),
        ncol=ncol,
        fontsize=8.5,
        labelcolor=palette["text"] if is_apa else palette["subtext"],
        handlelength=1.8,
        handletextpad=0.5,
        columnspacing=1.3,
        labelspacing=0.45,
        borderpad=0.0,
        borderaxespad=0.0,
    )
    return n_legend_rows


def render_hypnogram_image(
    stages: list[str],
    *,
    style: str = "theme",
    theme: str = "light",
    fmt: str = "png",
    epoch_sec: float = 30.0,
    start_time_sec: float | None = None,
    events: list[dict[str, Any]] | None = None,
    show_events: bool = False,
    selected_markers: list[str] | None = None,
    ma_flags: list[bool] | None = None,
    show_ma: bool = False,
    highlight_rem: bool = True,
    include_title: bool = False,
    use_rk: bool = False,
    title: str = "",
) -> tuple[bytes, str]:
    """Render a clean full-night hypnogram image in the active theme or APA 7th style.

    Args:
        stages: 0-based epoch stage labels (length defines duration at ``epoch_sec`` s).
        style: ``"theme"`` or ``"apa"``.
        theme: Theme palette name when ``style != "apa"`` (``"light"|"night"|"dark"``).
        fmt: ``"png"`` or ``"svg"`` (``"svg"`` is honored only when ``style="apa"``).
        epoch_sec: Epoch length in seconds (defaults to ``30.0``).
        start_time_sec: Optional recording start time in seconds since midnight.
        events: Optional event dicts for top-pin and vertical marker overlays.
        show_events: Whether to render ``events``.
        selected_markers: Optional marker label filter (``None`` = all, ``[]`` = none).
        ma_flags: Optional per-epoch ``+MA`` booleans aligned to ``stages``.
        show_ma: Whether to render the top ``+MA`` tick rail.
        highlight_rem: Whether to overlay orange REM highlight bars.
        include_title: Whether to render ``title`` above the axes/legend.
        use_rk: Use R&K stage labels (``S1..S4``) instead of AASM (``N1..N3``).
        title: Figure title string when ``include_title=True``.

    Returns:
        Tuple ``(image_bytes, mime_type)`` (300 DPI PNG or editable-text SVG).
    """
    norm_style = "apa" if str(style or "theme").strip().lower() == "apa" else "theme"
    is_apa = norm_style == "apa"
    palette_key = "apa" if is_apa else normalize_theme(theme)
    palette = _THEME_PALETTES[palette_key]
    out_fmt = "svg" if (is_apa and str(fmt or "png").strip().lower() == "svg") else "png"

    ep_sec = float(epoch_sec) if epoch_sec and float(epoch_sec) > 0 else 30.0
    ep_hr = ep_sec / 3600.0
    canon_stages = [_canon_stage(s) for s in (stages or [])]
    stage_to_y, y_ticks, y_labels = _resolve_stage_axis(bool(use_rk))
    top_y = max(y_ticks)
    dur_hr = max(ep_hr, len(canon_stages) * ep_hr)

    first_valid_y = next((float(stage_to_y[cs]) for cs in canon_stages if cs in stage_to_y), None)
    if first_valid_y is None:
        return _render_hypnogram_empty_figure(
            palette,
            is_apa=is_apa,
            y_ticks=y_ticks,
            y_labels=y_labels,
            top_y=top_y,
            dur_hr=dur_hr,
            start_time_sec=start_time_sec,
            include_title=include_title,
            title=title,
            out_fmt=out_fmt,
        )

    cleaned_events = (
        _prepare_clean_events(events, dur_hr, ep_sec, selected_markers=selected_markers)
        if show_events
        else []
    )
    ma_times_hr = (
        # Center each +MA tick at the midpoint of its 30 s epoch.
        [(idx + 0.5) * ep_hr for idx, flag in enumerate((ma_flags or [])[: len(canon_stages)]) if bool(flag)]
        if show_ma
        else []
    )
    has_ma_rail = bool(ma_times_hr)
    # Add modest vertical room when clock-time ticks, +MA rail, or event pins are active.
    fig_h_in = (
        3.45
        + (0.25 if (start_time_sec is not None) else 0.0)
        + (0.14 if has_ma_rail else 0.0)
        + (0.10 if cleaned_events else 0.0)
    )
    fig = Figure(figsize=(9.0, fig_h_in), facecolor=palette["bg"], dpi=300)
    ax = fig.add_subplot(111)

    _configure_axes(
        ax,
        palette=palette,
        is_apa=is_apa,
        y_ticks=y_ticks,
        y_labels=y_labels,
        top_y=top_y,
        has_events=bool(cleaned_events),
        has_ma_rail=has_ma_rail,
        dur_hr=dur_hr,
        start_time_sec=start_time_sec,
    )

    event_handles = (
        _draw_event_markers(ax, cleaned_events, top_y=top_y, palette=palette)
        if cleaned_events
        else []
    )

    solid_runs, art_spans, rem_spans = _compute_stage_runs(
        canon_stages, ep_hr, stage_to_y, first_valid_y, highlight_rem
    )
    for rx, ry in solid_runs:
        ax.plot(
            rx,
            ry,
            color=palette["trace"],
            linewidth=palette["trace_lw"],
            solid_capstyle="butt",
            solid_joinstyle="miter",
            zorder=3,
        )
    for ax0, ax1, ay in art_spans:
        ax.plot(
            [ax0, ax1],
            [ay, ay],
            color=palette["art"],
            linestyle=":",
            linewidth=1.35,
            alpha=0.85,
            solid_capstyle="butt",
            zorder=3,
        )

    rem_y = float(stage_to_y["REM"])
    if highlight_rem and rem_spans:
        for r0, r1 in rem_spans:
            ax.plot(
                [r0, r1],
                [rem_y, rem_y],
                color=palette["rem"],
                linewidth=palette["rem_lw"],
                solid_capstyle="butt",
                zorder=4,
            )

    if has_ma_rail:
        # Shift the +MA rail above event pins (top_y + 0.22) when both are shown.
        ma_y0 = top_y + (0.40 if cleaned_events else 0.22)
        ax.vlines(
            ma_times_hr,
            ymin=ma_y0,
            ymax=ma_y0 + 0.22,
            colors=palette["ma"],
            linewidth=1.15,
            alpha=0.92,
            zorder=5,
        )

    n_legend_rows = _add_hypnogram_legend(
        ax,
        palette=palette,
        is_apa=is_apa,
        highlight_rem=highlight_rem,
        rem_spans=rem_spans,
        has_ma_rail=has_ma_rail,
        event_handles=event_handles,
    )
    if include_title and str(title or "").strip():
        title_pad = 10.0 + (n_legend_rows * 17.0 + 8.0 if n_legend_rows > 0 else 0.0)
        ax.set_title(
            str(title).strip(),
            fontsize=11.5,
            fontweight="bold",
            color=palette["title"],
            pad=title_pad,
        )

    return _export_bytes(fig, fmt=out_fmt, bg=palette["bg"])
