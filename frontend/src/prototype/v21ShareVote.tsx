/**
 * PROTOTYPE ONLY (#177) — Three structurally different mobile variants for
 * landing on `/s/<code>` (分享結果＋投票) from a LINE group link.
 * Switchable via `?variant=A|B|C` or the floating bottom bar / arrow keys.
 *
 * State lives strictly in memory (no backend mutations, no persistence).
 */
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../styles.css";
import "./v21ShareVote.css";

type VariantKey = "A" | "B" | "C";

interface FriendLeg {
  name: string;
  mode: "car" | "scooter";
  minutes: number;
  color: string;
}

interface CandidateShop {
  id: string;
  name: string;
  area: string;
  mrt: string;
  walkMin: number;
  maxMin: number;
  totalMin: number;
  legs: FriendLeg[];
  mapsUrl: string;
}

const FRIENDS = [
  { id: "taipei", label: "臺北車站", short: "臺", color: "#0b57d0" },
  { id: "banqiao", label: "板橋車站", short: "板", color: "#c83e2b" },
  { id: "songshan", label: "松山站", short: "松", color: "#0f766e" },
  { id: "zhonghe", label: "中和站", short: "中", color: "#7c3aed" },
] as const;

const SHOPS: readonly CandidateShop[] = [
  {
    id: "yaxiang",
    name: "雅香石頭火鍋 西門總店",
    area: "萬華區",
    mrt: "西門站",
    walkMin: 6,
    maxMin: 14,
    totalMin: 40,
    legs: [
      { name: "臺北", mode: "car", minutes: 6, color: "#0b57d0" },
      { name: "板橋", mode: "car", minutes: 14, color: "#c83e2b" },
      { name: "松山", mode: "scooter", minutes: 11, color: "#0f766e" },
      { name: "中和", mode: "scooter", minutes: 9, color: "#7c3aed" },
    ],
    mapsUrl: "https://www.google.com/maps/dir/?api=1&destination=25.0439,121.5061",
  },
  {
    id: "shantou",
    name: "台北汕頭火鍋",
    area: "中山區",
    mrt: "雙連站",
    walkMin: 5,
    maxMin: 13,
    totalMin: 41,
    legs: [
      { name: "臺北", mode: "car", minutes: 7, color: "#0b57d0" },
      { name: "板橋", mode: "car", minutes: 13, color: "#c83e2b" },
      { name: "松山", mode: "scooter", minutes: 10, color: "#0f766e" },
      { name: "中和", mode: "scooter", minutes: 11, color: "#7c3aed" },
    ],
    mapsUrl: "https://www.google.com/maps/dir/?api=1&destination=25.0578,121.5223",
  },
  {
    id: "wanke",
    name: "萬客什鍋 八德店",
    area: "松山區",
    mrt: "台北小巨蛋站",
    walkMin: 7,
    maxMin: 16,
    totalMin: 39,
    legs: [
      { name: "臺北", mode: "car", minutes: 8, color: "#0b57d0" },
      { name: "板橋", mode: "car", minutes: 16, color: "#c83e2b" },
      { name: "松山", mode: "scooter", minutes: 4, color: "#0f766e" },
      { name: "中和", mode: "scooter", minutes: 11, color: "#7c3aed" },
    ],
    mapsUrl: "https://www.google.com/maps/dir/?api=1&destination=25.0485,121.5529",
  },
  {
    id: "dawu",
    name: "大味王石頭火鍋",
    area: "大同區",
    mrt: "大橋頭站",
    walkMin: 8,
    maxMin: 15,
    totalMin: 42,
    legs: [
      { name: "臺北", mode: "car", minutes: 6, color: "#0b57d0" },
      { name: "板橋", mode: "car", minutes: 15, color: "#c83e2b" },
      { name: "松山", mode: "scooter", minutes: 11, color: "#0f766e" },
      { name: "中和", mode: "scooter", minutes: 10, color: "#7c3aed" },
    ],
    mapsUrl: "https://www.google.com/maps/dir/?api=1&destination=25.0609,121.5126",
  },
  {
    id: "jhanji",
    name: "詹記麻辣火鍋 敦南店",
    area: "大安區",
    mrt: "六張犁站",
    walkMin: 6,
    maxMin: 17,
    totalMin: 43,
    legs: [
      { name: "臺北", mode: "car", minutes: 9, color: "#0b57d0" },
      { name: "板橋", mode: "car", minutes: 17, color: "#c83e2b" },
      { name: "松山", mode: "scooter", minutes: 8, color: "#0f766e" },
      { name: "中和", mode: "scooter", minutes: 9, color: "#7c3aed" },
    ],
    mapsUrl: "https://www.google.com/maps/dir/?api=1&destination=25.0241,121.5504",
  },
];

