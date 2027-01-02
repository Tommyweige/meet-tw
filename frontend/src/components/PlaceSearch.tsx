import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { getApi } from "../api/client";
import { ApiError, runErrorMessage } from "../api/errors";
import { markDismissTap } from "../map/dismissGuard";
import { onTaiwanIsland } from "../map/island";
import type { GeocodeResult, PlaceSuggestion, ViewBox } from "../types/api";
import { POPULAR_MRT_STATIONS } from "./metroNearby";
import {
  defaultTarget,
  enterAction,
  MAX_QUERY_LENGTH,
  nextPointHint,
  nextSuggestionIndex,
  normalizeQuery,
  resultLabel,
  suggestionCenter,
  suggestionSubtitle,
  targetChoices,
  targetLabel,
  targetPlaceholder,
  type PointState,
  type SearchMode,
  type SearchTarget,
} from "./search";

interface Props {
  mode: SearchMode;
  points: PointState;
  /** Places (lng, lat) as `target`. `name` is the picked place's name. */
  onPick: (lng: number, lat: number, name: string, target: SearchTarget) => void | Promise<void>;
  /** True when every result of a search or typed suggestion is outside Taiwan island. */
  onOffIsland?: (refused: boolean) => void;
  /** Bounds of the visible map, read when a search runs. */
  getViewbox?: () => ViewBox | null;
  /** True when the shared room restricts manual location edits to device GPS only. */
  gpsOnly?: boolean;
}

type SearchState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "results"; results: GeocodeResult[] }
  | { kind: "empty"; q: string }
  | { kind: "error"; message: string };

const IDLE: SearchState = { kind: "idle" };
const SUGGEST_LIMIT = 8;
const SUGGEST_DEBOUNCE_MS = 150;

function onIsland<T extends { lng: number; lat: number }>(rows: T[]): T[] {
  return rows.filter((row) => onTaiwanIsland(row.lng, row.lat));
}

