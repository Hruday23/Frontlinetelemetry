import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from difflib import SequenceMatcher
from pathlib import Path
from typing import Optional, Tuple

STOPWORDS = {
    "the", "a", "an", "and", "or", "but", "if", "then", "else", "when", "at", "by",
    "for", "with", "about", "against", "between", "into", "through", "during", "before",
    "after", "above", "below", "to", "from", "up", "down", "in", "out", "on", "off",
    "over", "under", "again", "further", "once", "here", "there", "where", "why", "how",
    "all", "any", "both", "each", "few", "more", "most", "other", "some", "such", "no",
    "nor", "not", "only", "own", "same", "so", "than", "too", "very", "can", "will",
    "just", "should", "now", "says", "said", "amid", "after", "over", "into", "update",
    "news", "breaking", "report", "reports", "live", "watch", "video"
}


def _clean_headline(title: str) -> str:
    cleaned = re.sub(r"\s+-\s+[^-]+$", "", title or "").strip().lower()
    cleaned = re.sub(r"[^a-z0-9\s]", " ", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def _tokenize(text: str) -> set:
    cleaned = _clean_headline(text)
    return {w for w in cleaned.split() if len(w) >= 3 and w not in STOPWORDS}


def _fingerprint(title: str) -> str:
    tokens = sorted(_tokenize(title))
    base = " ".join(tokens) if tokens else _clean_headline(title)
    return hashlib.sha256(base.encode("utf-8")).hexdigest()[:16]


def _load_history(history_file: Path) -> list:
    if not history_file.exists():
        return []
    try:
        data = json.loads(history_file.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _prune_history(entries: list, retention_days: int) -> list:
    cutoff = datetime.now(timezone.utc) - timedelta(days=retention_days)
    kept = []
    for entry in entries:
        ts_raw = entry.get("posted_at")
        if not ts_raw:
            continue
        try:
            dt = datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
            if dt >= cutoff:
                kept.append(entry)
        except Exception:
            continue
    return kept


def is_duplicate_news(
    title: str,
    url: Optional[str] = None,
    summary: str = "",
    history_file: Path = Path("dedup-world.json"),
    retention_days: int = 21,
    jaccard_threshold: float = 0.62,
    seq_threshold: float = 0.78,
    same_topic_cooldown_hours: int = 72,
) -> Tuple[bool, str]:
    entries = _prune_history(_load_history(history_file), retention_days)
    clean_new = _clean_headline(title)
    fp_new = _fingerprint(title)
    tokens_new = _tokenize(f"{title} {summary}")
    now = datetime.now(timezone.utc)

    for entry in entries:
        if url and entry.get("url") and url.strip() == entry["url"].strip():
            return True, "exact URL match"

        if entry.get("fingerprint") == fp_new:
            return True, f"headline fingerprint match ({fp_new})"

        clean_old = entry.get("clean_title", "")
        if clean_new and clean_old:
            seq_ratio = SequenceMatcher(None, clean_new, clean_old).ratio()
            if seq_ratio >= seq_threshold:
                return True, f"high headline similarity ({seq_ratio:.2f} >= {seq_threshold})"

        tokens_old = set(entry.get("tokens", []))
        if tokens_new and tokens_old:
            union = tokens_new | tokens_old
            shared = sorted(tokens_new & tokens_old)
            jaccard = len(shared) / len(union) if union else 0.0
            if jaccard >= jaccard_threshold:
                return True, f"high keyword overlap ({jaccard:.2f} >= {jaccard_threshold})"

            try:
                posted_dt = datetime.fromisoformat(entry["posted_at"].replace("Z", "+00:00"))
                age_hours = (now - posted_dt).total_seconds() / 3600.0
                if age_hours < same_topic_cooldown_hours and len(shared) >= 4:
                    return True, f"topic cooldown active ({age_hours:.1f}h < {same_topic_cooldown_hours}h; shared={shared})"
            except Exception:
                pass

    return False, "unique"


def record_posted_news(
    title: str,
    url: Optional[str] = None,
    summary: str = "",
    history_file: Path = Path("dedup-world.json"),
    retention_days: int = 21,
) -> None:
    entries = _prune_history(_load_history(history_file), retention_days)
    entries.append(
        {
            "title": title,
            "clean_title": _clean_headline(title),
            "fingerprint": _fingerprint(title),
            "url": url or "",
            "tokens": sorted(_tokenize(f"{title} {summary}")),
            "posted_at": datetime.now(timezone.utc).isoformat(),
        }
    )
    history_file.write_text(json.dumps(entries, indent=2), encoding="utf-8")