// Initial votes from 2 friends who already opened the LINE link
const INITIAL_VOTES: Record<string, string[]> = {
  yaxiang: ["臺北車站", "板橋車站"],
  shantou: ["臺北車站"],
  wanke: ["松山站"],
  dawu: [],
  jhanji: [],
};

const VARIANT_META: Record<VariantKey, string> = {
  A: "Vote-First Sheet（投票優先抽屜）",
  B: "Summary + Swipe Stack（結論卡＋橫向比較）",
  C: "Compact Ballot List（LINE 投票清單）",
};

const VARIANT_KEYS: VariantKey[] = ["A", "B", "C"];

function readInitialVariant(): VariantKey {
  const param = new URLSearchParams(window.location.search).get("variant");
  if (param === "A" || param === "B" || param === "C") return param;
  return "A";
}

function getRankings(votes: Record<string, string[]>) {
  const maxVotes = Math.max(0, ...SHOPS.map((s) => (votes[s.id] ?? []).length));
  const leaders = maxVotes > 0 ? SHOPS.filter((s) => (votes[s.id] ?? []).length === maxVotes) : [];
  return { maxVotes, leaders, isTie: leaders.length > 1 };
}

function RoutePreviewMap({ activeShop, className }: { activeShop: CandidateShop; className?: string }) {
  return (
    <div className={`proto-map ${className ?? ""}`}>
      <svg viewBox="0 0 390 196" aria-label="預覽路線示意圖">
        {/* subtle grid */}
        <path d="M0 49H390M0 98H390M0 147H390M97 0V196M195 0V196M292 0V196" stroke="currentColor" opacity="0.06" />
        {/* stylized river */}
        <path d="M125 0 C115 65 155 110 130 196" stroke="#60a5fa" strokeWidth="14" fill="none" opacity="0.22" />
        {/* route lines */}
        <path d="M195 72 Q196 86 190 100" stroke="#0b57d0" strokeWidth="3.5" fill="none" />
        <path d="M78 154 Q130 130 190 100" stroke="#c83e2b" strokeWidth="3.5" fill="none" />
        <path d="M320 68 Q260 80 190 100" stroke="#0f766e" strokeWidth="3.5" fill="none" strokeDasharray="6 4" />
        <path d="M168 176 Q180 140 190 100" stroke="#7c3aed" strokeWidth="3.5" fill="none" strokeDasharray="6 4" />
        {/* friend pins */}
        {[
          { x: 195, y: 72, label: "臺", color: "#0b57d0" },
          { x: 78, y: 154, label: "板", color: "#c83e2b" },
          { x: 320, y: 68, label: "松", color: "#0f766e" },
          { x: 168, y: 176, label: "中", color: "#7c3aed" },
        ].map((p) => (
          <g key={p.label} transform={`translate(${p.x},${p.y})`}>
            <circle r="11" fill={p.color} stroke="#fff" strokeWidth="2" />
            <text y="4" textAnchor="middle" fill="#fff" fontSize="10" fontWeight="700">
              {p.label}
            </text>
          </g>
        ))}
        {/* active shop pin */}
        <g transform="translate(190,100)">
          <circle r="13" fill="#f59e0b" stroke="#fff" strokeWidth="2.5" />
          <text y="4" textAnchor="middle" fill="#14171a" fontSize="11" fontWeight="800">
            ★
          </text>
        </g>
      </svg>
      <div className="proto-map__tag">
        ★ {activeShop.name}・最遠 {activeShop.maxMin} 分
      </div>
    </div>
  );
}

interface VariantProps {
  voter: string;
  setVoter: (name: string) => void;
  votes: Record<string, string[]>;
  activeShopId: string;
  setActiveShopId: (id: string) => void;
  toggleVote: (shopId: string) => void;
  onShareLine: () => void;
  onRecalcAsNew: () => void;
}