export default function PlaceSearch({ mode, points, onPick, onOffIsland, getViewbox, gpsOnly = false }: Props) {
  const [text, setText] = useState("");
  const [state, setState] = useState<SearchState>(IDLE);
  /** User's choice when it differs from the mode default. Cleared after a pick and when the mode changes. */
  const [override, setOverride] = useState<SearchTarget | null>(null);
  const [suggestions, setSuggestions] = useState<PlaceSuggestion[]>([]);
  const [suggestBusy, setSuggestBusy] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestEmpty, setSuggestEmpty] = useState(false);
  const [focused, setFocused] = useState(false);
  const [highlight, setHighlight] = useState<number | null>(null);
  /** Bumped per search (and when the list is closed) so a late response is ignored. */
  const requestId = useRef(0);
  /** Normalized query that produced the current results, if a response has arrived. */
  const lastQuery = useRef<string | null>(null);
  /** Bumped when a newer suggestion request starts, or when the list is closed. */
  const suggestSeq = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const suggestTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setOverride(null);
    setText("");
    setState(IDLE);
    setSuggestions([]);
    setSuggestOpen(false);
    setSuggestEmpty(false);
    setFocused(false);
    setHighlight(null);
  }, [mode]);

  useEffect(() => {
    return () => {
      suggestSeq.current += 1;
      if (suggestTimer.current !== null) clearTimeout(suggestTimer.current);
    };
  }, []);

  const choices = targetChoices(mode);
  const target = override ?? defaultTarget(mode, points);

  const cancelSuggest = () => {
    suggestSeq.current += 1;
    if (suggestTimer.current !== null) {
      clearTimeout(suggestTimer.current);
      suggestTimer.current = null;
    }
    setSuggestBusy(false);
    setSuggestOpen(false);
    setHighlight(null);
  };

  const close = () => {
    requestId.current++;
    cancelSuggest();
    setFocused(false);
    setState(IDLE);
  };

  const dismissablePopover = state.kind === "results" || state.kind === "empty" || state.kind === "error";
  useEffect(() => {
    if (!dismissablePopover) return;
    const onPointerDown = (event: Event) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      markDismissTap();
      close();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- close only touches refs and state setters
  }, [dismissablePopover]);

  const pickPlace = (lng: number, lat: number, name: string) => {
    void (async () => {
      setPlacing(true);
      cancelSuggest();
      setState(IDLE);
      try {
        await onPick(lng, lat, name, target);
        lastQuery.current = null;
        setOverride(null);
        setText("");
        setSuggestions([]);
        setSuggestOpen(false);
        setFocused(false);
        setHighlight(null);
        // Done with the field: closes the list and, on a phone, the keyboard, so the map shows the new point.
        inputRef.current?.blur();
      } finally {
        setPlacing(false);
      }
    })();
  };

  const fetchSuggestions = async (q: string, seq: number) => {
    const box = getViewbox?.() ?? null;
    setSuggestBusy(true);
    try {
      const api = await getApi();
      const fetched = await api.suggest(q, suggestionCenter(box), box);
      if (seq !== suggestSeq.current) return;
      const rows = onIsland(fetched);
      if (q !== "" && fetched.length > 0 && rows.length === 0) {
        onOffIsland?.(true);
        setSuggestions([]);
        setSuggestEmpty(false);
        setSuggestOpen(false);
        setHighlight(null);
        return;
      }
      if (rows.length > 0) onOffIsland?.(false);
      setSuggestions(rows.slice(0, SUGGEST_LIMIT));
      setSuggestEmpty(q !== "" && rows.length === 0);
      setHighlight(null);
      setSuggestOpen(true);
    } catch (err) {
      if (seq !== suggestSeq.current) return;
      if (!(err instanceof ApiError)) console.error(err);
      setSuggestions([]);
      setSuggestEmpty(false);
      setSuggestOpen(false);
      setHighlight(null);
    } finally {
      if (seq === suggestSeq.current) setSuggestBusy(false);
    }
  };

  const scheduleSuggest = (value: string) => {
    if (suggestTimer.current !== null) clearTimeout(suggestTimer.current);
    suggestSeq.current += 1;
    const seq = suggestSeq.current;
    suggestTimer.current = setTimeout(() => {
      suggestTimer.current = null;
      void fetchSuggestions(normalizeQuery(value) ?? "", seq);
    }, SUGGEST_DEBOUNCE_MS);
  };

  const onFocus = () => {
    setFocused(true);
    if (state.kind !== "idle" || placing) return;
    suggestSeq.current += 1;
    const seq = suggestSeq.current;
    void fetchSuggestions(normalizeQuery(text) ?? "", seq);
  };

  const onBlur = () => {
    suggestSeq.current += 1;
    if (suggestTimer.current !== null) {
      clearTimeout(suggestTimer.current);
      suggestTimer.current = null;
    }
    setSuggestBusy(false);
    setSuggestOpen(false);
    setFocused(false);
    setHighlight(null);
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (enterAction(state.kind === "results", text, lastQuery.current) === "pickFirst" && state.kind === "results") {
      const first = state.results[0];
      if (first) pickPlace(first.lng, first.lat, first.name);
      return;
    }
    const q = normalizeQuery(text);
    if (q === null) {
      close();
      return;
    }
    cancelSuggest();
    const id = ++requestId.current;
    setState({ kind: "loading" });
    try {
      const api = await getApi();
      const fetched = await api.geocode(q, getViewbox?.() ?? null);
      if (id !== requestId.current) return;
      const results = onIsland(fetched);
      lastQuery.current = q;
      if (fetched.length > 0 && results.length === 0) {
        onOffIsland?.(true);
        setState(IDLE);
        return;
      }
      onOffIsland?.(false);
      const only = results[0];
      if (results.length === 1 && only) {
        pickPlace(only.lng, only.lat, only.name);
        return;
      }
      setState(results.length ? { kind: "results", results } : { kind: "empty", q });
    } catch (err) {
      if (id !== requestId.current) return;
      if (!(err instanceof ApiError)) console.error(err);
      setState({ kind: "error", message: runErrorMessage(err) });
    }
  };

  const online = state.kind === "loading" || state.kind === "results" || state.kind === "empty" || state.kind === "error";
  const showSuggest = suggestOpen && suggestions.length > 0 && !online;
  const showQuickPicks = focused && !gpsOnly && !placing && !online && normalizeQuery(text) === null;

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape" && (state.kind !== "idle" || showSuggest || showQuickPicks)) {
      e.preventDefault();
      close();
      return;
    }
    if (!showSuggest) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const key = e.key;
      setHighlight((current) => nextSuggestionIndex(current, suggestions.length, key));
      return;
    }
    if (e.key === "Enter" && highlight !== null) {
      const picked = suggestions[highlight];
      if (!picked) return;
      e.preventDefault();
      pickPlace(picked.lng, picked.lat, picked.name);
    }
  };

  const onText = (value: string) => {
    setText(value);
    setHighlight(null);
    setSuggestOpen(false);
    if (normalizeQuery(value) === null) {
      onOffIsland?.(false);
    }
    if (state.kind !== "idle") {
      requestId.current++;
      lastQuery.current = null;
      setState(IDLE);
    }
    scheduleSuggest(value);
  };

  const loading = state.kind === "loading" || placing;
  const inputDisabled = gpsOnly;
  const suggestLoading = !gpsOnly && suggestBusy && text.trim() !== "" && !placing && state.kind === "idle";
  const showSuggestEmpty = !gpsOnly && suggestOpen && suggestEmpty && !online && !suggestLoading;
  const hint = nextPointHint(target, points);

  return (
    <div ref={rootRef} className="place-search" onKeyDown={onKeyDown}>
      <form role="search" className="search-row" onSubmit={onSubmit} aria-busy={loading || undefined}>
        <input
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-label="搜尋地點或地址"
          aria-expanded={!gpsOnly && showSuggest}
          aria-controls={!gpsOnly && showSuggest ? "place-suggestions" : undefined}
          aria-activedescendant={!gpsOnly && showSuggest && highlight !== null ? `place-suggestion-${highlight}` : undefined}
          placeholder={gpsOnly ? "此房間僅限 GPS，請按「用我的位置」" : targetPlaceholder(target, points.inRoom)}
          enterKeyHint="search"
          maxLength={MAX_QUERY_LENGTH}
          value={gpsOnly ? "" : text}
          ref={inputRef}
          disabled={inputDisabled}
          readOnly={placing}
          aria-busy={placing || undefined}
          onChange={(e) => onText(e.target.value)}
          onFocus={onFocus}
          onBlur={onBlur}
        />
        <button type="submit" disabled={loading || inputDisabled}>
          {loading ? (
            <>
              <span className="search-spinner" aria-hidden />
              搜尋中…
            </>
          ) : (
            "搜尋"
          )}
        </button>
      </form>
      {choices.length > 1 && (
        <div className="search-target-line" role="radiogroup" aria-label="搜尋加入對象">
          <span className="search-target-line__prefix">放到</span>
          {choices.map((choice) => {
            const active = choice === target;
            return (
              <button
                key={choice}
                type="button"
                role="radio"
                aria-checked={active}
                className={active ? "search-target is-active" : "search-target"}
                onClick={() => setOverride(choice)}
              >
                {targetLabel(choice)}
              </button>
            );
          })}
        </div>
      )}
      {showQuickPicks && (
        <div
          className="mrt-quick-picks"
          role="group"
          aria-label="熱門捷運站"
        >
          <span className="mrt-quick-picks__label">
            熱門捷運站
          </span>
          {POPULAR_MRT_STATIONS.map((station) => (
            <button
              key={`${station.city}-${station.name}`}
              type="button"
              className="mrt-quick-picks__btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pickPlace(station.lon, station.lat, station.name)}
              title={`${station.city}・${station.name}`}
            >
              <span
                className="mrt-quick-picks__dot"
                aria-hidden
                style={{ background: station.color }}
              />
              {station.label}
            </button>
          ))}
        </div>
      )}
      {suggestLoading && (
        <p className="search-loading" role="status">
          <span className="search-spinner" aria-hidden />
          載入建議…
        </p>
      )}
      {showSuggest && !gpsOnly && (
        <ul id="place-suggestions" className="search-results" role="listbox" aria-label="地點建議">
          {suggestions.map((s, i) => {
            const subtitle = suggestionSubtitle(s);
            return (
              <li
                key={`${i}-${s.lat}-${s.lng}`}
                id={`place-suggestion-${i}`}
                role="option"
                aria-selected={highlight === i}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pickPlace(s.lng, s.lat, s.name)}
              >
                <span className="search-results__label">{s.name}</span>
                {subtitle ? <span className="search-results__place">{subtitle}</span> : null}
                {hint ? <span className="search-results__hint">{hint}</span> : null}
              </li>
            );
          })}
        </ul>
      )}
      {state.kind === "results" && (
        <ul className="search-results" aria-label="搜尋結果">
          {state.results.map((r, i) => (
            <li key={`${i}-${r.lat}-${r.lng}`}>
              <button type="button" onClick={() => pickPlace(r.lng, r.lat, r.name)}>
                <span className="search-results__label">{resultLabel(r)}</span>
                <span className="search-results__hint">{hint}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {showSuggestEmpty && (
        <p className="hint" role="status">
          找不到相符的地點，按 Enter 嘗試搜尋地址。
        </p>
      )}
      {state.kind === "empty" && (
        <p className="hint" role="status">
          找不到「{state.q}」。可以試試地標名稱或「市＋區＋路名」，門牌號碼常常查不到。
        </p>
      )}
      {state.kind === "error" && (
        <p className="warn" role="alert">
          {state.message}
        </p>
      )}
    </div>
  );
}