function VoterPicker({ voter, setVoter }: { voter: string; setVoter: (n: string) => void }) {
  const options = [...FRIENDS.map((f) => f.label), "新朋友小明"];
  return (
    <div className="va-who" role="group" aria-label="選擇你的身份">
      <span style={{ color: "var(--muted)", flexShrink: 0 }}>你是：</span>
      {options.map((name) => (
        <button
          key={name}
          type="button"
          className={`proto-chip ${voter === name ? "is-active" : ""}`}
          onClick={() => setVoter(name)}
        >
          {name}
        </button>
      ))}
    </div>
  );
}

function VariantA({ voter, setVoter, votes, activeShopId, setActiveShopId, toggleVote, onShareLine, onRecalcAsNew }: VariantProps) {
  const activeShop = SHOPS.find((s) => s.id === activeShopId) ?? SHOPS[0]!;
  const { maxVotes, leaders, isTie } = getRankings(votes);
  const sorted = [...SHOPS].sort((a, b) => (votes[b.id] ?? []).length - (votes[a.id] ?? []).length);

  return (
    <>
      <RoutePreviewMap activeShop={activeShop} className="va-map" />
      <div className="va-sheet">
        <div className="va-grabber" />
        <div className="va-head">
          <h1>4 人找火鍋・點一下投想吃的店</h1>
          <p>
            公平模式 · 總車程 {activeShop.totalMin} 分 ·{" "}
            {leaders.length > 0
              ? isTie
                ? `目前並列第一（${maxVotes} 票）`
                : `領先：${leaders[0]!.name}（${maxVotes} 票）`
              : "尚無投票"}
          </p>
        </div>
        <VoterPicker voter={voter} setVoter={setVoter} />
        <div className="va-list">
          {sorted.map((shop) => {
            const list = votes[shop.id] ?? [];
            const voted = list.includes(voter);
            const isLeader = maxVotes > 0 && list.length === maxVotes;
            const expanded = shop.id === activeShopId;
            return (
              <div
                key={shop.id}
                className={`va-row ${expanded ? "is-selected" : ""}`}
                onClick={() => setActiveShopId(shop.id)}
              >
                <div className="va-row__main">
                  <div className="va-row__info">
                    <div className="va-row__name">
                      <span>{shop.name}</span>
                      {isLeader && (
                        <span className={`proto-badge ${isTie ? "proto-badge--tie" : "proto-badge--lead"}`}>
                          {isTie ? "並列第一" : "領先"}
                        </span>
                      )}
                    </div>
                    <div className="va-row__meta">
                      最遠 {shop.maxMin} 分 · 總 {shop.totalMin} 分 · {shop.mrt} 步 {shop.walkMin} 分
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`va-vote-btn ${voted ? "is-voted" : ""}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleVote(shop.id);
                    }}
                  >
                    <span>{voted ? "已投" : "我想吃"}</span>
                    <span>{list.length} 票</span>
                  </button>
                </div>
                {expanded && (
                  <>
                    <div className="va-row__legs">
                      {shop.legs.map((l) => (
                        <span key={l.name}>
                          <strong style={{ color: l.color }}>{l.name}</strong>{" "}
                          {l.mode === "car" ? "開車" : "騎車"} {l.minutes} 分
                        </span>
                      ))}
                    </div>
                    <div className="va-voters">
                      <span>{list.length > 0 ? `投了：${list.join("、")}` : "還沒人投這間"}</span>
                      <a href={shop.mapsUrl} target="_blank" rel="noreferrer" className="proto-btn--ghost">
                        Google 導航 →
                      </a>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
        <div className="proto-footer">
          <button type="button" className="proto-btn" onClick={onRecalcAsNew}>
            加上我重算
          </button>
          <button type="button" className="proto-btn proto-btn--primary" onClick={onShareLine}>
            貼回 LINE 群組
          </button>
        </div>
      </div>
    </>
  );
}

function VariantB({ voter, setVoter, votes, activeShopId, setActiveShopId, toggleVote, onShareLine, onRecalcAsNew }: VariantProps) {
  const { maxVotes, leaders, isTie } = getRankings(votes);
  const heroShop = leaders[0] ?? SHOPS[0]!;
  const maxLeg = Math.max(...heroShop.legs.map((l) => l.minutes));

  return (
    <>
      <div className="vb-body">
        <div className="vb-hero">
          <div className="vb-hero__eyebrow">
            <span>4 人找火鍋 · 公平模式</span>
            <span className={`proto-badge ${isTie ? "proto-badge--tie" : "proto-badge--lead"}`}>
              {leaders.length === 0 ? "等你開第一票" : isTie ? `並列第一・${maxVotes} 票` : `領先・${maxVotes} 票`}
            </span>
          </div>
          <h1 className="vb-hero__title">
            {isTie ? `${leaders.map((s) => s.name.split(" ")[0]).join("／")}` : heroShop.name}
          </h1>
          <div className="vb-hero__kpi">
            最遠 {heroShop.maxMin} 分 · 總車程 {heroShop.totalMin} 分 · {heroShop.mrt} 步 {heroShop.walkMin} 分
          </div>
          <div className="vb-bars">
            {heroShop.legs.map((leg) => (
              <div key={leg.name} className="vb-bar">
                <span>
                  {leg.name} {leg.mode === "car" ? "🚗" : "🛵"}
                </span>
                <div className="vb-bar__track">
                  <div
                    className="vb-bar__fill"
                    style={{ width: `${(leg.minutes / maxLeg) * 100}%`, background: leg.color }}
                  />
                </div>
                <span style={{ textAlign: "right", color: "var(--muted)" }}>{leg.minutes} 分</span>
              </div>
            ))}
          </div>
        </div>

        <div className="vb-cta-pair">
          <button type="button" className="proto-btn" onClick={onRecalcAsNew}>
            ＋ 我也要加入重算
          </button>
          <button type="button" className="proto-btn proto-btn--primary" onClick={onShareLine}>
            貼回 LINE 群組
          </button>
        </div>

        <VoterPicker voter={voter} setVoter={setVoter} />

        <div className="vb-section-title">
          <span>左右滑動比較 5 間候選（可複選）</span>
          <span>剩 6 天過期</span>
        </div>

        <div className="vb-swipe">
          {SHOPS.map((shop) => {
            const list = votes[shop.id] ?? [];
            const voted = list.includes(voter);
            const isLeader = maxVotes > 0 && list.length === maxVotes;
            return (
              <article
                key={shop.id}
                className={`vb-card ${activeShopId === shop.id ? "is-selected" : ""}`}
                onClick={() => setActiveShopId(shop.id)}
              >
                <div className="vb-card__head">
                  <div>
                    <h3>{shop.name}</h3>
                    <div className="va-row__meta">
                      {shop.area} · {shop.mrt} 步 {shop.walkMin} 分
                    </div>
                  </div>
                  {isLeader && (
                    <span className={`proto-badge ${isTie ? "proto-badge--tie" : "proto-badge--lead"}`}>
                      {isTie ? "並列" : "領先"}
                    </span>
                  )}
                </div>
                <div className="va-row__legs">
                  <span>最遠 <strong>{shop.maxMin} 分</strong></span>
                  <span>總車程 <strong>{shop.totalMin} 分</strong></span>
                </div>
                <div className="va-row__meta">
                  票數：<strong>{list.length} 票</strong>
                  {list.length > 0 ? `（${list.join("、")}）` : "（尚無人投）"}
                </div>
                <div className="vb-card__actions">
                  <button
                    type="button"
                    className={`proto-btn ${voted ? "proto-btn--accent" : ""}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleVote(shop.id);
                    }}
                  >
                    {voted ? "✓ 已投這間" : "投這間我想吃"}
                  </button>
                  <a href={shop.mapsUrl} target="_blank" rel="noreferrer" className="proto-btn" aria-label="開 Google 地圖">
                    導航
                  </a>
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </>
  );
}

function VariantC({ voter, setVoter, votes, activeShopId, setActiveShopId, toggleVote, onShareLine, onRecalcAsNew }: VariantProps) {
  const [showMap, setShowMap] = useState(false);
  const { maxVotes, isTie } = getRankings(votes);
  const activeShop = SHOPS.find((s) => s.id === activeShopId) ?? SHOPS[0]!;
  const totalVoters = new Set(Object.values(votes).flat()).size;
  const denom = Math.max(totalVoters, 1);

  return (
    <>
      <div className="vc-meta">
        <div className="vc-meta__row">
          <strong style={{ color: "var(--text)", fontSize: "15px" }}>4 人找火鍋・投票選店</strong>
          <button type="button" className="proto-chip" onClick={() => setShowMap((v) => !v)}>
            {showMap ? "收起地圖" : "看地圖預覽"}
          </button>
        </div>
        <div className="vc-meta__row">
          <span>公平模式 · 已有 {totalVoters} 人投票 · 複選</span>
          <span>剩 6 天過期</span>
        </div>
      </div>

      {showMap && <RoutePreviewMap activeShop={activeShop} className="vc-map-toggle" />}

      <VoterPicker voter={voter} setVoter={setVoter} />

      <div className="vc-ballot">
        {SHOPS.map((shop) => {
          const list = votes[shop.id] ?? [];
          const voted = list.includes(voter);
          const isLeader = maxVotes > 0 && list.length === maxVotes;
          return (
            <button
              key={shop.id}
              type="button"
              className={`vc-item ${voted ? "is-voted" : ""}`}
              onClick={() => {
                setActiveShopId(shop.id);
                toggleVote(shop.id);
              }}
            >
              <span className="vc-check">{voted ? "✓" : ""}</span>
              <div>
                <div className="va-row__name">
                  <span>{shop.name}</span>
                  {isLeader && (
                    <span className={`proto-badge ${isTie ? "proto-badge--tie" : "proto-badge--lead"}`}>
                      {isTie ? "並列第一" : "領先"}
                    </span>
                  )}
                </div>
                <div className="va-row__meta">
                  最遠 {shop.maxMin} 分 · 總 {shop.totalMin} 分 · {shop.mrt} 步 {shop.walkMin} 分
                </div>
                <div className="vc-progress">
                  <div className="vc-progress__fill" style={{ width: `${(list.length / denom) * 100}%` }} />
                </div>
              </div>
              <div className="vc-count">{list.length} 票</div>
            </button>
          );
        })}

        <div className="vc-recalc">
          <div>
            <strong>有新朋友或改出發地？</strong>
            <div style={{ color: "var(--muted)", marginTop: 2 }}>重算會另存新連結，不蓋掉目前票數</div>
          </div>
          <button type="button" className="proto-btn" style={{ minHeight: 36, fontSize: 12 }} onClick={onRecalcAsNew}>
            加上我重算
          </button>
        </div>
      </div>

      <div className="proto-footer">
        <a href={activeShop.mapsUrl} target="_blank" rel="noreferrer" className="proto-btn" style={{ flex: "0 0 auto" }}>
          導航
        </a>
        <button type="button" className="proto-btn proto-btn--primary" onClick={onShareLine}>
          複製最新票況貼回 LINE
        </button>
      </div>
    </>
  );
}

function PrototypeSwitcher({
  current,
  onChange,
}: {
  current: VariantKey;
  onChange: (next: VariantKey) => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      const idx = VARIANT_KEYS.indexOf(current);
      if (e.key === "ArrowLeft") onChange(VARIANT_KEYS[(idx - 1 + VARIANT_KEYS.length) % VARIANT_KEYS.length]!);
      if (e.key === "ArrowRight") onChange(VARIANT_KEYS[(idx + 1) % VARIANT_KEYS.length]!);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [current, onChange]);

  const idx = VARIANT_KEYS.indexOf(current);
  const prev = VARIANT_KEYS[(idx - 1 + VARIANT_KEYS.length) % VARIANT_KEYS.length]!;
  const next = VARIANT_KEYS[(idx + 1) % VARIANT_KEYS.length]!;

  return (
    <div className="proto-switcher" role="toolbar" aria-label="原型版型切換">
      <button type="button" aria-label="上一個版型" onClick={() => onChange(prev)}>
        ←
      </button>
      <span>
        {current} — {VARIANT_META[current]}
      </span>
      <button type="button" aria-label="下一個版型" onClick={() => onChange(next)}>
        →
      </button>
    </div>
  );
}

function App() {
  const [variant, setVariantState] = useState<VariantKey>(readInitialVariant);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [expired, setExpired] = useState(false);
  const [voter, setVoter] = useState("新朋友小明");
  const [votes, setVotes] = useState<Record<string, string[]>>(INITIAL_VOTES);
  const [activeShopId, setActiveShopId] = useState<string>(SHOPS[0]!.id);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(t);
  }, [toast]);

  const setVariant = (next: VariantKey) => {
    setVariantState(next);
    const url = new URL(window.location.href);
    url.searchParams.set("variant", next);
    window.history.replaceState(null, "", url.toString());
  };

  const toggleVote = (shopId: string) => {
    setVotes((prev) => {
      const current = prev[shopId] ?? [];
      const next = current.includes(voter) ? current.filter((n) => n !== voter) : [...current, voter];
      return { ...prev, [shopId]: next };
    });
  };

  const { leaders, maxVotes, isTie } = useMemo(() => getRankings(votes), [votes]);

  const onShareLine = () => {
    const line =
      leaders.length > 0
        ? `4 人找火鍋｜${isTie ? "並列第一：" : "目前領先："}${leaders.map((s) => s.name).join("／")}（${maxVotes} 票）`
        : "4 人找火鍋｜點進來看折衷點並投一票";
    const text = `${line}\nhttps://meet.tommypan.com/s/ab7k`;
    navigator.clipboard?.writeText(text).catch(() => {});
    setToast(`已複製貼回 LINE：\n${line}（/s/ab7k）`);
  };

  const onRecalcAsNew = () => {
    setToast("已帶入 4 位朋友到編輯器；確認後會另存新連結 /s/n9x2，原投票 /s/ab7k 不會被覆蓋。");
  };

  const summaryState = {
    variant,
    voter,
    expired,
    leaders: leaders.map((l) => l.id),
    voteCounts: Object.fromEntries(SHOPS.map((s) => [s.id, (votes[s.id] ?? []).length])),
  };

  return (
    <div className="proto-stage">
      <div className="proto-controls">
        <span>PROTOTYPE #177：</span>
        <button
          type="button"
          className={`proto-chip ${theme === "dark" ? "is-active" : ""}`}
          onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
        >
          {theme === "dark" ? "深色" : "淺色"}
        </button>
        <button
          type="button"
          className={`proto-chip ${expired ? "is-active" : ""}`}
          onClick={() => setExpired((v) => !v)}
        >
          模擬已過期
        </button>
        <button
          type="button"
          className="proto-chip"
          onClick={() => setVotes({ yaxiang: ["臺北車站", "板橋車站"], shantou: ["松山站", "中和站"], wanke: [], dawu: [], jhanji: [] })}
        >
          模擬平手
        </button>
        <button type="button" className="proto-chip" onClick={() => setVotes(INITIAL_VOTES)}>
          重置票數
        </button>
      </div>

      <main className="proto-phone">
        <header className="proto-topbar">
          <div className="proto-brand">
            <span className="proto-dot" />
            <span>約哪見</span>
          </div>
          <span className="proto-url-pill">meet.tommypan.com/s/ab7k</span>
        </header>

        {expired ? (
          <div className="proto-expired">
            <h1>這份分享結果已過期</h1>
            <p>超過 7 天自動清除，票數與位置都已移除。</p>
            <button type="button" className="proto-btn proto-btn--primary" onClick={() => setExpired(false)}>
              重新找集合點
            </button>
          </div>
        ) : variant === "A" ? (
          <VariantA
            voter={voter}
            setVoter={setVoter}
            votes={votes}
            activeShopId={activeShopId}
            setActiveShopId={setActiveShopId}
            toggleVote={toggleVote}
            onShareLine={onShareLine}
            onRecalcAsNew={onRecalcAsNew}
          />
        ) : variant === "B" ? (
          <VariantB
            voter={voter}
            setVoter={setVoter}
            votes={votes}
            activeShopId={activeShopId}
            setActiveShopId={setActiveShopId}
            toggleVote={toggleVote}
            onShareLine={onShareLine}
            onRecalcAsNew={onRecalcAsNew}
          />
        ) : (
          <VariantC
            voter={voter}
            setVoter={setVoter}
            votes={votes}
            activeShopId={activeShopId}
            setActiveShopId={setActiveShopId}
            toggleVote={toggleVote}
            onShareLine={onShareLine}
            onRecalcAsNew={onRecalcAsNew}
          />
        )}

        {toast && (
          <div className="proto-toast" role="status">
            {toast}
          </div>
        )}
      </main>

      <details className="proto-state-dump">
        <summary>Prototype in-memory state</summary>
        <pre>{JSON.stringify(summaryState, null, 2)}</pre>
      </details>

      {import.meta.env.DEV && <PrototypeSwitcher current={variant} onChange={setVariant} />}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
